// build-wiki-pack.mjs --add-chunk-vecs on a finished pack: chunk_vecs for every chunk, and nothing else changes
// (lead_vecs, meta apart from meta.vectors). A fake llama-server (test/fixtures) stands in for the GPU.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import * as zlib from "node:zlib";
import { referenceText } from "../scripts/lib/embed-server.mjs";
import { fakeVector } from "./fixtures/fake-llama-server.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BUILD = join(ROOT, "scripts/build-wiki-pack.mjs");
const FAKE = join(ROOT, "test/fixtures/fake-llama-server.mjs");
const zstd = Boolean(zlib.zstdDecompressSync);

test("--add-chunk-vecs: chunk_vecs = chunks, lead_vecs and meta untouched apart from meta.vectors", { skip: !zstd && "needs Node with zstd" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "add-chunk-vecs-"));
  try {
    const shard = join(dir, "s.jsonl");
    const para = (w, n) => Array.from({ length: n }, (_, i) => `${w} sentence ${i} about the topic, long enough to fill a chunk.`).join(" ");
    writeFileSync(shard, [1, 2, 3].map((id) => JSON.stringify({ page_id: id, title: `Article ${id}`, text: `${para("Lead", 12)}\n\n## Part\n\n${para("Body", 40)}` })).join("\n") + "\n");
    const pack = join(dir, "p.sqlite");
    execFileSync(process.execPath, [BUILD, "--out", pack, "--shards", shard, "--no-embed", "--name", "Test pack"], { stdio: "pipe" });
    const model = join(dir, "model.gguf");
    writeFileSync(model, "not really a model");
    const sha = createHash("sha256").update("not really a model").digest("hex");
    // The pack as a CPU build leaves it: lead_vecs and the model's SHA in meta.
    let db = new DatabaseSync(pack);
    db.exec("CREATE TABLE lead_vecs (article_id INTEGER PRIMARY KEY, scale REAL NOT NULL, vec BLOB NOT NULL)");
    const leads = db.prepare("SELECT article_id, MIN(id) AS cid FROM chunks GROUP BY article_id").all();
    for (const l of leads) db.prepare("INSERT INTO lead_vecs VALUES (?, 0.5, ?)").run(l.article_id, Buffer.alloc(384, l.article_id));
    db.prepare("UPDATE meta SET value = ? WHERE key = 'embeddingModelSha256'").run(sha);
    db.prepare("INSERT OR REPLACE INTO meta VALUES ('notice', 'kept as is')").run();
    const metaBefore = Object.fromEntries(db.prepare("SELECT key, value FROM meta").all().map((r) => [r.key, r.value]));
    const leadBefore = db.prepare("SELECT article_id, scale, hex(vec) AS v FROM lead_vecs ORDER BY article_id").all();
    const chunks = db.prepare("SELECT COUNT(*) AS n FROM chunks").get().n;
    db.close();
    assert.ok(chunks > leads.length, "the fixture has more chunks than articles");

    execFileSync(process.execPath, [BUILD, "--out", pack, "--add-chunk-vecs", "--embed-server", FAKE, "--embedding-model", model, "--embed-port", "18397"], { stdio: "pipe" });

    db = new DatabaseSync(pack, { readOnly: true });
    const metaAfter = Object.fromEntries(db.prepare("SELECT key, value FROM meta").all().map((r) => [r.key, r.value]));
    const vectors = JSON.parse(metaAfter.vectors);
    delete metaAfter.vectors;
    assert.deepEqual(metaAfter, metaBefore);
    assert.equal(vectors.chunkVecs, chunks);
    assert.equal(vectors.leadVecsKept, true);
    assert.equal(vectors.leadCheck.n, leads.length);
    assert.deepEqual(db.prepare("SELECT article_id, scale, hex(vec) AS v FROM lead_vecs ORDER BY article_id").all(), leadBefore);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM chunk_vecs").get().n, chunks);
    // Each stored vector is the int8 of the server's vector for referenceText(title, chunk).
    const r = db.prepare(`SELECT c.id, c.start, c.end, a.title, a.block_id, a.off, a.len, v.scale, v.vec FROM chunks c
      JOIN articles a ON a.id = c.article_id JOIN chunk_vecs v ON v.chunk_id = c.id ORDER BY c.id LIMIT 1 OFFSET 1`).get();
    const text = zlib.zstdDecompressSync(db.prepare("SELECT zdata FROM blocks WHERE id = ?").get(r.block_id).zdata).subarray(r.off, r.off + r.len).toString("utf8");
    const want = fakeVector(referenceText(r.title, text.slice(r.start, r.end)));
    const got = new Int8Array(r.vec.buffer, r.vec.byteOffset, 384);
    assert.equal(got.length, 384);
    let d = 0, n = 0;
    for (let k = 0; k < 384; k++) (d += got[k] * want[k], n += got[k] * got[k]);
    assert.ok(d / Math.sqrt(n) > 0.999, `cosine ${d / Math.sqrt(n)}`);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--add-chunk-vecs refuses a pack embedded with another model", { skip: !zstd && "needs Node with zstd" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "add-chunk-vecs-"));
  try {
    const shard = join(dir, "s.jsonl");
    writeFileSync(shard, JSON.stringify({ page_id: 1, title: "A", text: "Some text about A. ".repeat(20) }) + "\n");
    const pack = join(dir, "p.sqlite");
    execFileSync(process.execPath, [BUILD, "--out", pack, "--shards", shard, "--no-embed"], { stdio: "pipe" });
    const model = join(dir, "model.gguf");
    writeFileSync(model, "x");
    assert.throws(() => execFileSync(process.execPath, [BUILD, "--out", pack, "--add-chunk-vecs", "--embed-server", FAKE, "--embedding-model", model, "--embed-port", "18398"], { stdio: "pipe" }), /embedded with/);
    const db = new DatabaseSync(pack, { readOnly: true });
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'chunk_vecs'").get(), undefined);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
