// --refresh-escaped-leads: the lead_vecs of leads with a backslash escape that llama-embedding processed (before
// --no-escape) are embedded again with --no-escape; every other row of every table, and meta apart from
// meta.vectors.escapedLeadsRefreshed, stays as it was. A fake llama-embedding (test/fixtures) stands in for the CPU path.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import * as zlib from "node:zlib";
import { changedByEscapes, processEscapes } from "../scripts/lib/embedding.mjs";
import { referenceText } from "../scripts/lib/embed-server.mjs";
import { fakeVector } from "./fixtures/fake-llama-server.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BUILD = join(ROOT, "scripts/build-wiki-pack.mjs");
const FAKE = join(ROOT, "test/fixtures/fake-llama-embedding.mjs");
const zstd = Boolean(zlib.zstdDecompressSync);

test("processEscapes follows llama.cpp's string_process_escapes", () => {
  assert.equal(processEscapes("\\theta"), "\theta");
  assert.equal(processEscapes("a\\nb\\rc\\'d\\\"e\\\\f"), "a\nb\rc'd\"e\\f");
  assert.equal(processEscapes("\\\\theta"), "\\theta"); // the pair is consumed first
  assert.equal(processEscapes("\\x41 \\x 1 \\x+1 \\xg1 \\x4"), "A \x01 \x01 \\xg1 \\x4");
  for (const kept of ["\\alpha", "\\frac{1}{2}", "C:\\Users", "end\\", "\\0", "\\x"]) {
    assert.equal(processEscapes(kept), kept, kept);
    assert.equal(changedByEscapes(kept), false, kept);
  }
  for (const changed of ["\\theta", "\\nabla", "\\right)", "\\tau", "a \\\\ b", "\\'", "\\x7f"]) assert.equal(changedByEscapes(changed), true, changed);
});

