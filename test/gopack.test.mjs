// BOAR Go Pack: naming, ETA math, sizes, config parsing, plan rendering, the builder-log parser. No real build.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builderArgs, builderEnv, parseConfig } from "../gopack/lib/config.mjs";
import { estimateSize, estimateStages, loadTimings, runKey, saveRun, stageRemaining, totalRemaining } from "../gopack/lib/eta.mjs";
import { approx, clock, formatSize, stripAnsi, visibleLength } from "../gopack/lib/format.mjs";
import { countSelect, writePlainSelect } from "../gopack/lib/inputs.mjs";
import { charsToDepth, checkName, depthToChars, packName, parseName } from "../gopack/lib/naming.mjs";
import { makeStages, renderBuild, renderHeader, renderStage } from "../gopack/lib/plan.mjs";
import { applyEvent, parseLine, upsertCatalog } from "../gopack/lib/runner.mjs";
import { nodeOk, parseAdbDevices, platformToolsUrl, adbInstallPlans, stateAdvice, USB_STEPS, adbName, unzipCommand } from "../gopack/lib/setup.mjs";

const MB = 1024 * 1024;

// ── naming ─────────────────────────────────────────────────────────────────────

test("naming: the convention's examples come out of packName and parse back", () => {
  assert.equal(packName({ scope: "vital5", lang: "en", depth: "5500c" }), "wiki-vital5-en-5500c-r2");
  assert.equal(packName({ corpus: "law", scope: "lusophone", lang: "pt", depth: "full" }), "law-lusophone-pt-full-r2");
  assert.equal(packName({ scope: "vital5", lang: "en", depth: "12kc", ver: "fmt2" }), "wiki-vital5-en-12kc-r2-fmt2");
  assert.equal(packName({ scope: "vital5" }), "wiki-vital5-…-…-r2");
  for (const n of ["wiki-vital5-en-5500c-r2", "wiki-all-pt-full-r2", "wiki-history-en-5500c-r2", "wiki-vital5-en-12kc-r2"]) {
    assert.ok(parseName(n), n);
    assert.equal(packName(parseName(n)), n);
  }
  assert.deepEqual(parseName("wiki-home-diy-en-5500c-r2.sqlite"), { corpus: "wiki", scope: "home-diy", lang: "en", depth: "5500c", embed: "r2" });
  assert.equal(parseName("wiki-vital5-en-5500c-r2-limit300-x"), null);
  assert.equal(parseName("pack-vital5-en-5500c-r2"), null);
});

test("naming: depth tokens and char caps", () => {
  assert.equal(depthToChars("5500c"), 5500);
  assert.equal(depthToChars("12kc"), 12000);
  assert.equal(depthToChars("full"), 0);
  assert.equal(depthToChars("12k"), null);
  assert.equal(depthToChars("0c"), null);
  assert.equal(charsToDepth(5500), "5500c");
  assert.equal(charsToDepth(12000), "12kc");
  assert.equal(charsToDepth(0), "full");
});

test("naming: an edited name must be file-safe; off-convention is a warning only", () => {
  assert.deepEqual(checkName("wiki-vital5-en-5500c-r2"), { errors: [], warnings: [] });
  assert.equal(checkName("my-pack").errors.length, 0);
  assert.equal(checkName("my-pack").warnings.length, 1);
  assert.ok(checkName("My Pack").errors.length);
  assert.ok(checkName("../x").errors.length);
  assert.ok(checkName("").errors.length);
});

// ── formatting ─────────────────────────────────────────────────────────────────

test("sizes: MB, and GB past 1 GB", () => {
  assert.equal(formatSize(284 * MB), "284 MB");
  assert.equal(formatSize(18620 * MB), "18620 MB ~18.2 GB");
  assert.equal(formatSize(1024 * MB), "1024 MB ~1.0 GB");
  assert.equal(formatSize(1023 * MB), "1023 MB");
  assert.equal(formatSize(300 * 1024), "300 KB");
  assert.equal(formatSize(null), "—");
});

test("clock and approx: m:ss, h:mm:ss, ~ for no estimate", () => {
  assert.equal(clock(65), "1:05");
  assert.equal(clock(3725), "1:02:05");
  assert.equal(approx(null), "~");
  assert.equal(approx(26), "~0:26");
});

