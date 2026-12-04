#!/usr/bin/env node
// Builds the full-source oracle for one language: every Wikipedia article from the FineWiki parquet
// shards, uncapped, one row per section, with an FTS5 index and the redirects. Resumable: each stage
// records itself and is skipped on a re-run.
//
//   node scripts/oracle-build.mjs --lang en [--params params/oracle.json] [--jobs N] [--out-name work|convention]
//
// Stages (out = <outDir>/oracle-<lang>.sqlite, work = <outDir>/work/<lang>/):
//   1. parts      one SQLite per shard (articles + sections, no index), built in parallel child processes;
//                 a shard's part is written to .tmp and renamed when complete, so a finished part is never redone
//   2. merge      parts copied into out, one transaction per part (parts_done records it); page ids deduplicated
//   3. redirects  <wiki>-latest-redirect.sql.gz + the multistream index → redirects(title, article_id)
//   4. fts        FTS5 'rebuild' over sections (external content); redone from scratch if interrupted
//   5. done       meta stats; the parts are deleted
//
// Schema of out:
//   meta(key, value)
//   articles(id, page_id UNIQUE, title, len, cap_end, shard)     len: UTF-16 length of the article text;
//                                                                cap_end: length of the text a pack capped at packCap holds (a prefix)
//   sections(id, article_id, ord, title, path, start, end, body) start/end: UTF-16 offsets into the article text
//                                                                (NULL for the '(infobox, all facts)' extra)
//   fts(title, path, body)  content='sections'
//   redirects(title COLLATE NOCASE, article_id)
//   parts_done(shard, articles, sections), stages(name, at)
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, globSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { basename, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { createGunzip } from "node:zlib";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { asyncBufferFromFile, parquetMetadataAsync, parquetReadObjects } from "hyparquet";
import { compressors } from "hyparquet-compressors";
import { articleText, depthOf, fullInfobox, packName, splitSections } from "./lib/oracle-lib.mjs";
import { parseIndexLine, parseRedirectRows } from "./lib/wiki-pack-lib.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const log = (msg) => console.log(`[${new Date().toISOString().replace("T", " ").slice(0, 19)}] ${msg}`);
const expand = (p) => (p?.startsWith("~/") ? join(homedir(), p.slice(2)) : p);

const { values } = parseArgs({
  options: {
    lang: { type: "string" },
    params: { type: "string", default: join(HERE, "..", "params", "oracle.json") },
    jobs: { type: "string" },
    part: { type: "string" }, // internal: build one shard's part
    "part-out": { type: "string" },
    limit: { type: "string" }, // internal/testing: rows per shard
    "out-name": { type: "string", default: "work" }, // work: oracle-<lang>.sqlite; convention: docs/NAMING.md name
  },
});
const params = JSON.parse(readFileSync(values.params, "utf8"));
const lang = values.lang;
const L = params.langs[lang];
if (!L) throw new Error(`--lang must be one of ${Object.keys(params.langs).join(", ")}`);
const outDir = expand(params.outDir);
const naming = JSON.parse(readFileSync(join(HERE, "..", "params", "naming.json"), "utf8"));
const conventionName = packName({ ...params.naming, lang, depth: depthOf(params.text.capChars) }, naming);
const out = join(outDir, values["out-name"] === "convention" ? conventionName : `oracle-${lang}.sqlite`);
const positiveInt = (name, v) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a positive integer, got "${v}"`);
  return n;
};
const limit = values.limit === undefined ? 0 : positiveInt("limit", values.limit);
const jobs = positiveInt("jobs", values.jobs ?? params.build.jobs);
// Build identity: what shapes the output. A different identity never reuses this database or its parts.
const identity = {
  params: { text: params.text, sections: params.sections, passages: params.passages, fts: params.fts, lang: L },
  limit,
};
const identityHash = createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 12);
// work files are scoped to the output database and the identity, so two output modes or settings never share parts
const work = join(outDir, "work", `${basename(out, ".sqlite")}-${identityHash}`);

if (values.part) {
  await buildPart(values.part, values["part-out"]);
  process.exit(0);
}

const t0 = Date.now();
mkdirSync(work, { recursive: true });
const shards = globSync(expand(L.shards)).sort();
if (!shards.length) throw new Error(`no shards match ${L.shards}`);
log(`oracle-${lang}: ${shards.length} shards → ${out}`);

const db = new DatabaseSync(out);
db.exec(`
  PRAGMA page_size = 8192; PRAGMA journal_mode = TRUNCATE; PRAGMA synchronous = OFF; PRAGMA cache_size = -2000000;
  PRAGMA temp_store = FILE;
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS stages (name TEXT PRIMARY KEY, at TEXT NOT NULL, seconds REAL);
  CREATE TABLE IF NOT EXISTS parts_done (shard TEXT PRIMARY KEY, articles INTEGER, sections INTEGER);
  CREATE TABLE IF NOT EXISTS articles (id INTEGER PRIMARY KEY, page_id INTEGER NOT NULL UNIQUE, title TEXT NOT NULL,
                                       len INTEGER NOT NULL, cap_end INTEGER NOT NULL, shard TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS sections (id INTEGER PRIMARY KEY, article_id INTEGER NOT NULL, ord INTEGER NOT NULL,
                                       title TEXT NOT NULL, path TEXT NOT NULL, start INTEGER, end INTEGER, body TEXT NOT NULL);
`);
const done = (name) => Boolean(db.prepare("SELECT 1 FROM stages WHERE name = ?").get(name));
const mark = (name, since) => db.prepare("INSERT OR REPLACE INTO stages VALUES (?, ?, ?)").run(name, new Date().toISOString(), (Date.now() - since) / 1000);
const setMeta = (k, v) => db.prepare("INSERT OR REPLACE INTO meta VALUES (?, ?)").run(k, typeof v === "string" ? v : JSON.stringify(v));

{
  const shardNames = shards.map((sh) => basename(sh));
  const mine = JSON.stringify({ hash: identityHash, shards: shardNames });
  const prev = db.prepare("SELECT value FROM meta WHERE key = 'identity'").get()?.value;
  const started = db.prepare("SELECT count(*) AS n FROM stages").get().n + db.prepare("SELECT count(*) AS n FROM parts_done").get().n;
  if (prev && prev !== mine) throw new Error(`${out} was built with another identity (${prev}); this run is ${mine}. Use another output or delete it.`);
  if (!prev && started) {
    // a database from before identities were recorded: its params must match the current ones
    const old = db.prepare("SELECT value FROM meta WHERE key = 'params'").get()?.value;
    const now = JSON.stringify({ text: params.text, sections: params.sections, passages: params.passages, fts: params.fts, packCap: L.packCap });
    if (limit || old !== now) throw new Error(`${out} has no recorded identity and its params differ (or --limit is set); refusing to reuse it`);
  }
  setMeta("identity", mine);
}

setMeta("format", "boar-oracle");
setMeta("formatVersion", "1");
setMeta("language", lang);
setMeta("tokenizer", L.tokenizer);
setMeta("conventionName", conventionName); // the name this file takes once Layer 2 adds the vectors
setMeta("params", { text: params.text, sections: params.sections, passages: params.passages, fts: params.fts, packCap: L.packCap });
setMeta("source", { dataset: "HuggingFaceFW/finewiki", shards: shards.map((s) => basename(s)) });

// ---- 1. parts ----
if (!done("parts")) {
  const s = Date.now();
  const todo = shards.filter((sh) => !existsSync(partPath(sh)) && !db.prepare("SELECT 1 FROM parts_done WHERE shard = ?").get(basename(sh)));
  log(`parts: ${shards.length - todo.length} already built, ${todo.length} to build, ${jobs} at a time`);
  const queue = [...todo];
  const worker = async () => {
    for (let sh = queue.shift(); sh; sh = queue.shift()) await runPart(sh);
  };
  await Promise.all(Array.from({ length: jobs }, worker));
  mark("parts", s);
  log(`parts done in ${((Date.now() - s) / 60000).toFixed(1)} min`);
}

// ---- 2. merge ----
if (!done("merge")) {
  const s = Date.now();
  for (const sh of shards) {
    const name = basename(sh);
    if (db.prepare("SELECT 1 FROM parts_done WHERE shard = ?").get(name)) continue;
    const p = partPath(sh);
    db.exec(`ATTACH '${p.replace(/'/g, "''")}' AS p`);
    db.exec("BEGIN");
    const offA = db.prepare("SELECT coalesce(max(id), 0) AS m FROM articles").get().m;
    const offS = db.prepare("SELECT coalesce(max(id), 0) AS m FROM sections").get().m;
    const a = db.prepare(`INSERT INTO articles SELECT id + ${offA}, page_id, title, len, cap_end, ? FROM p.articles
                          WHERE page_id NOT IN (SELECT page_id FROM main.articles) ORDER BY id`).run(name);
    const se = db.prepare(`INSERT INTO sections SELECT s.id + ${offS}, s.article_id + ${offA}, s.ord, s.title, s.path, s.start, s.end, s.body
                           FROM p.sections s JOIN p.articles pa ON pa.id = s.article_id
                           JOIN main.articles ma ON ma.id = pa.id + ${offA} AND ma.page_id = pa.page_id ORDER BY s.id`).run();
    db.prepare("INSERT INTO parts_done VALUES (?, ?, ?)").run(name, a.changes, se.changes);
    db.exec("COMMIT");
    db.exec("DETACH p");
    rmSync(p, { force: true }); // merged and recorded in parts_done: keeps peak disk at about one copy of the text
    log(`merged ${name}: ${a.changes} articles, ${se.changes} sections; db ${(statSync(out).size / 1e9).toFixed(1)} GB`);
  }
  db.exec("CREATE INDEX IF NOT EXISTS articles_title ON articles (title COLLATE NOCASE)");
  db.exec("CREATE INDEX IF NOT EXISTS sections_article ON sections (article_id)");
  mark("merge", s);
}

