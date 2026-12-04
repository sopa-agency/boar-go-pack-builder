#!/usr/bin/env node
// Layer 2 sizing, GPU side: a timed sample of r2 embeddings through a CUDA llama-server that this script
// starts on its own port and stops afterwards. Only a sample: never the full embed.
//
//   node scripts/layer2-gpu-bench.mjs --lang pt --model granite-...-Q8_0.gguf --server /path/llama-server
//        [--port 18290] [--bench 8192] [--parallel 8] [--batch 64] [--concurrency 8]
//
// The passages are sampled from the oracle the same way as layer2-estimate.mjs (title + passage, 1,200 chars max).
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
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
    server: { type: "string" },
    port: { type: "string", default: "18290" },
    bench: { type: "string", default: "8192" },
    parallel: { type: "string", default: "8" },
    batch: { type: "string", default: "64" },
    concurrency: { type: "string", default: "8" },
  },
});
const P = params.passages;
const positiveInt = (name) => {
  const n = Number(values[name]);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a positive integer, got "${values[name]}"`);
  return n;
};
for (const k of ["port", "bench", "parallel", "batch", "concurrency"]) positiveInt(k);
const db = new DatabaseSync(join(expand(params.outDir), `oracle-${values.lang}.sqlite`), { readOnly: true });
const want = Number(values.bench);
const sample = [];
for (const r of db.prepare("SELECT title, body FROM sections WHERE id % 97 = 0").iterate()) {
  for (const [s, e] of chunkArticle(r.body, P.chunkChars, P.maxChunkChars).slice(0, 1)) sample.push(`${r.title}\n${r.body.slice(s, e)}`.slice(0, 1200));
  if (sample.length >= want) break;
}
db.close();

const par = Number(values.parallel);
const url = `http://127.0.0.1:${values.port}`;
// The port must be free: a server already there would answer /health and the numbers would be someone else's.
try {
  await fetch(`${url}/health`, { signal: AbortSignal.timeout(2000) });
  throw new Error(`port ${values.port} is already in use; pick another with --port`);
} catch (e) {
  if (String(e.message).includes("already in use")) throw e;
}
const srv = spawn(values.server, ["-m", values.model, "--embedding", "--host", "127.0.0.1", "--port", values.port, "-ngl", "99",
  "-np", String(par), "-c", String(1024 * par), "-b", "4096", "-ub", "4096", "--no-webui"], { stdio: ["ignore", "ignore", "pipe"] });
let stderr = "";
srv.stderr.on("data", (d) => (stderr = (stderr + d).slice(-4000)));
const stop = () => srv.kill("SIGTERM");
process.on("exit", stop);
for (let i = 0; ; i++) {
  if (srv.exitCode !== null) throw new Error(`server exited ${srv.exitCode}: ${stderr.slice(-800)}`);
  try {
    if ((await fetch(`${url}/health`)).ok && srv.exitCode === null) break;
  } catch {}
  if (i > 240) throw new Error(`server didn't start: ${stderr.slice(-800)}`);
  await new Promise((r) => setTimeout(r, 500));
}
const embed = async (texts) => {
  const r = await fetch(`${url}/v1/embeddings`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: texts }) });
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const j = await r.json();
  return j.data.length;
};
await embed(sample.slice(0, 8)); // warm-up
const B = Number(values.batch);
const queue = [];
for (let i = 0; i < sample.length; i += B) queue.push(sample.slice(i, i + B));
const t = Date.now();
let done = 0;
await Promise.all(Array.from({ length: Number(values.concurrency) }, async () => { for (let b = queue.shift(); b; b = queue.shift()) { const n = await embed(b); done += n; } }));
const secs = (Date.now() - t) / 1000;
const gpu = stderr.match(/CUDA0[^\n]*/)?.[0] ?? "";
console.log(JSON.stringify({ lang: values.lang, passages: done, seconds: secs, perSecond: done / secs, parallel: par, batch: B, concurrency: Number(values.concurrency), avgChars: Math.round(sample.reduce((a, x) => a + x.length, 0) / sample.length), device: gpu }, null, 1));
stop();
process.exit(0);