// ── config ─────────────────────────────────────────────────────────────────────

test("config: defaults fill in, the name follows the convention, paths are absolute", () => {
  const { config, errors } = parseConfig({ scope: "vital5", lang: "pt", depth: "12kc" });
  assert.deepEqual(errors, []);
  assert.equal(config.name, "wiki-vital5-pt-12kc-r2");
  assert.equal(config.capChars, 12000);
  assert.ok(config.paths.dist.startsWith("/"));
  assert.ok(!config.paths.model.startsWith("~"));
});

test("config: a number depth is a char cap; test and text-only builds are marked in the name", () => {
  assert.equal(parseConfig({ depth: 0 }).config.name, "wiki-vital5-en-full-r2");
  assert.equal(parseConfig({ depth: 5500, limit: 300 }).config.name, "wiki-vital5-en-5500c-r2-limit300");
  assert.equal(parseConfig({ skipEmbed: true }).config.name, "wiki-vital5-en-5500c-noembed");
  assert.equal(parseConfig({ name: "my-own" }).config.name, "my-own");
});

test("config: bad values are errors, each named", () => {
  const { config, errors } = parseConfig({ corpus: "law", scope: "vital4", lang: "multi", depth: "deep", embed: "bge", limit: -1, device: "tpu", oops: 1 });
  assert.equal(config, null);
  for (const w of ["corpus", "scope", "lang", "depth", "embed", "limit", "device", "oops"]) assert.ok(errors.some((e) => e.includes(w)), w);
  assert.match(parseConfig("{nope").errors[0], /not JSON/);
  assert.match(parseConfig("[]").errors[0], /object/);
  assert.match(parseConfig({ name: "Bad Name" }).errors[0], /name/);
});

test("config: builder arguments, through the builder's own flags", () => {
  const { config } = parseConfig({ scope: "history", lang: "en", depth: "full", limit: 10 });
  const args = builderArgs(config, { shards: ["/s/a.parquet", "/s/b.parquet"], select: "/w/sel.tsv", pageviews: null, redirects: null }, "/w/out.sqlite");
  const at = (f) => args[args.indexOf(f) + 1];
  assert.equal(args[0], "scripts/build-wiki-pack.mjs");
  assert.equal(at("--cap-chars"), "0");
  assert.equal(at("--select"), "/w/sel.tsv");
  assert.equal(at("--limit"), "10");
  assert.equal(at("--out"), "/w/out.sqlite");
  assert.ok(args.includes("--embedding-model") && args.includes("--llama-embedding"));
  assert.deepEqual(args.slice(args.indexOf("--shards") + 1), ["/s/a.parquet", "/s/b.parquet"]);
  const text = builderArgs(parseConfig({ skipEmbed: true }).config, { shards: ["/s/a.parquet"] }, "/o");
  assert.ok(text.includes("--no-embed") && !text.includes("--embedding-model"));
});

test("config: device cpu hides the GPUs from the embedder; auto leaves the environment alone", () => {
  const cpu = builderEnv(parseConfig({ device: "cpu" }).config, { PATH: "/bin" });
  assert.equal(cpu.CUDA_VISIBLE_DEVICES, "");
  assert.equal(cpu.PATH, "/bin");
  assert.equal(builderEnv(parseConfig({}).config, { PATH: "/bin" }).CUDA_VISIBLE_DEVICES, undefined);
});

test("inputs: topic lists lose their skip/cap columns for a standalone pack", () => {
  const dir = mkdtempSync(join(tmpdir(), "gopack-"));
  try {
    const src = join(dir, "t.tsv");
    writeFileSync(src, "4986\tBattle of Okinawa\tvital-history\t5500\t16000\nnot-an-id\tx\n42\tAnswer\n");
    assert.equal(countSelect(src), 2);
    writePlainSelect(src, join(dir, "o.tsv"));
    assert.equal(readFileSync(join(dir, "o.tsv"), "utf8"), "4986\tBattle of Okinawa\n42\tAnswer\n");
  } finally {
    rmSync(dir, { recursive: true });
  }
});

// ── ETA ────────────────────────────────────────────────────────────────────────

const run = (over) => ({ key: "k1", device: "cpu", units: 300, articles: 300, stages: { text: 4, embed: 22, catalog: 1 }, ...over });