// ---- 3. redirects ----
if (!done("redirects")) {
  const s = Date.now();
  db.exec(`DROP TABLE IF EXISTS redirects;
           CREATE TABLE redirects (title TEXT NOT NULL COLLATE NOCASE, article_id INTEGER NOT NULL, PRIMARY KEY (title, article_id)) WITHOUT ROWID`);
  if (L.redirects || L.index) {
    for (const f of [L.redirects, L.index]) if (!f || !existsSync(expand(f))) throw new Error(`redirects configured but ${f} is missing; stage not marked done`);
    const scratch = join(work, "redirects.tmp.sqlite");
    rmSync(scratch, { force: true });
    const r = new DatabaseSync(scratch);
    r.exec(`PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF;
            CREATE TABLE rd (rd_from INTEGER PRIMARY KEY, target TEXT NOT NULL);
            CREATE TABLE idx (page_id INTEGER PRIMARY KEY, title TEXT NOT NULL);`);
    const insRd = r.prepare("INSERT OR IGNORE INTO rd VALUES (?, ?)");
    r.exec("BEGIN");
    let n = 0;
    const gz = createInterface({ input: createReadStream(expand(L.redirects)).pipe(createGunzip()), crlfDelay: Infinity });
    for await (const line of gz) for (const [from, target] of parseRedirectRows(line)) (insRd.run(from, target), n++);
    r.exec("COMMIT; BEGIN");
    log(`redirect rows: ${n}`);
    const insIdx = r.prepare("INSERT OR IGNORE INTO idx SELECT ?, ? WHERE EXISTS (SELECT 1 FROM rd WHERE rd_from = ?)");
    const child = spawn("bzcat", [expand(L.index)], { stdio: ["ignore", "pipe", "inherit"] });
    const exited = new Promise((ok, fail) => {
      child.on("error", fail);
      child.on("close", (code, signal) => (code === 0 ? ok() : fail(new Error(`bzcat ${L.index} exited ${code ?? signal}; redirects not marked done`))));
    });
    for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
      const p = parseIndexLine(line);
      if (p) insIdx.run(p[0], p[1], p[0]);
    }
    await exited;
    r.exec("COMMIT");
    r.close();
    db.exec(`ATTACH '${scratch.replace(/'/g, "''")}' AS scratch`);
    const res = db.prepare(`INSERT OR IGNORE INTO redirects SELECT i.title, a.id FROM scratch.rd r JOIN scratch.idx i ON i.page_id = r.rd_from
                            JOIN articles a ON a.title = r.target COLLATE NOCASE`).run();
    db.exec("DETACH scratch");
    rmSync(scratch, { force: true });
    log(`redirects into the oracle: ${res.changes}`);
  } else {
    log("redirects: none configured for this language; table left empty");
  }
  mark("redirects", s);
}

