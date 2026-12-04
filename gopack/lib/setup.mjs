// make setup: Node version, npm install, Android platform-tools (adb: installed when missing), the USB-debugging steps
// for the phone, and what's on disk to build from. On the phone it only reads `adb devices`; it never installs, pushes
// or changes anything there.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { delimiter, join } from "node:path";
import * as zlib from "node:zlib";
import { DEFAULTS, REPO, expandHome } from "./config.mjs";
import { makeColors } from "./format.mjs";
import { findShards } from "./inputs.mjs";

export const MIN_NODE = [22, 15];

export function nodeOk(version = process.versions.node) {
  const [a, b] = version.split(".").map(Number);
  return a > MIN_NODE[0] || (a === MIN_NODE[0] && b >= MIN_NODE[1]);
}

function which(cmd, env = process.env) {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    const p = join(dir, cmd);
    if (dir && existsSync(p)) return p;
  }
  return null;
}

/** Where Go Pack unpacks Google's platform-tools when no package manager installs adb (no root needed). */
export const LOCAL_TOOLS = join(homedir(), ".local/share/boar-gopack");

/** adb's file name on this OS. */
export const adbName = (os = platform()) => (os === "win32" ? "adb.exe" : "adb");

export function findAdb(env = process.env, os = platform()) {
  const name = adbName(os);
  const onPath = which(name, env);
  if (onPath) return onPath;
  const sdks = [env.ANDROID_HOME, env.ANDROID_SDK_ROOT, join(homedir(), "Android/Sdk"), join(homedir(), "Library/Android/sdk"), LOCAL_TOOLS];
  for (const s of sdks) if (s && existsSync(join(s, "platform-tools", name))) return join(s, "platform-tools", name);
  return null;
}

export function adbInstallHint(os = platform()) {
  const zip = "https://developer.android.com/tools/releases/platform-tools (unzip, add platform-tools/ to PATH)";
  if (os === "darwin") return ["brew install --cask android-platform-tools", `or ${zip}`];
  if (os === "linux") return ["Fedora: sudo dnf install android-tools", "Debian/Ubuntu: sudo apt install adb", `or ${zip}`];
  return [zip];
}

/** Google's platform-tools zip for this OS. */
export function platformToolsUrl(os = platform()) {
  const name = os === "darwin" ? "darwin" : os === "win32" ? "windows" : "linux";
  return `https://dl.google.com/android/repository/platform-tools-latest-${name}.zip`;
}

/** How to install adb here, most native first: [{ label, cmd: [argv] }], then the zip. */
export function adbInstallPlans(os = platform(), env = process.env) {
  const plans = [];
  if (os === "darwin" && which("brew", env)) plans.push({ label: "Homebrew", cmd: ["brew", "install", "--cask", "android-platform-tools"] });
  if (os === "linux") {
    if (which("dnf", env)) plans.push({ label: "dnf", cmd: ["sudo", "dnf", "install", "-y", "android-tools"] });
    else if (which("apt-get", env)) plans.push({ label: "apt", cmd: ["sudo", "apt-get", "install", "-y", "adb"] });
    else if (which("pacman", env)) plans.push({ label: "pacman", cmd: ["sudo", "pacman", "-S", "--noconfirm", "android-tools"] });
  }
  return plans;
}

/** Downloads Google's platform-tools into [LOCAL_TOOLS] (no root): the path to adb, or null. */
/** How to unpack a zip here: unzip, else Python's zipfile, else tar where tar reads zip (macOS, Windows 10+; GNU tar doesn't). */
export function unzipCommand(zip, dest, os = platform(), env = process.env) {
  if (which("unzip", env)) return ["unzip", "-q", "-o", zip, "-d", dest];
  if (which("python3", env)) return ["python3", "-m", "zipfile", "-e", zip, dest];
  if (os === "darwin" || os === "win32") return ["tar", "-xf", zip, "-C", dest];
  return null;
}