test("eta: first run has no estimate", () => {
  const e = estimateStages([], { key: "k1", units: 300, skipEmbed: false, device: "cpu" });
  assert.deepEqual(e, { text: null, embed: null, catalog: null, basis: null });
  assert.equal(totalRemaining(makeStages({ device: "cpu" }, e)), null);
});

test("eta: the same build takes the same time; another build scales by articles", () => {
  const same = estimateStages([run()], { key: "k1", units: 300, device: "cpu" });
  assert.equal(same.basis, "same");
  assert.equal(same.embed, 22);
  const scaled = estimateStages([run()], { key: "k2", units: 3000, device: "cpu" });
  assert.equal(scaled.basis, "scaled");
  assert.equal(scaled.text, 40);
  assert.equal(scaled.embed, 220);
});

test("eta: the latest run wins, the same device first, and a text-only plan skips embed", () => {
  const runs = [run({ key: "a", stages: { text: 100, embed: 100, catalog: 1 } }), run({ key: "b", device: "auto", stages: { text: 1, embed: 1, catalog: 1 } }), run({ key: "c" })];
  assert.equal(estimateStages(runs, { key: "z", units: 300, device: "cpu" }).embed, 22);
  assert.equal(estimateStages(runs, { key: "z", units: 300, device: "auto" }).embed, 1);
  assert.equal(estimateStages(runs, { key: "z", units: 300, device: "cpu", skipEmbed: true }).embed, 0);
});

test("eta: remaining time from estimates, then from progress", () => {
  assert.equal(stageRemaining({ state: "done" }), 0);
  assert.equal(stageRemaining({ state: "next", est: 30 }), 30);
  assert.equal(stageRemaining({ state: "running", est: 30, elapsed: 10, frac: null }), 20);
  assert.equal(stageRemaining({ state: "running", est: 30, elapsed: 50, frac: null }), 0);
  assert.equal(stageRemaining({ state: "running", est: null, elapsed: 10, frac: 0.25 }), 30);
  assert.equal(stageRemaining({ state: "running", est: null, elapsed: 10, frac: 0.01 }), null);
  assert.equal(totalRemaining([{ state: "done" }, { state: "running", est: 30, elapsed: 10 }, { state: "next", est: 5 }, { state: "skipped" }]), 25);
  assert.equal(totalRemaining([{ state: "running", est: 30, elapsed: 10 }, { state: "next", est: null }]), null);
});

