// make setup: Node version, npm install, Android platform-tools (adb), a phone check, and what's on disk to build
// from. Reads the phone's presence only (adb devices); never installs, pushes or changes anything on it.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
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

export function findAdb(env = process.env) {
  const onPath = which("adb", env);
  if (onPath) return onPath;
  const sdks = [env.ANDROID_HOME, env.ANDROID_SDK_ROOT, join(homedir(), "Android/Sdk"), join(homedir(), "Library/Android/sdk")];
  for (const s of sdks) if (s && existsSync(join(s, "platform-tools/adb"))) return join(s, "platform-tools/adb");
  return null;
}

export function adbInstallHint(os = platform()) {
  const zip = "https://developer.android.com/tools/releases/platform-tools (unzip, add platform-tools/ to PATH)";
  if (os === "darwin") return ["brew install --cask android-platform-tools", `or ${zip}`];
  if (os === "linux") return ["Fedora: sudo dnf install android-tools", "Debian/Ubuntu: sudo apt install adb", `or ${zip}`];
  return [zip];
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
    .map(([serial, state]) => ({ serial, state }));
}

export function runSetup({ install = true, color = process.stdout.isTTY && !process.env.NO_COLOR } = {}) {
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

  const adb = findAdb();
  if (adb) {
    const v = spawnSync(adb, ["version"], { encoding: "utf8" });
    ok(`adb: ${adb} (${(v.stdout ?? "").split("\n")[0].replace("Android Debug Bridge version ", "") || "version unknown"})`);
    const d = spawnSync(adb, ["devices"], { encoding: "utf8", timeout: 15000 });
    const devices = parseAdbDevices(d.stdout ?? "");
    const ready = devices.filter((x) => x.state === "device");
    if (ready.length) ok(`phone connected: ${ready.map((x) => x.serial).join(", ")} (only checked; write→usb is coming soon)`);
    else warn("no phone connected (fine for building; a phone is only for copying packs later)");
    for (const x of devices.filter((x) => x.state !== "device")) info(`${x.serial}: ${x.state}${x.state === "unauthorized" ? " (accept the USB debugging prompt on the phone)" : ""}`);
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