// ---- 4. fts ----
if (!done("fts")) {
  const s = Date.now();
  db.exec("DROP TABLE IF EXISTS fts");
  db.exec(`CREATE VIRTUAL TABLE fts USING fts5(title, path, body, content='sections', content_rowid='id',
           detail=${params.fts.detail}, tokenize='${L.tokenizer}')`);
  log(`fts: rebuilding over ${db.prepare("SELECT max(id) AS m FROM sections").get().m} sections (tokenizer '${L.tokenizer}')`);
  db.exec("INSERT INTO fts(fts) VALUES ('rebuild')");
  log(`fts: rebuilt in ${((Date.now() - s) / 60000).toFixed(1)} min; merging segments`);
  db.exec("INSERT INTO fts(fts) VALUES ('optimize')");
  mark("fts", s);
}

// ---- 5. done ----
const stats = {
  articles: db.prepare("SELECT count(*) AS n FROM articles").get().n,
  sections: db.prepare("SELECT count(*) AS n FROM sections").get().n,
  redirects: db.prepare("SELECT count(*) AS n FROM redirects").get().n,
  textChars: db.prepare("SELECT sum(len) AS n FROM articles").get().n,
};
setMeta("stats", stats);
setMeta("builtAt", new Date().toISOString());
const stages = db.prepare("SELECT name, seconds FROM stages").all();
db.close();
for (const sh of shards) rmSync(partPath(sh), { force: true });
log(`done: ${JSON.stringify(stats)}; stages ${stages.map((r) => `${r.name} ${(r.seconds / 60).toFixed(1)} min`).join(", ")}; this run ${((Date.now() - t0) / 60000).toFixed(1)} min; ${(statSync(out).size / 1e9).toFixed(2)} GB`);