test("eta: timings persist per machine and the key separates builds", () => {
  const dir = mkdtempSync(join(tmpdir(), "gopack-"));
  try {
    const f = join(dir, "sub", "timings.json");
    assert.deepEqual(loadTimings(f).runs, []);
    saveRun(run(), f);
    saveRun(run({ key: "k2" }), f);
    assert.deepEqual(loadTimings(f).runs.map((r) => r.key), ["k1", "k2"]);
    const c = parseConfig({ limit: 300 }).config;
    assert.notEqual(runKey(c), runKey({ ...c, depth: "12kc" }));
    assert.notEqual(runKey(c), runKey({ ...c, device: "cpu" }));
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("size estimate: a big enough earlier run of that depth, else the reference pack", () => {
  const c = parseConfig({}).config;
  const ref = estimateSize([], c, 49798);
  assert.ok(ref > 250 * MB && ref < 350 * MB, formatSize(ref));
  const deeper = estimateSize([], parseConfig({ depth: "12kc" }).config, 49798);
  assert.ok(deeper > 1.6 * ref && deeper < 2.2 * ref);
  const runs = [{ capChars: 5500, skipEmbed: false, scope: "vital5", articles: 10000, sizeBytes: 100 * MB }];
  assert.equal(estimateSize(runs, c, 20000), 200 * MB);
  assert.equal(estimateSize([{ ...runs[0], articles: 300 }], c, 49798), ref);
  assert.equal(estimateSize([], c, 0), null);
});

// ── the screens ────────────────────────────────────────────────────────────────

test("plan: every stage is on screen from the first frame, with its device and state", () => {
  const c = parseConfig({ limit: 300, device: "cpu" }).config;
  const stages = makeStages(c, { text: 4, embed: 22, catalog: 0.1 });
  const screen = renderBuild({ header: { scope: "vital5", lang: "en", depth: "5500c", name: c.name, size: "~2 MB" }, name: c.name, size: "~2 MB", stages, elapsed: 0, eta: totalRemaining(stages), host: "box", basis: "same" });
  const rows = screen.split("\n").filter((l) => /chunk \+ FTS|embed r2|write catalog/.test(l));
  assert.equal(rows.length, 3);
  for (const r of rows) assert.match(r, /next$/);
  assert.match(rows[1], /embed r2\s+CPU/);
  assert.match(screen, /eta ~0:26/);
  assert.match(screen, /last run of this build on this machine \(box\)/);
  for (const l of screen.split("\n")) assert.ok(visibleLength(l) <= 80, `${visibleLength(l)} > 80: ${l}`);
});

test("plan: running, done, skipped and first-run rows", () => {
  assert.match(renderStage({ name: "chunk + FTS", who: "CPU", state: "done", elapsed: 4 }), /✓ chunk \+ FTS\s+CPU\s+█{14}\s+0:04\s+done/);
  assert.match(renderStage({ name: "embed r2", who: "GPU", state: "running", est: 20, elapsed: 10, frac: 0.5, detail: "150 leads" }), /❯ embed r2\s+GPU\s+█{7}░{7}\s+0:10 \/ ~0:20\s+running · 150 leads/);
  assert.match(renderStage({ name: "embed r2", who: "GPU", state: "skipped" }), /skipped/);
  assert.match(renderStage({ name: "write catalog", who: "CPU", state: "next", est: null }), /·.*~\s+next$/);
  const first = renderBuild({ header: {}, name: "x", stages: makeStages({}), elapsed: 3, eta: null, host: "box", basis: null });
  assert.match(first, /eta ~\n/);
  assert.match(first, /first run on this machine/);
});

test("plan: the header shows coming-soon features, greyed text with no color codes when color is off", () => {
  const h = renderHeader({ scope: "vital5", lang: null, depth: null, name: "wiki-vital5-…-…-r2" });
  assert.equal(h, stripAnsi(h));
  for (const w of ["docs (PDF/EPUB + OCR)", "audiobook (ASR)", "media+video", "write→usb", "hf upload"]) assert.ok(h.includes(w), w);
  assert.ok(renderHeader({}, { color: true }).includes("\x1b["));
  for (const l of h.split("\n")) assert.equal(visibleLength(l), 62);
});

// ── the builder's log ──────────────────────────────────────────────────────────

test("builder log: lines become events", () => {
  assert.deepEqual(parseLine("[23:56:50] /x/enwiki-000_00000.parquet: 421456 rows"), { type: "shardStart", shard: "/x/enwiki-000_00000.parquet", rows: 421456 });
  assert.deepEqual(parseLine("[23:56:50] shard 2/15 done; pack 0.10 GB, 400.0 GB free"), { type: "shardDone", i: 2, n: 15 });
  assert.deepEqual(parseLine("[23:56:50] 33 articles (33 full), 174 chunks, 0.00 GB text"), { type: "articles", n: 33 });
  assert.equal(parseLine('[23:56:53] text done: {"articles":300,"chunks":1718}').stats.articles, 300);
  assert.equal(parseLine("[23:56:53] embedding model /m.gguf (sha256 bf3c)").type, "embedStart");
  assert.deepEqual(parseLine("[23:57:15] embeddings: 300/300 (14/s, ~0 min left)"), { type: "embedProgress", done: 300, total: 300 });
  assert.deepEqual(parseLine("[23:57:15] lead embeddings: 300 (0 reused from --reuse-vectors)"), { type: "leads", n: 300 });
  assert.equal(parseLine("✗ Error: boom").type, "error");
  assert.equal(parseLine('  "chunks": 1718,'), null);
});

test("builder log: events walk the stages text → embed → catalog", () => {
  const stages = makeStages({ device: "cpu" }, {});
  const ctx = {};
  const at = (ev, t) => applyEvent(stages, ev, ctx, t * 1000).map((s) => s.state).join(",");
  assert.equal(at({ type: "start" }, 0), "running,next,next");
  at({ type: "textDone", stats: { articles: 300 } }, 3);
  assert.equal(at({ type: "embedStart" }, 4), "done,running,next");
  assert.equal(stages[0].elapsed, 4);
  at({ type: "embedProgress", done: 150, total: 300 }, 10);
  assert.equal(stages[1].frac, 0.5);
  assert.equal(at({ type: "leads", n: 300 }, 26), "done,done,running");
  assert.equal(at({ type: "exit", code: 0 }, 27), "done,done,running");
  assert.equal(at({ type: "catalogDone" }, 27.5), "done,done,done");
  assert.equal(stages[2].elapsed, 1.5);
  const failing = makeStages({}, {});
  applyEvent(failing, { type: "start" }, {}, 0);
  applyEvent(failing, { type: "exit", code: 1 }, {}, 5000);
  assert.deepEqual(failing.map((s) => s.state), ["failed", "next", "next"]);
});

test("catalog: one entry per pack id, replaced on rebuild", () => {
  const dir = mkdtempSync(join(tmpdir(), "gopack-"));
  try {
    const f = join(dir, "catalog.json");
    upsertCatalog(f, { id: "b", sizeBytes: 1 });
    upsertCatalog(f, { id: "a", sizeBytes: 1 });
    const cat = upsertCatalog(f, { id: "b", sizeBytes: 2 });
    assert.deepEqual(cat.packs.map((p) => [p.id, p.sizeBytes]), [["a", 1], ["b", 2]]);
    assert.equal(JSON.parse(readFileSync(f, "utf8")).format, "boar-gopack-catalog");
  } finally {
    rmSync(dir, { recursive: true });
  }
});

// ── setup ──────────────────────────────────────────────────────────────────────

test("setup: Node version gate and adb devices parsing", () => {
  assert.ok(nodeOk("22.15.0"));
  assert.ok(nodeOk("24.1.0"));
  assert.ok(!nodeOk("22.14.9"));
  assert.ok(!nodeOk("20.18.0"));
  const out = "List of devices attached\n5485cf25\tdevice\nemulator-5554\toffline\nR58\tunauthorized\n\n";
  assert.deepEqual(parseAdbDevices(out), [
    { serial: "5485cf25", state: "device" },
    { serial: "emulator-5554", state: "offline" },
    { serial: "R58", state: "unauthorized" },
  ]);
  assert.deepEqual(parseAdbDevices("* daemon started successfully\nList of devices attached\n\n"), []);
});

test("setup: adb is installed when missing, with a plan per OS and Google's zip last", () => {
  assert.equal(platformToolsUrl("linux"), "https://dl.google.com/android/repository/platform-tools-latest-linux.zip");
  assert.equal(platformToolsUrl("darwin"), "https://dl.google.com/android/repository/platform-tools-latest-darwin.zip");
  assert.equal(platformToolsUrl("win32"), "https://dl.google.com/android/repository/platform-tools-latest-windows.zip");
  // No package manager on PATH: no plans, the zip does it.
  assert.deepEqual(adbInstallPlans("linux", { PATH: "" }), []);
});

test("setup: the USB-debugging steps and what each phone state asks of the person", () => {
  assert.equal(USB_STEPS.length, 5);
  assert.match(USB_STEPS[0], /Build number 7 times/);
  assert.match(USB_STEPS[1], /USB debugging/);
  assert.match(USB_STEPS[3], /Allow/);
  assert.equal(stateAdvice("device"), null);
  assert.match(stateAdvice("unauthorized"), /tap Allow/);
  assert.match(stateAdvice("offline"), /plug/);
  assert.deepEqual(parseAdbDevices("List of devices attached\nABC\tno permissions (missing udev rules); see [http://...]\n"), [{ serial: "ABC", state: "no permissions" }]);
  assert.match(stateAdvice("no permissions"), /udev/);
});

test("setup: adb.exe on Windows, adb elsewhere; a zip unpacks with unzip, python3, or tar only where tar reads zip", () => {
  assert.equal(adbName("win32"), "adb.exe");
  assert.equal(adbName("linux"), "adb");
  // Nothing on PATH: GNU tar can't read zip, so Linux has no way; macOS's tar can.
  assert.equal(unzipCommand("a.zip", "d", "linux", { PATH: "" }), null);
  assert.deepEqual(unzipCommand("a.zip", "d", "darwin", { PATH: "" }), ["tar", "-xf", "a.zip", "-C", "d"]);
});
