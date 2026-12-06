#!/usr/bin/env node
// Layer 2 sizing: how many passages the oracle holds (packs' passage size), and a real CPU embedding
// throughput sample with the r2 search model through llama.cpp's llama-embedding (the binary the packs
// are embedded with). CPU only. Read-only on the oracle.
//
//   node scripts/layer2-estimate.mjs --lang pt --model granite-...-Q8_0.gguf --llama-embedding /path/llama-embedding
//        [--sample-every 100] [--bench 1536] [--procs 4] [--threads-per-proc 3] [--titles-file FILE]
//
// Passage count: every --sample-every'th section (by id) is chunked with chunkArticle(chunkChars, maxChunkChars)
// and the count is scaled up. --titles-file (one title per line) also counts the passages of just those articles
// (option b: embed only candidate articles).
import { execFile } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { chunkArticle } from "./lib/oracle-lib.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const params = JSON.parse(readFileSync(join(HERE, "..", "params", "oracle.json"), "utf8"));
const expand = (p) => (p?.startsWith("~/") ? join(homedir(), p.slice(2)) : p);
const { values } = parseArgs({
  options: {
    lang: { type: "string" },
    model: { type: "string" },
    "llama-embedding": { type: "string" },
    "sample-every": { type: "string", default: "100" },
    bench: { type: "string", default: "1536" },
    procs: { type: "string", default: "4" },
    "threads-per-proc": { type: "string", default: "3" },
    "titles-file": { type: "string" },
  },
});
const P = params.passages;
for (const k of ["sample-every", "bench", "procs", "threads-per-proc"]) {
  const n = Number(values[k]);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${k} must be a positive integer, got "${values[k]}"`);
}
const db = new DatabaseSync(join(expand(params.outDir), `oracle-${values.lang}.sqlite`), { readOnly: true });
const every = Number(values["sample-every"]);
const res = { lang: values.lang };

// ---- passage count ----
let t = Date.now();
let sampled = 0;
let passages = 0;
let chars = 0;
const sample = [];
for (const r of db.prepare(`SELECT title, body FROM sections WHERE id % ${every} = 0`).iterate()) {
  sampled++;
  const spans = chunkArticle(r.body, P.chunkChars, P.maxChunkChars);
  passages += spans.length;
  chars += r.body.length;
  if (sample.length < Number(values.bench) && sampled % 7 === 0) for (const [s, e] of spans.slice(0, 1)) sample.push(`${r.title}\n${r.body.slice(s, e)}`.slice(0, 1200));
}
const sections = db.prepare("SELECT count(*) AS n FROM sections").get().n;
res.sections = sections;
res.sampledSections = sampled;
res.passagesEstimate = Math.round((passages / sampled) * sections);
res.avgPassageChars = Math.round(chars / passages);
res.countSeconds = (Date.now() - t) / 1000;

if (values["titles-file"]) {
  const titles = readFileSync(values["titles-file"], "utf8").split("\n").filter(Boolean);
  const q = db.prepare("SELECT s.body FROM sections s JOIN articles a ON a.id = s.article_id WHERE a.title = ? COLLATE NOCASE");
  let n = 0;
  let found = 0;
  for (const ti of titles) {
    const rows = q.all(ti);
    if (rows.length) found++;
    for (const r of rows) n += chunkArticle(r.body, P.chunkChars, P.maxChunkChars).length;
  }
  res.candidateArticles = found;
  res.candidatePassages = n;
}

// ---- throughput (CPU) ----
const SEP = "\n<#boar-sep#>\n";
const embed = (texts, threads) =>
  new Promise((ok, fail) => {
    const file = join(tmpdir(), `oracle-l2-${process.pid}-${Math.random().toString(36).slice(2)}.txt`);
    writeFileSync(file, texts.map((x) => x.replaceAll(SEP, "\n").trim() || ".").join(SEP));
    const args = ["-m", values.model, "-f", file, "--no-escape", "--embd-separator", SEP, "--embd-normalize", "2", "--embd-output-format", "json", "-c", "512", "-b", "2048", "-ub", "2048", "-t", String(threads), "-ngl", "0"];
    execFile(values["llama-embedding"], args, { maxBuffer: 1 << 30 }, (err, stdout, stderr) => {
      rmSync(file, { force: true });
      if (err) return fail(new Error(stderr.split("\n").slice(-4).join(" | ")));
      ok(JSON.parse(stdout).data.length);
    });
  });
const procs = Number(values.procs);
const tpp = Number(values["threads-per-proc"]);
const batches = [];
for (let i = 0; i < sample.length; i += 128) batches.push(sample.slice(i, i + 128));
t = Date.now();
let done = 0;
const queue = [...batches];
await Promise.all(Array.from({ length: procs }, async () => { for (let b = queue.shift(); b; b = queue.shift()) { const n = await embed(b, tpp); done += n; } }));
const secs = (Date.now() - t) / 1000;
res.bench = { passages: done, seconds: secs, perSecond: done / secs, procs, threadsPerProc: tpp, avgChars: Math.round(sample.reduce((a, x) => a + x.length, 0) / sample.length) };
res.cpuHoursAll = res.passagesEstimate / res.bench.perSecond / 3600;
// int8 vector (dims) + float scale + rowid/page overhead ≈ dims + 16 bytes
res.vectorBytesAll = res.passagesEstimate * (384 + 16);
console.log(JSON.stringify(res, null, 1));