// ---------------------------------------------------------------------------

function partPath(shard) {
  return join(work, `${basename(shard, ".parquet")}.part.sqlite`);
}

function runPart(shard) {
  const dest = partPath(shard);
  return new Promise((ok, fail) => {
    const args = [fileURLToPath(import.meta.url), "--lang", lang, "--params", values.params, "--part", shard, "--part-out", dest];
    if (limit) args.push("--limit", String(limit));
    const c = spawn(process.execPath, args, { stdio: ["ignore", "inherit", "inherit"] });
    c.on("exit", (code) => (code === 0 ? ok() : fail(new Error(`part ${basename(shard)} exited ${code}`))));
    c.on("error", fail);
  });
}

async function buildPart(shard, dest) {
  const tmp = `${dest}.tmp`;
  rmSync(tmp, { force: true });
  const p = new DatabaseSync(tmp);
  p.exec(`PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA page_size = 8192;
          CREATE TABLE articles (id INTEGER PRIMARY KEY, page_id INTEGER NOT NULL, title TEXT NOT NULL, len INTEGER NOT NULL, cap_end INTEGER NOT NULL);
          CREATE TABLE sections (id INTEGER PRIMARY KEY, article_id INTEGER NOT NULL, ord INTEGER NOT NULL, title TEXT NOT NULL,
                                 path TEXT NOT NULL, start INTEGER, end INTEGER, body TEXT NOT NULL);
          BEGIN;`);
  const insA = p.prepare("INSERT INTO articles VALUES (?, ?, ?, ?, ?)");
  const insS = p.prepare("INSERT INTO sections VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  const file = await asyncBufferFromFile(shard);
  const md = await parquetMetadataAsync(file);
  const T = params.text;
  const seen = new Set();
  let aid = 0;
  let sid = 0;
  let row = 0;
  let chars = 0;
  const s0 = Date.now();
  for (const rg of md.row_groups) {
    if (limit && row >= limit) break;
    const n = limit ? Math.min(Number(rg.num_rows), limit - row) : Number(rg.num_rows);
    const rows = await parquetReadObjects({ file, metadata: md, compressors, rowStart: row, rowEnd: row + n, columns: ["page_id", "title", "text", "infoboxes"] });
    row += n;
    for (const r of rows) {
      const pid = Number(r.page_id);
      if (seen.has(pid) || !r.text || r.text.length < T.minArticleChars) continue;
      seen.add(pid);
      const text = articleText(r.title, r.text, r.infoboxes, { infoboxChars: T.infoboxChars, cap: T.capChars });
      const secs = splitSections(text);
      if (!secs.length) continue;
      const id = ++aid;
      // the packs cap the body before the title and infobox go in front, so their text is a prefix of this one
      const capEnd = articleText(r.title, r.text, r.infoboxes, { infoboxChars: T.infoboxChars, cap: L.packCap }).length;
      insA.run(id, pid, r.title, text.length, capEnd);
      chars += text.length;
      secs.forEach((x, i) => insS.run(++sid, id, i, r.title, x.path, x.start, x.end, text.slice(x.start, x.end)));
      if (T.keepFullInfobox) {
        const all = fullInfobox(r.infoboxes);
        if (all && !text.includes(all)) insS.run(++sid, id, secs.length, r.title, "(infobox, all facts)", null, null, all);
      }
    }
    if (aid % 50000 < rows.length) {
      p.exec("COMMIT; BEGIN");
      log(`  ${basename(shard)}: ${row}/${md.num_rows} rows, ${aid} articles, ${sid} sections, ${(chars / 1e9).toFixed(2)} G chars`);
    }
  }
  p.exec("COMMIT");
  p.close();
  renameSync(tmp, dest);
  log(`  ${basename(shard)} part done: ${aid} articles, ${sid} sections, ${(chars / 1e9).toFixed(2)} G chars in ${((Date.now() - s0) / 60000).toFixed(1)} min`);
}