test("--refresh-escaped-leads: only the escaped leads' lead_vecs rows change", { skip: !zstd && "needs Node with zstd" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "refresh-escaped-"));
  try {
    const shard = join(dir, "s.jsonl");
    const para = (w, n) => Array.from({ length: n }, (_, i) => `${w} sentence ${i} about the topic, long enough to fill a chunk.`).join(" ");
    const leads = { 1: "Plain lead.", 2: "The angle \\theta and \\nabla f.", 3: "Kept: \\alpha and \\frac{a}{b}." };
    writeFileSync(shard, [1, 2, 3].map((id) => JSON.stringify({ page_id: id, title: `Article ${id}`, text: `${leads[id]} ${para("Lead", 12)}\n\n## Part\n\n${para("Body", 40)}` })).join("\n") + "\n");
    const pack = join(dir, "p.sqlite");
    execFileSync(process.execPath, [BUILD, "--out", pack, "--shards", shard, "--no-embed", "--name", "Test pack"], { stdio: "pipe" });
    const model = join(dir, "model.gguf");
    writeFileSync(model, "not really a model");
    const sha = createHash("sha256").update("not really a model").digest("hex");
    // The pack as the old CPU build left it: each lead embedded with the escapes applied.
    let db = new DatabaseSync(pack);
    db.exec("CREATE TABLE lead_vecs (article_id INTEGER PRIMARY KEY, scale REAL NOT NULL, vec BLOB NOT NULL)");
    const leadText = (articleId) => {
      const r = db.prepare(`SELECT a.title, a.block_id, a.off, a.len, c.start, c.end FROM articles a JOIN chunks c ON c.article_id = a.id
        WHERE a.id = ? ORDER BY c.id LIMIT 1`).get(articleId);
      const text = zlib.zstdDecompressSync(db.prepare("SELECT zdata FROM blocks WHERE id = ?").get(r.block_id).zdata).subarray(r.off, r.off + r.len).toString("utf8");
      return referenceText(r.title, text.slice(r.start, r.end));
    };
    const int8 = (v) => Buffer.from(Int8Array.from(v, (x) => Math.round(x / (Math.max(...v.map(Math.abs)) / 127))).buffer);
    const ids = db.prepare("SELECT id FROM articles ORDER BY id").all().map((r) => r.id);
    for (const id of ids) db.prepare("INSERT INTO lead_vecs VALUES (?, 0.01, ?)").run(id, int8(fakeVector(processEscapes(leadText(id)))));
    db.prepare("UPDATE meta SET value = ? WHERE key = 'embeddingModelSha256'").run(sha);
    db.prepare("INSERT OR REPLACE INTO meta VALUES ('vectors', ?)").run(JSON.stringify({ chunkVecs: 0, kept: "as is" }));
    const escapedId = ids.find((id) => leadText(id).includes("\\theta"));
    assert.ok(escapedId, "the fixture has a lead with \\theta");
    const dump = (d) => {
      const out = {};
      for (const { name } of d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'fts%' ORDER BY name").all()) {
        out[name] = d.prepare(`SELECT * FROM "${name}"`).all().map((r) => JSON.stringify(r, (k, v) => (v instanceof Uint8Array ? Buffer.from(v).toString("hex") : v)));
      }
      return out;
    };
    const before = dump(db);
    db.close();

    const out = execFileSync(process.execPath, [BUILD, "--out", pack, "--refresh-escaped-leads", "--embedding-model", model, "--llama-embedding", FAKE, "--embed-threads", "3"], { encoding: "utf8" });
    assert.match(out, /"leads": 1/);

    db = new DatabaseSync(pack, { readOnly: true });
    const after = dump(db);
    // lead_vecs: one row changed, the escaped one, to the vector of the text as written.
    const changed = after.lead_vecs.filter((r, i) => r !== before.lead_vecs[i]).map((r) => JSON.parse(r).article_id);
    assert.deepEqual(changed, [escapedId]);
    const row = db.prepare("SELECT vec FROM lead_vecs WHERE article_id = ?").get(escapedId);
    const got = new Int8Array(row.vec.buffer, row.vec.byteOffset, 384);
    const want = fakeVector(leadText(escapedId));
    let d = 0, n = 0;
    for (let k = 0; k < 384; k++) (d += got[k] * want[k], n += got[k] * got[k]);
    assert.ok(d / Math.sqrt(n) > 0.999, `cosine ${d / Math.sqrt(n)}`);
    // meta: only meta.vectors gains escapedLeadsRefreshed.
    const metaOf = (rows) => Object.fromEntries(rows.map((r) => JSON.parse(r)).map((r) => [r.key, r.value]));
    const mb = metaOf(before.meta), ma = metaOf(after.meta);
    const vectors = JSON.parse(ma.vectors);
    assert.equal(vectors.escapedLeadsRefreshed.leads, 1);
    assert.equal(vectors.escapedLeadsRefreshed.of, ids.length);
    delete vectors.escapedLeadsRefreshed;
    assert.deepEqual(vectors, JSON.parse(mb.vectors));
    delete ma.vectors, delete mb.vectors;
    assert.deepEqual(ma, mb);
    // Every other table: row for row the same.
    for (const t of Object.keys(before)) if (t !== "lead_vecs" && t !== "meta") assert.deepEqual(after[t], before[t], t);
    const summary = JSON.parse(readFileSync(`${pack}.json`, "utf8"));
    assert.equal(summary.sha256, createHash("sha256").update(readFileSync(pack)).digest("hex"));
    assert.deepEqual(summary.escapedLeadsRefreshed.articleIds, [escapedId]);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--refresh-escaped-leads leaves a pack without escaped leads byte for byte as it was", { skip: !zstd && "needs Node with zstd" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "refresh-escaped-"));
  try {
    const shard = join(dir, "s.jsonl");
    writeFileSync(shard, JSON.stringify({ page_id: 1, title: "A", text: "Some text about A, with \\alpha only. ".repeat(20) }) + "\n");
    const pack = join(dir, "p.sqlite");
    execFileSync(process.execPath, [BUILD, "--out", pack, "--shards", shard, "--no-embed"], { stdio: "pipe" });
    const model = join(dir, "model.gguf");
    writeFileSync(model, "m");
    const db = new DatabaseSync(pack);
    db.exec("CREATE TABLE lead_vecs (article_id INTEGER PRIMARY KEY, scale REAL NOT NULL, vec BLOB NOT NULL)");
    db.prepare("INSERT INTO lead_vecs SELECT id, 0.5, zeroblob(384) FROM articles").run();
    db.prepare("UPDATE meta SET value = ? WHERE key = 'embeddingModelSha256'").run(createHash("sha256").update("m").digest("hex"));
    db.close();
    const before = readFileSync(pack);
    const out = execFileSync(process.execPath, [BUILD, "--out", pack, "--refresh-escaped-leads", "--embedding-model", model, "--llama-embedding", FAKE], { encoding: "utf8" });
    assert.match(out, /"unchanged": true/);
    assert.ok(readFileSync(pack).equals(before));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
