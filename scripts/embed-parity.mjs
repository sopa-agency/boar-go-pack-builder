#!/usr/bin/env node
// Vector parity: the GPU path (lib/embed-server.mjs, a CUDA llama-server) against the CPU reference the shipped r2
// packs were embedded with (lib/embedding.mjs embedChunks through llama-embedding built from the app's llama.cpp).
// Samples chunks of a pack, embeds each with both, and reports the cosine between them; with vectors already in the
// pack (chunk_vecs / lead_vecs written by build-wiki-pack.mjs --embed-server) it also compares those stored int8 vectors.
//
//   node scripts/embed-parity.mjs --pack P.sqlite --model granite.gguf --llama-embedding BIN --server LLAMA_SERVER \
//        [--n 200] [--seed 7] [--port 18292] [--out parity.json] [--no-fresh]
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { zstdDecompressSync } from "node:zlib";
import { embedChunks, useEmbeddingModel, EMBEDDING_MODEL } from "./lib/embedding.mjs";
import { embedAll, referenceText, startEmbedServer } from "./lib/embed-server.mjs";
import { quantizeInt8 } from "./lib/knowledge-pack-lib.mjs";

const { values } = parseArgs({
  options: {
    pack: { type: "string" },
    model: { type: "string" },
    "llama-embedding": { type: "string" },
    server: { type: "string" },
    n: { type: "string", default: "200" },
    seed: { type: "string", default: "7" },
    port: { type: "string", default: "18292" },
    threads: { type: "string", default: "12" },
    out: { type: "string" },
    "no-fresh": { type: "boolean", default: false },
  },
});
const log = (m) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);
const N = Number(values.n);
const dims = 384;

// mulberry32: a fixed sample for a given seed
let st = Number(values.seed) >>> 0;
const rand = () => {
  st = (st + 0x6d2b79f5) >>> 0;
  let t = st;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const db = new DatabaseSync(values.pack, { readOnly: true });
const maxId = db.prepare("SELECT MAX(id) AS m FROM chunks").get().m;
const hasChunkVecs = !!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'chunk_vecs'").get();
const ids = new Set();
while (ids.size < Math.min(N, maxId)) ids.add(1 + Math.floor(rand() * maxId));
const row = db.prepare(`SELECT c.id AS cid, c.start, c.end, a.id, a.title, a.block_id, a.off, a.len FROM chunks c JOIN articles a ON a.id = c.article_id WHERE c.id = ?`);
const block = db.prepare("SELECT zdata FROM blocks WHERE id = ?");
const stored = hasChunkVecs ? db.prepare("SELECT scale, vec FROM chunk_vecs WHERE chunk_id = ?") : null;
const sample = [...ids].sort((a, b) => a - b).map((id) => {
  const r = row.get(id);
  const text = zstdDecompressSync(block.get(r.block_id).zdata).subarray(r.off, r.off + r.len).toString("utf8");
  const body = text.slice(r.start, r.end);
  const s = stored?.get(id);
  return { chunkId: id, title: r.title, body, stored: s ? { scale: s.scale, vec: new Int8Array(s.vec.buffer, s.vec.byteOffset, dims) } : null };
});
db.close();
log(`${sample.length} chunks sampled from ${values.pack} (seed ${values.seed}); stored chunk vectors: ${hasChunkVecs}`);

// CPU reference: exactly the shipped packs' path (embedChunks → llama-embedding, 4 processes × 3 threads)
await useEmbeddingModel({ model: values.model, llamaBin: values["llama-embedding"] });
const dir = mkdtempSync(join(tmpdir(), "boar-parity-"));
const t0 = Date.now();
const ref = await embedChunks(sample.map((s) => ({ title: s.title, body: s.body })), join(dir, "ref.f32"), Number(values.threads));
const refSecs = (Date.now() - t0) / 1000;
rmSync(dir, { recursive: true, force: true });

const cos = (a, ao, b, bo) => {
  let d = 0, na = 0, nb = 0;
  for (let k = 0; k < dims; k++) {
    d += a[ao + k] * b[bo + k];
    na += a[ao + k] * a[ao + k];
    nb += b[bo + k] * b[bo + k];
  }
  return d / Math.sqrt(na * nb);
};
const stats = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return { n: s.length, mean: s.reduce((a, x) => a + x, 0) / s.length, min: s[0], p01: s[Math.floor(s.length * 0.01)], p05: s[Math.floor(s.length * 0.05)], median: s[Math.floor(s.length / 2)] };
};

const result = { pack: values.pack, model: values.model, modelSha256: EMBEDDING_MODEL.sha256, reference: values["llama-embedding"], server: values.server, seed: Number(values.seed), refSeconds: refSecs };
const worst = [];
if (!values["no-fresh"]) {
  const srv = await startEmbedServer({ bin: values.server, model: values.model, port: Number(values.port), parallel: 2, log });
  let gpu;
  try {
    const t1 = Date.now();
    gpu = await embedAll(srv.url, sample.map((s) => referenceText(s.title, s.body)), { batch: 32, concurrency: 4, dims });
    result.gpuSeconds = (Date.now() - t1) / 1000;
    result.device = srv.device;
  } finally {
    srv.stop();
  }
  const fl = sample.map((_, i) => cos(ref, i * dims, gpu, i * dims));
  result.freshFloat = stats(fl);
  // As the app sees them: both sides quantized to int8 the builder's way
  const qr = quantizeInt8(ref, dims).data;
  const qg = quantizeInt8(gpu, dims).data;
  result.freshInt8 = stats(sample.map((_, i) => cos(qr, i * dims, qg, i * dims)));
  fl.forEach((c, i) => worst.push({ chunkId: sample[i].chunkId, title: sample[i].title, chars: referenceText(sample[i].title, sample[i].body).length, cos: c }));
}
if (hasChunkVecs) {
  const sv = sample.map((s, i) => (s.stored ? cos(ref, i * dims, s.stored.vec, 0) : null)).filter((x) => x !== null);
  result.storedInt8VsReferenceFloat = stats(sv);
  const qr = quantizeInt8(ref, dims).data;
  result.storedInt8VsReferenceInt8 = stats(sample.map((s, i) => (s.stored ? cos(qr, i * dims, s.stored.vec, 0) : null)).filter((x) => x !== null));
}
result.worst = worst.sort((a, b) => a.cos - b.cos).slice(0, 5);
result.pass = [result.freshFloat, result.storedInt8VsReferenceFloat].filter(Boolean).every((s) => s.mean >= 0.999);
console.log(JSON.stringify(result, null, 2));
if (values.out) writeFileSync(values.out, JSON.stringify(result, null, 2) + "\n");
process.exit(0);
