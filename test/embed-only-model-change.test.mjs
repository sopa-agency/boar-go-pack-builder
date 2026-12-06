// --embed-only with another embedding model drops the old model's chunk_vecs (and lead_vecs); with the same model
// chunk_vecs stay. A fake llama-embedding (test/fixtures) stands in for the CPU path.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as zlib from "node:zlib";
import { vectorsStay } from "../scripts/lib/wiki-pack-lib.mjs";

const ROOT = new URL("..", import.meta.url).pathname;
const BUILD = join(ROOT, "scripts/build-wiki-pack.mjs");
const FAKE = join(ROOT, "test/fixtures/fake-llama-embedding.mjs");
const zstd = Boolean(zlib.zstdDecompressSync);

test("vectorsStay: only the same model, never an unknown one", () => {
  assert.equal(vectorsStay("abc", "abc"), true);
  assert.equal(vectorsStay("abc", "def"), false);
  assert.equal(vectorsStay("", "abc"), false);
  assert.equal(vectorsStay(undefined, "abc"), false);
});

function run(storedSha) {
  const dir = mkdtempSync(join(tmpdir(), "embed-only-model-"));
  try {
    const shard = join(dir, "s.jsonl");
    const para = (w, n) => Array.from({ length: n }, (_, i) => `${w} sentence ${i} about the topic, long enough to fill a chunk.`).join(" ");
    writeFileSync(shard, [1, 2].map((id) => JSON.stringify({ page_id: id, title: `Article ${id}`, text: `Lead ${id}. ${para("Lead", 12)}\n\n## Part\n\n${para("Body", 40)}` })).join("\n") + "\n");
    const pack = join(dir, "p.sqlite");
    execFileSync(process.execPath, [BUILD, "--out", pack, "--shards", shard, "--no-embed", "--name", "Test pack"], { stdio: "pipe" });
    const model = join(dir, "model.gguf");
    writeFileSync(model, "not really a model");
    const sha = createHash("sha256").update("not really a model").digest("hex");
    let db = new DatabaseSync(pack);
    db.exec("CREATE TABLE chunk_vecs (chunk_id INTEGER PRIMARY KEY, scale REAL NOT NULL, vec BLOB NOT NULL)");
    db.prepare("INSERT INTO chunk_vecs VALUES (1, 0.01, ?)").run(Buffer.alloc(384));
    db.prepare("INSERT OR REPLACE INTO meta VALUES ('embeddingModelSha256', ?)").run(storedSha === "same" ? sha : storedSha);
    db.close();
    execFileSync(process.execPath, [BUILD, "--out", pack, "--shards", shard, "--embed-only", "--name", "Test pack",
      "--embedding-model", model, "--llama-embedding", FAKE, "--embed-threads", "3"], { stdio: "pipe" });
    db = new DatabaseSync(pack, { readOnly: true });
    const has = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'chunk_vecs'").get());
    const meta = db.prepare("SELECT value FROM meta WHERE key = 'embeddingModelSha256'").get()?.value;
    db.close();
    return { has, meta, sha };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("--embed-only with another model drops chunk_vecs", { skip: !zstd && "needs Node with zstd" }, () => {
  const r = run("0".repeat(64));
  assert.equal(r.has, false);
  assert.equal(r.meta, r.sha);
});

test("--embed-only with the same model keeps chunk_vecs", { skip: !zstd && "needs Node with zstd" }, () => {
  const r = run("same");
  assert.equal(r.has, true);
  assert.equal(r.meta, r.sha);
});