export async function installPlatformToolsZip({ os = platform(), dest = LOCAL_TOOLS, log = () => {} } = {}) {
  // Checked before downloading: without a way to unpack it, say what to install.
  if (!unzipCommand("x", dest, os)) throw new Error("can't unpack the platform-tools zip: install unzip (sudo apt install unzip / sudo dnf install unzip) and run make setup again");
  const url = platformToolsUrl(os);
  log(`downloading ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
  mkdirSync(dest, { recursive: true });
  const zip = join(dest, "platform-tools.zip");
  writeFileSync(zip, Buffer.from(await res.arrayBuffer()));
  rmSync(join(dest, "platform-tools"), { recursive: true, force: true });
  // unzip where it exists; bsdtar (macOS, Windows 10+) reads zip files too.
  const [cmd, ...args] = unzipCommand(zip, dest, os);
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  rmSync(zip, { force: true });
  if (r.status !== 0) {
    // A half-written adb would pass for installed next time: nothing stays.
    rmSync(join(dest, "platform-tools"), { recursive: true, force: true });
    throw new Error(`unpack failed: ${(r.stderr || "").trim()}`);
  }
  const adb = join(dest, "platform-tools", adbName(os));
  if (existsSync(adb) && os !== "win32") spawnSync("chmod", ["+x", adb]);
  return existsSync(adb) ? adb : null;
}

/** The steps that get a phone ready for `adb push`, for a person (Go Pack is user-facing). */
export const USB_STEPS = [
  "On the phone, open Settings › About phone and tap Build number 7 times (\"You are now a developer\").",
  "Go to Settings › System › Developer options and turn on USB debugging.",
  "Plug the phone into this computer with a USB cable (a data cable, not charge-only).",
  "On the phone, tap Allow on \"Allow USB debugging?\" (tick \"Always allow from this computer\").",
  "Run make setup again: the phone shows as ready.",
];

/** What a phone's `adb devices` state means for the person, or null when it's ready. */
export function stateAdvice(state) {
  if (state === "device") return null;
  if (state === "unauthorized") return "waiting for you: tap Allow on the USB debugging prompt on the phone (unlock it if you don't see it)";
  if (state === "offline") return "offline: unplug and plug the cable back in, or turn USB debugging off and on";
  if (state === "no permissions" || state === "no") return "no permission to the USB device: on Linux, install the android-udev rules (or the android-tools package) and replug";
  return `${state}: unplug and plug the cable back in`;
}

/** `adb devices` output → [{ serial, state }]. */
export function parseAdbDevices(out) {
  // The daemon may print "* daemon started …" lines first: devices are the lines after the header.
  const lines = out.split("\n");
  const at = lines.findIndex((l) => l.startsWith("List of devices attached"));
  return lines
    .slice(at + 1)
    .map((l) => l.trim().split(/\s+/))
    .filter((f) => f.length >= 2 && f[0] && !f[0].startsWith("*"))
    .map(([serial, ...rest]) => ({ serial, state: rest.join(" ").startsWith("no permissions") ? "no permissions" : rest[0] }));
}

export async function runSetup({ install = true, color = process.stdout.isTTY && !process.env.NO_COLOR } = {}) {
  const k = makeColors(color);
  const ok = (s) => console.log(`  ${k.green}✓${k.r} ${s}`);
  const warn = (s) => console.log(`  ${k.gold}!${k.r} ${s}`);
  const bad = (s) => console.log(`  ${k.red}✗${k.r} ${s}`);
  const info = (s) => console.log(`    ${k.dim}${s}${k.r}`);
  let failed = false;
  console.log(`${k.ember}${k.b}BOAR${k.r} ${k.gold}${k.b}Go Pack${k.r} setup\n`);

  if (nodeOk() && typeof zlib.zstdCompressSync === "function") ok(`Node ${process.versions.node} (>= ${MIN_NODE.join(".")}, zstd in node:zlib)`);
  else {
    bad(`Node ${process.versions.node}: needs >= ${MIN_NODE.join(".")} (zstd in node:zlib, node:sqlite)`);
    info("install a current Node: https://nodejs.org or `nvm install 22`");
    failed = true;
  }

  if (install && !failed) {
    const r = spawnSync("npm", ["install", "--no-audit", "--no-fund"], { cwd: REPO, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
    if (r.status === 0) ok("npm install (hyparquet, hyparquet-compressors)");
    else {
      bad(`npm install failed: ${(r.stderr || r.error?.message || "").trim().split("\n").slice(-3).join(" | ")}`);
      failed = true;
    }
  }

  let adb = findAdb();
  // Missing: install it (adam, Dec 4: "Go Pack will have adb, set up during make setup"). A package manager when there
  // is one and a person to type the password; otherwise Google's zip, unpacked for this user only.
  if (!adb && install) {
    warn("adb (Android platform-tools) not found: installing it, to copy packs to the phone over USB later");
    for (const plan of process.stdin.isTTY ? adbInstallPlans() : []) {
      info(`${plan.label}: ${plan.cmd.join(" ")}`);
      const r = spawnSync(plan.cmd[0], plan.cmd.slice(1), { stdio: "inherit" });
      if (r.status === 0 && (adb = findAdb())) break;
      warn(`${plan.label} didn't install adb`);
    }
    if (!adb) {
      try { adb = await installPlatformToolsZip({ log: info }); } catch (e) { warn(String(e.message ?? e)); }
      if (adb) info(`installed in ${LOCAL_TOOLS}/platform-tools (add it to PATH to run adb yourself)`);
    }
  }
  if (adb) {
    const v = spawnSync(adb, ["version"], { encoding: "utf8" });
    ok(`adb: ${adb} (${(v.stdout ?? "").split("\n")[0].replace("Android Debug Bridge version ", "") || "version unknown"})`);
    const d = spawnSync(adb, ["devices"], { encoding: "utf8", timeout: 15000 });
    const devices = parseAdbDevices(d.stdout ?? "");
    const ready = devices.filter((x) => x.state === "device");
    if (ready.length) ok(`phone ready for USB: ${ready.map((x) => x.serial).join(", ")} (only checked; write→usb is coming soon)`);
    for (const x of devices.filter((x) => x.state !== "device")) warn(`phone ${x.serial}: ${stateAdvice(x.state)}`);
    if (!ready.length) {
      warn(devices.length ? "phone not ready yet" : "no phone connected (fine for building; a phone is only for copying packs)");
      if (!devices.length) {
        info("to get a phone ready for USB:");
        USB_STEPS.forEach((step, i) => info(`${i + 1}. ${step}`));
      }
    }
  } else {
    warn("adb (Android platform-tools) not found: not needed to build, needed later to copy packs to the phone");
    for (const h of adbInstallHint()) info(h);
  }

  console.log(`\n  ${k.dim}inputs (params/gopack.json; a build config can point elsewhere)${k.r}`);
  const p = Object.fromEntries(Object.entries(DEFAULTS.paths).map(([key, v]) => [key, expandHome(v)]));
  for (const lang of ["en", "pt"]) {
    const s = findShards(p.finewiki, lang);
    const lists = existsSync(join(p.lists, `${lang}-select.tsv`));
    (s.shards.length ? ok : warn)(`${lang}: ${s.shards.length} FineWiki shard(s)${s.partial.length ? `, ${s.partial.length} still downloading` : ""}; vital5 list ${lists ? "yes" : "missing"}`);
  }
  if (!existsSync(p.finewiki)) info(`shards: put FineWiki parquet shards (HuggingFaceFW/finewiki) in ${p.finewiki}`);
  (existsSync(p.model) ? ok : warn)(`r2 model: ${p.model}${existsSync(p.model) ? "" : " (missing)"}`);
  (existsSync(p.llamaEmbedding) ? ok : warn)(`llama-embedding: ${p.llamaEmbedding}${existsSync(p.llamaEmbedding) ? "" : " (missing: build it from the app's llama.cpp submodule, or build text-only packs)"}`);
  (which("bzcat") ? ok : warn)(`bzcat ${which("bzcat") ? "found" : "missing (needed for redirects)"}`);

  console.log(failed ? `\n  ${k.red}setup incomplete${k.r}` : `\n  ready: ${k.b}make start${k.r}`);
  return failed ? 1 : 0;
}
