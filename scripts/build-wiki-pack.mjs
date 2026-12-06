#!/usr/bin/env node
// Builds a large offline knowledge pack (format 2): full Wikipedia articles for
// the most-read pages and lead sections for the rest, from FineWiki parquet
// shards, plus Wikivoyage, redirects and embeddings of each article's lead.
// See docs/KNOWLEDGE_PACKS.md ("Large packs"). Needs Node >= 23.8 (zstd in node:zlib).
//
//   node scripts/build-wiki-pack.mjs --out pack.sqlite \
//     --shards /data/finewiki/000_00007.parquet [more shards...] \
//     --pageviews pageviews-en.tsv --full-top 1000000 \
//     --redirects enwiki-latest-redirect.sql.gz --index enwiki-latest-pages-articles-multistream-index.txt.bz2 \
//     --wikivoyage enwikivoyage-latest-pages-articles.xml.bz2
//
// Pack layout (one SQLite file, opened read-only by android-native/engine/src/main/java/team/sopa/boar/engine/rag/WikiPack.kt):
//   meta(key, value)                       format, sources, build parameters, embedding model
//   blocks(id, zdata)                      zstd-compressed runs of article text (UTF-8)
//   articles(id, source, page_id, title, views, block_id, off, len)   off/len: bytes in the block
//   chunks(id, article_id, start, end)     UTF-16 offsets into the article text
//   fts(title, section, body)              contentless FTS5, rowid = chunks.id
//   redirects(title, article_id)           alternative titles → article
//   df(term, doc)                          document counts of common index terms (query-time idf)
//   lead_vecs(article_id, scale, vec)      int8 embedding of the article's lead chunk
//   chunk_vecs(chunk_id, scale, vec)       optional (--chunk-vecs): int8 embedding of every chunk, same encoding
//                                          (boar-pack-builder addition; the app reads only lead_vecs)
//   article_meta(article_id, url, license) optional: per-article source URL and license (multi-source packs)
//
// The approach (tiering by pageviews, contentless index over compressed blocks,
// redirect table) follows AndroidLM's scripts/build_corpus.py and
// build_redirects.py (https://github.com/Phineas1500/AndroidLM, Apache-2.0).
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, statfsSync, writeFileSync } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { constants as zc, createGunzip, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { parseArgs } from "node:util";
import { asyncBufferFromFile, parquetMetadataAsync, parquetReadObjects } from "hyparquet";
import { compressors } from "hyparquet-compressors";
import { vectorsStay, capText, chunkArticle, remainderText, cleanWikivoyage, infoboxText, isTable, leadChunkIndex, leadOf, parseDumpPage, parseIndexLine, parseRedirectRows, normalizeUrl } from "./lib/wiki-pack-lib.mjs";
import { quantizeInt8 } from "./lib/knowledge-pack-lib.mjs";
import { EMBEDDING_MODEL, changedByEscapes, embedChunks, ensureEmbeddingModel, sha256File, useEmbeddingModel } from "./lib/embedding.mjs";
import { embedAll, referenceText, startEmbedServer } from "./lib/embed-server.mjs";
import { depthOf, packName } from "./lib/oracle-lib.mjs";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

const USAGE = `usage: node scripts/build-wiki-pack.mjs --out FILE --shards A.parquet [B.parquet ...] [options]

  --out FILE              pack to write (replaced if it exists)
  --shards FILES...       FineWiki parquet shards (data/enwiki/*.parquet), processed in order;
                          a .jsonl file with {page_id, title, text} per line also works (test fixtures)
  --pageviews TSV         page_id<TAB>views; ranks articles for --full-top and the popularity signal
  --pageview-days N       days the pageviews TSV covers (views are scaled to a month), default 30
  --full-top N            articles kept in full, by views (others keep their lead), default 1000000
  --lead-chars N          lead size cap for the other articles, default 2500
  --chunk-chars N         target chunk size, default 1000
  --redirects SQL.GZ      enwiki-*-redirect.sql.gz        (with --index)
  --index TXT.BZ2         enwiki-*-pages-articles-multistream-index.txt.bz2
  --wikivoyage XML.BZ2    enwikivoyage-*-pages-articles.xml.bz2
  --no-embed              skip lead embeddings
  --embed-only            only add lead embeddings and metadata to an existing --out pack
                          (resumes a build that stopped after its text and index were written)
  --embed-threads N       parallel embedding contexts, default 8
  --embed-top N           embed only the N most-viewed Wikipedia articles' leads (plus every Wikivoyage guide);
                          default 0 = all
  --limit N               stop after N Wikipedia articles (a quick test build)
  --delete-shards         delete each shard once it's in the pack (keeps peak disk use down);
                          shards given as URLs are always downloaded to --work-dir and deleted
  --work-dir DIR          where URL shards are downloaded, default next to --out
  --min-free-gb N         pause (and log PAUSED) while free disk is under N GB, default 0
  --wait-for-shards       don't download URL shards: wait for them to appear in --work-dir (scripts/fetch-shards.sh)
  --manifest FILE         topic packs: JSON list of {source, title, url, license} (meta gets per-source counts)
  --name TEXT             the pack's display name, stored in meta
  --no-optimize           skip the final FTS 'optimize' merge (it needs free space about the index's size)
  --block-kb N            uncompressed text per compressed block, default 64
  --zlevel N              zstd level, default 12
  --lang CODE             the Wikipedia's language, default en. pt: source code ptwiki, the redirects join on it, and a
                          keyword index without the English stemmer (meta.language, meta.tokenizer)
  --select FILE           keep only these articles: one page_id per line; optional tab-separated columns: title, lists,
                          skip, cap. skip > 0 keeps only the text past capText(skip) (a topic pack's remainder of an
                          article the core holds); cap overrides --cap-chars for that article. JSONL rows that name
                          their own source are kept whatever the list says
  --notice FILE           attribution and licence notice (plain text), stored as meta.notice
  --reuse-vectors PACK    take a lead vector from this earlier pack (same embedding model) when the article (source and
                          page id) has the same lead text there, and embed only the rest
  --license TEXT          meta.license (default: Wikipedia's, plus the manifest's licences)
  --cap-chars N           cut each article at N characters at a paragraph boundary, lead always kept (0 = whole)
  --embedding-model GGUF  embed leads with this search model instead of the app's bge-small (its SHA-256 goes in meta)
  --llama-embedding BIN   with --embedding-model: llama.cpp's llama-embedding built from the app's llama.cpp submodule

boar-pack-builder additions (whole-corpus packs, e.g. wiki-all-pt-full-r2):
  --all-full              keep every article whole (no pageview tier); --pageviews then only feeds the popularity prior
  --embed-server BIN      embed on the GPU through this CUDA llama-server (started on --embed-port, stopped at the end),
                          int8 written straight into the pack per batch (no float cache), resumable; with --embedding-model.
                          Check it against the CPU reference first: scripts/embed-parity.mjs
  --embed-port N          default 18291
  --embed-parallel N      server slots, default 2
  --embed-batch N         texts per request, default 32
  --embed-ubatch N        the server's -b/-ub (tokens per GPU batch; a text must fit in one), default 4096; 1024 needs
                          about a quarter of the GPU memory
  --embed-concurrency N   requests in flight, default 4
  --chunk-vecs            with --embed-server: embed every chunk into chunk_vecs; lead_vecs gets the lead chunk's vector
                          (the same text the lead path embeds)
  --add-chunk-vecs        with --embed-server: add chunk_vecs to the existing --out pack and nothing else (no --shards):
                          lead_vecs and every meta key stay as they are, apart from meta.vectors (how chunk_vecs were
                          made, and the cosine of each GPU lead vector against the pack's stored lead_vecs). The pack's
                          meta.embeddingModelSha256 must be --embedding-model's. Resumable
  --refresh-escaped-leads with --embedding-model and --llama-embedding: in the existing --out pack (no --shards), embed
                          again, on the CPU path with --no-escape, the lead_vecs of the articles whose lead text has a
                          backslash escape llama-embedding used to process (\\theta was embedded as a tab and "heta").
                          Only those lead_vecs rows change, and of meta only meta.vectors.escapedLeadsRefreshed is added
  --corpus NAME --scope NAME   name the pack by docs/NAMING.md: --out is then a directory and the file is
                          <corpus>-<scope>-<lang>-<depth>-<embed>.sqlite (meta.conventionName)`;

const log = (msg) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);
// Source codes stored in articles.source (the app maps them back in android-native/engine/src/main/java/team/sopa/boar/engine/rag/WikiPack.kt).
const SOURCE = { enwiki: 0, enwikivoyage: 1, enwikibooks: 2, appropedia: 3, usgov: 4, eips: 5, ethspecs: 6, ethereumorg: 7, bips: 8, ptwiki: 9, wikisource: 10, lawtext: 11, reference: 12 };
// Per --lang: the Wikipedia's source code and the keyword index's tokenizer (the app reads meta.tokenizer). Porter is an
// English stemmer, so other languages are indexed without it.
const LANGS = {
  en: { source: SOURCE.enwiki, wiki: "enwiki", tokenizer: "porter unicode61 remove_diacritics 2" },
  pt: { source: SOURCE.ptwiki, wiki: "ptwiki", tokenizer: "unicode61 remove_diacritics 2" },
};
const DF_MIN = 2000; // terms in fewer chunks are counted from their (short) posting lists at query time

function options() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: "string" },
      shards: { type: "string", multiple: true },
      pageviews: { type: "string" },
      "pageview-days": { type: "string", default: "30" },
      "full-top": { type: "string", default: "1000000" },
      "lead-chars": { type: "string", default: "2500" },
      "chunk-chars": { type: "string", default: "1000" },
      redirects: { type: "string" },
      index: { type: "string" },
      wikivoyage: { type: "string" },
      "no-embed": { type: "boolean", default: false },
      "embed-only": { type: "boolean", default: false },
      "embed-threads": { type: "string", default: "8" },
      "embed-top": { type: "string", default: "0" },
      limit: { type: "string", default: "0" },
      "delete-shards": { type: "boolean", default: false },
      "work-dir": { type: "string" },
      "min-free-gb": { type: "string", default: "0" },
      "no-optimize": { type: "boolean", default: false },
      "wait-for-shards": { type: "boolean", default: false },
      manifest: { type: "string" },
      name: { type: "string" },
      "block-kb": { type: "string", default: "64" },
      zlevel: { type: "string", default: "12" },
      lang: { type: "string", default: "en" },
      select: { type: "string" },
      "cap-chars": { type: "string", default: "0" },
      notice: { type: "string" },
      "reuse-vectors": { type: "string" },
      license: { type: "string" },
      "embedding-model": { type: "string" },
      "llama-embedding": { type: "string" },
      "all-full": { type: "boolean", default: false },
      "embed-server": { type: "string" },
      "embed-port": { type: "string", default: "18291" },
      "embed-parallel": { type: "string", default: "2" },
      "embed-batch": { type: "string", default: "32" },
      "embed-ubatch": { type: "string", default: "4096" },
      "embed-concurrency": { type: "string", default: "4" },
      "chunk-vecs": { type: "boolean", default: false },
      "add-chunk-vecs": { type: "boolean", default: false },
      "refresh-escaped-leads": { type: "boolean", default: false },
      corpus: { type: "string" },
      scope: { type: "string" },
      help: { type: "boolean", default: false },
    },
  });
  // "--shards A B C": parseArgs keeps A under --shards and B, C as positionals.
  values.shards = [...(values.shards ?? []), ...positionals];
  if (values.help || !values.out || (!values.shards.length && !values["add-chunk-vecs"] && !values["refresh-escaped-leads"])) {
    console.log(USAGE);
    process.exit(values.help ? 0 : 1);
  }
  if ((values.redirects && !values.index) || (!values.redirects && values.index)) {
    throw new Error("--redirects and --index go together");
  }
  const n = (k) => Number(values[k]);
  if (!LANGS[values.lang]) throw new Error(`--lang: one of ${Object.keys(LANGS).join(", ")}`);
  if (values["llama-embedding"] && !values["embedding-model"]) throw new Error("--llama-embedding goes with --embedding-model");
  if (values["embed-server"] && !values["embedding-model"]) throw new Error("--embed-server goes with --embedding-model");
  if (values["chunk-vecs"] && !values["embed-server"]) throw new Error("--chunk-vecs goes with --embed-server");
  if (values["add-chunk-vecs"] && !values["embed-server"]) throw new Error("--add-chunk-vecs goes with --embed-server");
  if (values["refresh-escaped-leads"] && !values["llama-embedding"]) throw new Error("--refresh-escaped-leads goes with --embedding-model and --llama-embedding");
  if (Boolean(values.corpus) !== Boolean(values.scope)) throw new Error("--corpus and --scope go together");
  let out = values.out;
  let conventionName = null;
  if (values.corpus) {
    // docs/NAMING.md: <corpus>-<scope>-<lang>-<depth>-<embed>.sqlite; embed is r2 for granite r2, else bge
    const naming = JSON.parse(readFileSync(join(HERE, "..", "params", "naming.json"), "utf8"));
    const embed = /granite-embedding-97m-multilingual-r2/.test(values["embedding-model"] ?? "") ? "r2" : "bge";
    conventionName = packName({ corpus: values.corpus, scope: values.scope, lang: values.lang, depth: depthOf(n("cap-chars")), embed }, naming);
    out = join(values.out, conventionName);
  }
  return {
    allFull: values["all-full"],
    embedServer: values["embed-server"],
    embedPort: n("embed-port"),
    embedParallel: n("embed-parallel"),
    embedBatch: n("embed-batch"),
    embedUbatch: n("embed-ubatch"),
    embedConcurrency: n("embed-concurrency"),
    chunkVecs: values["chunk-vecs"] || values["add-chunk-vecs"],
    addChunkVecs: values["add-chunk-vecs"],
    refreshEscapedLeads: values["refresh-escaped-leads"],
    conventionName,
    lang: values.lang,
    wiki: LANGS[values.lang],
    select: values.select,
    capChars: n("cap-chars"),
    notice: values.notice,
    reuseVectors: values["reuse-vectors"],
    license: values.license,
    embeddingModel: values["embedding-model"],
    llamaEmbedding: values["llama-embedding"],
    out,
    shards: values.shards,
    pageviews: values.pageviews,
    pageviewDays: n("pageview-days"),
    fullTop: n("full-top"),
    leadChars: n("lead-chars"),
    chunkChars: n("chunk-chars"),
    maxChunkChars: Math.round(n("chunk-chars") * 1.5),
    redirects: values.redirects,
    index: values.index,
    wikivoyage: values.wikivoyage,
    embed: !values["no-embed"],
    embedOnly: values["embed-only"],
    embedThreads: n("embed-threads"),
    embedTop: n("embed-top"),
    limit: n("limit"),
    deleteShards: values["delete-shards"],
    workDir: values["work-dir"] ?? dirname(out),
    minFreeGb: Number(values["min-free-gb"]),
    optimize: !values["no-optimize"],
    waitForShards: values["wait-for-shards"],
    manifest: values.manifest,
    name: values.name,
    blockBytes: n("block-kb") * 1024,
    zlevel: n("zlevel"),
  };
}

/** Lines of a .bz2 file, decompressed by the system's bzcat (no bzip2 in node:zlib). */
function bz2Lines(path) {
  const child = spawn("bzcat", [path], { stdio: ["ignore", "pipe", "inherit"] });
  return createInterface({ input: child.stdout, crlfDelay: Infinity });
}

function loadPageviews(path, days) {
  const views = new Map();
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    views.set(Number(line.slice(0, tab)), Math.round((Number(line.slice(tab + 1)) * 30) / days));
  }
  return views;
}

class PackWriter {
  constructor(opts) {
    this.opts = opts;
    rmSync(opts.out, { force: true });
    this.db = new DatabaseSync(opts.out);
    this.db.exec(`
      PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA page_size = 8192; PRAGMA cache_size = -1000000;
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE blocks (id INTEGER PRIMARY KEY, zdata BLOB NOT NULL);
      CREATE TABLE articles (id INTEGER PRIMARY KEY, source INTEGER NOT NULL, page_id INTEGER NOT NULL, title TEXT NOT NULL,
                             views INTEGER NOT NULL, block_id INTEGER NOT NULL, off INTEGER NOT NULL, len INTEGER NOT NULL);
      CREATE TABLE chunks (id INTEGER PRIMARY KEY, article_id INTEGER NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL);
      CREATE VIRTUAL TABLE fts USING fts5(title, section, body, content='', detail=full,
                                          tokenize='${opts.wiki.tokenizer}');
    `);
    this.insArticle = this.db.prepare("INSERT INTO articles VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    this.insChunk = this.db.prepare("INSERT INTO chunks VALUES (?, ?, ?, ?)");
    this.insFts = this.db.prepare("INSERT INTO fts (rowid, title, section, body) VALUES (?, ?, ?, ?)");
    this.insBlock = this.db.prepare("INSERT INTO blocks VALUES (?, ?)");
    this.blockId = 1;
    this.block = [];
    this.blockLen = 0;
    this.articleId = 0;
    this.chunkId = 0;
    this.stats = { articles: 0, wiki: 0, full: 0, chunks: 0, indexed: 0, textBytes: 0, voyage: 0 };
    this.aliases = [];
    this.pending = 0;
    this.db.exec("BEGIN");
  }

  /** Per-article URL and license, for packs mixing sources (table created on first use). */
  addMeta(id, url, license) {
    if (!this.insMeta) {
      this.db.exec("CREATE TABLE article_meta (article_id INTEGER PRIMARY KEY, url TEXT, license TEXT)");
      this.insMeta = this.db.prepare("INSERT INTO article_meta VALUES (?, ?, ?)");
    }
    this.insMeta.run(id, url ? normalizeUrl(url) : url, license);
  }

  flushBlock() {
    if (!this.blockLen) return;
    const zdata = zstdCompressSync(Buffer.concat(this.block), { params: { [zc.ZSTD_c_compressionLevel]: this.opts.zlevel } });
    this.insBlock.run(this.blockId++, zdata);
    this.block = [];
    this.blockLen = 0;
  }

  /** Adds one article; returns its id, or null if it has no text worth indexing. */
  add(source, pageId, title, views, text) {
    const spans = chunkArticle(text, this.opts.chunkChars, this.opts.maxChunkChars);
    if (!spans.length) return null;
    const id = ++this.articleId;
    const data = Buffer.from(text, "utf8");
    this.insArticle.run(id, source, pageId, title, views, this.blockId, this.blockLen, data.length);
    this.block.push(data);
    this.blockLen += data.length;
    if (this.blockLen >= this.opts.blockBytes) this.flushBlock();

    const sections = sectionsAt(text, spans);
    spans.forEach(([s, e], i) => {
      const cid = ++this.chunkId;
      this.insChunk.run(cid, id, s, e);
      const piece = text.slice(s, e);
      if (!isTable(piece)) {
        this.insFts.run(cid, title, sections[i], piece);
        this.stats.indexed++;
      }
    });
    this.stats.articles++;
    this.stats.chunks += spans.length;
    this.stats.textBytes += data.length;
    if (++this.pending >= 20000) {
      this.db.exec("COMMIT; BEGIN");
      this.pending = 0;
    }
    return id;
  }

  finishText() {
    this.flushBlock();
    this.db.exec("COMMIT");
  }
}

/** Heading path ("History > Early years") in force at each span's start; headings are "#"-lines. */
function sectionsAt(text, spans) {
  const heads = [...text.matchAll(/^(#{1,6})\s+(.*)$/gm)].map((m) => ({ at: m.index, level: m[1].length, name: m[2].trim() }));
  const out = [];
  let h = 0;
  const path = [];
  for (const [s] of spans) {
    while (h < heads.length && heads[h].at < s) {
      const { level, name } = heads[h++];
      path.length = Math.max(0, level - 1);
      path[level - 1] = name;
    }
    // path[0] is the article's own "# Title" heading
    out.push(path.slice(1).filter(Boolean).join(" > "));
  }
  return out;
}

/** --select's page ids (the first tab-separated field of each line) → { skip, cap } (columns 4 and 5), or null. */
function loadSelection(path) {
  if (!path) return null;
  const ids = new Map();
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const f = line.split("\t");
    const id = Number(f[0]);
    if (Number.isInteger(id) && id > 0) ids.set(id, { skip: Number(f[3] ?? 0) || 0, cap: f[4] === undefined || f[4] === "" ? null : Number(f[4]) });
  }
  return ids;
}

async function addWikipedia(w, opts, views, fullIds) {
  const seen = new Set();
  const selected = loadSelection(opts.select);
  if (selected) log(`--select: ${selected.size} page ids`);
  const addRow = (r) => {
    const pid = Number(r.page_id);
    const own = Boolean(r.source); // a JSONL document from another source: not subject to --select
    if (selected && !own && !selected.has(pid)) return;
    const seenKey = own ? `${r.source}:${pid}` : pid;
    if (seen.has(seenKey) || !r.text || r.text.length < 200) return;
    if (opts.limit && w.stats.articles >= opts.limit) return;
    const sel = (!own && selected?.get(pid)) || { skip: 0, cap: null };
    const cap = sel.cap ?? opts.capChars;
    // Documents from other sources and articles picked by --select are kept whole (up to their cap), not cut to the lead.
    const full = !fullIds || own || Boolean(selected) || fullIds.has(pid);
    let body;
    if (sel.skip > 0) {
      // The rest of an article another pack (the core) holds up to `skip`: no infobox, it's there already.
      body = remainderText(r.text, sel.skip, cap);
      if (body.length < 200) return;
    } else {
      body = capText(full ? r.text : leadOf(r.text, opts.leadChars), cap);
    }
    seen.add(seenKey);
    const box = sel.skip > 0 ? "" : infoboxText(r.infoboxes);
    // "# Title" heading first, then infobox facts, then the body without its own title heading
    const withoutTitle = body.replace(/^# [^\n]*\n+/, "");
    const text = `# ${r.title}\n\n${box ? `${box}\n\n` : ""}${withoutTitle}`;
    // JSONL rows may name another source and carry their own URL and license (manifest-listed packs).
    const source = r.source ? SOURCE[r.source] : opts.wiki.source;
    if (source === undefined) throw new Error(`unknown source "${r.source}" for "${r.title}"`);
    const id = w.add(source, pid, r.title, views?.get(pid) ?? r.views ?? 0, text);
    if (id !== null && (r.url || r.license)) w.addMeta(id, r.url ?? null, r.license ?? null);
    // Alternative names ("ERC-20", "EIP-4844") land in the redirects table like Wikipedia redirects.
    if (id !== null) for (const a of r.aliases ?? []) w.aliases.push([a, id]);
    if (id !== null && full) w.stats.full++;
    if (id !== null && !own) w.stats.wiki++;
  };
  // A shard given as a URL is downloaded into --work-dir just before it's needed (the next
  // one downloads while the current one is processed) and deleted afterwards.
  const fetches = new Map();
  const local = (i) => {
    const spec = opts.shards[i];
    if (!/^https?:/.test(spec)) return Promise.resolve(spec);
    if (!fetches.has(i)) fetches.set(i, downloadShard(spec, opts));
    return fetches.get(i);
  };
  for (let i = 0; i < opts.shards.length; i++) {
    const shard = await local(i);
    if (i + 1 < opts.shards.length) local(i + 1).catch(() => {}); // prefetch; errors surface when awaited
    if (shard.endsWith(".jsonl")) {
      const rows = readFileSync(shard, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
      for (const r of rows) addRow(r);
      if (/^https?:/.test(opts.shards[i])) rmSync(shard);
      continue;
    }
    const file = await asyncBufferFromFile(shard);
    const md = await parquetMetadataAsync(file);
    let row = 0;
    log(`${shard}: ${md.num_rows} rows`);
    for (const rg of md.row_groups) {
      const n = Number(rg.num_rows);
      if (selected) {
        const ids = await parquetReadObjects({ file, metadata: md, compressors, rowStart: row, rowEnd: row + n, columns: ["page_id"] });
        if (!ids.some((r) => selected.has(Number(r.page_id)))) {
          row += n;
          continue;
        }
      }
      const rows = await parquetReadObjects({
        file,
        metadata: md,
        compressors,
        rowStart: row,
        rowEnd: row + n,
        columns: ["page_id", "title", "text", "infoboxes"],
      });
      row += n;
      for (const r of rows) {
        addRow(r);
        if (opts.limit && w.stats.articles >= opts.limit) return;
      }
      if (w.stats.articles % 100000 < rows.length) {
        log(`${w.stats.articles} articles (${w.stats.full} full), ${w.stats.chunks} chunks, ${(w.stats.textBytes / 1e9).toFixed(2)} GB text`);
      }
    }
    if (opts.deleteShards || /^https?:/.test(opts.shards[i])) rmSync(shard);
    shardsDone++;
    log(`shard ${i + 1}/${opts.shards.length} done; pack ${(statSync(opts.out).size / 1e9).toFixed(2)} GB, ${freeGb(opts.out).toFixed(1)} GB free`);
  }
}

let shardsDone = 0;

function freeGb(path) {
  const s = statfsSync(dirname(resolvePath(path)));
  return (s.bavail * s.bsize) / 1e9;
}

/** Waits while free disk is under --min-free-gb, logging PAUSED (whoever runs the build is told to act). */
async function waitForDisk(opts) {
  let warned = false;
  while (freeGb(opts.out) < opts.minFreeGb) {
    if (!warned) log(`PAUSED: ${freeGb(opts.out).toFixed(1)} GB free, under --min-free-gb ${opts.minFreeGb}; waiting`);
    warned = true;
    await new Promise((r) => setTimeout(r, 60000));
  }
  if (warned) log("RESUMED: enough free disk again");
}

async function downloadShard(url, opts) {
  await waitForDisk(opts);
  const dest = join(opts.workDir, url.split("/").pop());
  if (existsSync(dest)) return dest; // left by an earlier run, or by --wait-for-shards' downloader
  if (opts.waitForShards) {
    // Another process (scripts/fetch-shards.sh) downloads into --work-dir at normal priority, so a
    // background-priority build isn't also throttled on the network.
    log(`waiting for ${dest}`);
    while (!existsSync(dest)) await new Promise((r) => setTimeout(r, 30000));
    return dest;
  }
  mkdirSync(opts.workDir, { recursive: true });
  log(`downloading ${url}`);
  // curl resumes a partial file (-C -) and retries dropped connections; a 2.5 GB fetch() can't resume.
  await new Promise((ok, fail) => {
    const c = spawn("curl", ["-fsSL", "-C", "-", "--retry", "20", "--retry-all-errors", "--retry-delay", "10", "-o", `${dest}.part`, url], { stdio: ["ignore", "ignore", "inherit"] });
    c.on("exit", (code) => (code === 0 ? ok() : fail(new Error(`${url}: curl exit ${code}`))));
    c.on("error", fail);
  });
  renameSync(`${dest}.part`, dest);
  return dest;
}

async function addWikivoyage(w, path) {
  const redirects = [];
  let buf = "";
  const child = spawn("bzcat", [path], { stdio: ["ignore", "pipe", "inherit"] });
  child.stdout.setEncoding("utf8");
  for await (const piece of child.stdout) {
    buf += piece;
    let end;
    while ((end = buf.indexOf("</page>")) >= 0) {
      const start = buf.indexOf("<page>");
      const page = parseDumpPage(buf.slice(start, end));
      buf = buf.slice(end + 7);
      if (page.ns !== "0") continue;
      if (page.redirect) {
        redirects.push([page.title, page.redirect]);
        continue;
      }
      const body = cleanWikivoyage(page.text);
      if (body.length < 200) continue;
      if (w.add(SOURCE.enwikivoyage, page.id, page.title, 0, `# ${page.title}\n\n${body}`) !== null) w.stats.voyage++;
    }
  }
  log(`wikivoyage: ${w.stats.voyage} guides, ${redirects.length} redirects`);
  return redirects;
}

/** Wikipedia redirects whose target is in the pack; joined in a scratch database to keep memory small. */
async function addRedirects(db, opts, voyageRedirects, aliases = []) {
  db.exec(`CREATE TABLE redirects (title TEXT NOT NULL COLLATE NOCASE, article_id INTEGER NOT NULL, PRIMARY KEY (title, article_id)) WITHOUT ROWID`);
  const ins = db.prepare("INSERT OR IGNORE INTO redirects VALUES (?, ?)");
  db.exec("BEGIN");
  if (opts.redirects) {
    const scratchPath = `${opts.out}.redirects.tmp`;
    rmSync(scratchPath, { force: true });
    const s = new DatabaseSync(scratchPath);
    s.exec(`PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF;
            CREATE TABLE rd (rd_from INTEGER PRIMARY KEY, target TEXT NOT NULL);
            CREATE TABLE idx (page_id INTEGER PRIMARY KEY, title TEXT NOT NULL);`);
    const insRd = s.prepare("INSERT OR IGNORE INTO rd VALUES (?, ?)");
    s.exec("BEGIN");
    const gz = createInterface({ input: createReadStream(opts.redirects).pipe(createGunzip()), crlfDelay: Infinity });
    let n = 0;
    for await (const line of gz) for (const [from, target] of parseRedirectRows(line)) (insRd.run(from, target), n++);
    s.exec("COMMIT; BEGIN");
    log(`redirect rows: ${n}`);
    const insIdx = s.prepare("INSERT OR IGNORE INTO idx SELECT ?, ? WHERE EXISTS (SELECT 1 FROM rd WHERE rd_from = ?)");
    for await (const line of bz2Lines(opts.index)) {
      const p = parseIndexLine(line);
      if (p) insIdx.run(p[0], p[1], p[0]);
    }
    s.exec("COMMIT");
    s.close();
    db.exec(`ATTACH '${scratchPath.replace(/'/g, "''")}' AS scratch`);
    db.exec(`CREATE INDEX articles_title ON articles (title COLLATE NOCASE)`);
    const r = db.prepare(`
      INSERT OR IGNORE INTO redirects
      SELECT i.title, a.id FROM scratch.rd r JOIN scratch.idx i ON i.page_id = r.rd_from
      JOIN articles a ON a.title = r.target COLLATE NOCASE AND a.source = ${opts.wiki.source}`).run();
    log(`wikipedia redirects into the pack: ${r.changes}`);
    db.exec("COMMIT; DETACH scratch; BEGIN");
    rmSync(scratchPath, { force: true });
  } else {
    db.exec(`CREATE INDEX articles_title ON articles (title COLLATE NOCASE)`);
  }
  const target = db.prepare(`SELECT id FROM articles WHERE title = ? COLLATE NOCASE AND source = ${SOURCE.enwikivoyage}`);
  for (const [from, to] of voyageRedirects) {
    const row = target.get(to);
    if (row) ins.run(from, row.id);
  }
  for (const [title, id] of aliases) ins.run(title, id);
  db.exec("COMMIT");
}

/** Lead chunks in article order, read back from the pack in batches (a full build has millions). */
function* leadBatches(db, size, top, wikiSource = SOURCE.enwiki) {
  const block = db.prepare("SELECT zdata FROM blocks WHERE id = ?");
  // With --embed-top N: Wikipedia's N most-viewed articles (ties at the cut included) and every Wikivoyage guide.
  const cut = top
    ? db.prepare(`SELECT views FROM articles WHERE source = ${wikiSource} ORDER BY views DESC LIMIT 1 OFFSET ?`).get(top - 1)?.views ?? 0
    : 0;
  const rows = db.prepare(
    `SELECT a.id, a.title, a.block_id, a.off, a.len, c.start, c.end FROM articles a
     JOIN chunks c ON c.article_id = a.id
     WHERE a.source = ${SOURCE.enwikivoyage} OR a.views >= ${Math.max(cut, top ? 1 : 0)}
     ORDER BY a.id, c.id`
  );
  let cachedId = 0;
  let cached = null;
  let batch = [];
  let lastArticle = 0;
  let firstOfArticle = [];
  const emit = () => {
    if (!firstOfArticle.length) return;
    const [first, second] = firstOfArticle;
    const a = first;
    if (cachedId !== a.block_id) {
      cached = zstdDecompressSync(block.get(a.block_id).zdata);
      cachedId = a.block_id;
    }
    const text = cached.subarray(a.off, a.off + a.len).toString("utf8");
    const spans = [[first.start, first.end], ...(second ? [[second.start, second.end]] : [])];
    const [s, e] = spans[leadChunkIndex(text, spans)];
    batch.push({ articleId: a.id, title: a.title, body: text.slice(s, e) });
  };
  for (const r of rows.iterate()) {
    if (r.id !== lastArticle) {
      emit();
      if (batch.length >= size) {
        yield batch;
        batch = [];
      }
      lastArticle = r.id;
      firstOfArticle = [r];
    } else if (firstOfArticle.length < 2) {
      firstOfArticle.push(r);
    }
  }
  emit();
  if (batch.length) yield batch;
}

/** --reuse-vectors: an earlier pack's lead vectors by "source:page_id", with a hash of the lead text they embed. */
function earlierLeadVectors(path, wikiSource) {
  const db = new DatabaseSync(path, { readOnly: true });
  const meta = Object.fromEntries(db.prepare("SELECT key, value FROM meta").all().map((r) => [r.key, r.value]));
  if (meta.embeddingModelSha256 !== EMBEDDING_MODEL.sha256) {
    log(`--reuse-vectors: ${path} was embedded with another model (${meta.embeddingModelSha256?.slice(0, 12)}); nothing reused`);
    db.close();
    return new Map();
  }
  const page = db.prepare("SELECT source, page_id FROM articles WHERE id = ?");
  const vec = db.prepare("SELECT scale, vec FROM lead_vecs WHERE article_id = ?");
  const out = new Map();
  for (const batch of leadBatches(db, 50000, 0, wikiSource)) {
    for (const l of batch) {
      const v = vec.get(l.articleId);
      if (!v) continue;
      const p = page.get(l.articleId);
      out.set(`${p.source}:${p.page_id}`, { hash: leadHash(l), scale: v.scale, vec: v.vec });
    }
  }
  db.close();
  log(`--reuse-vectors: ${out.size} lead vectors in ${path}`);
  return out;
}

const leadHash = (l) => createHash("sha1").update(`${l.title}\n${l.body}`).digest("hex");

async function addLeadEmbeddings(db, opts) {
  if (opts.embeddingModel) await useEmbeddingModel({ model: opts.embeddingModel, llamaBin: opts.llamaEmbedding });
  await ensureEmbeddingModel();
  const dims = EMBEDDING_MODEL.dims ?? 384;
  const earlier = opts.reuseVectors ? earlierLeadVectors(opts.reuseVectors, opts.wiki.source) : new Map();
  const pageOf = db.prepare("SELECT source, page_id FROM articles WHERE id = ?");
  let reused = 0;
  db.exec("CREATE TABLE lead_vecs (article_id INTEGER PRIMARY KEY, scale REAL NOT NULL, vec BLOB NOT NULL)");
  const ins = db.prepare("INSERT INTO lead_vecs VALUES (?, ?, ?)");
  const caches = [];
  let n = 0;
  // Each batch has its own cache file, so an interrupted build re-embeds at most one batch.
  for (const all of leadBatches(db, 50000, opts.embedTop, opts.wiki.source)) {
    const leads = [];
    db.exec("BEGIN");
    for (const l of all) {
      const p = pageOf.get(l.articleId);
      const e = earlier.get(`${p.source}:${p.page_id}`);
      if (e && e.hash === leadHash(l)) (ins.run(l.articleId, e.scale, e.vec), reused++);
      else leads.push(l);
    }
    db.exec("COMMIT");
    if (leads.length) {
      // The model's SHA is in the name: vectors cached by another model are never reused. "ne": embedded with
      // --no-escape, so a cache from before it (escapes processed) is never reused either.
      const cache = `${opts.out}.leads-ne-${EMBEDDING_MODEL.sha256.slice(0, 12)}-${n}-${leads.length}.f32`;
      caches.push(cache);
      const { data, scales } = quantizeInt8(await embedChunks(leads, cache, opts.embedThreads), dims);
      db.exec("BEGIN");
      leads.forEach((l, i) => ins.run(l.articleId, scales[i], Buffer.from(data.buffer, data.byteOffset + i * dims, dims)));
      db.exec("COMMIT");
    }
    n += all.length;
    log(`lead embeddings: ${n} (${reused} reused from --reuse-vectors)`);
  }
  return caches;
}

/**
 * GPU vectors (--embed-server), int8 written into the pack per group, resumable. Lead mode: one vector per article's
 * lead chunk into lead_vecs (the shipped packs' table). --chunk-vecs: every chunk into chunk_vecs, and the lead chunk's
 * vector also into lead_vecs (it is the same text the lead path embeds: title + chunk, 1,200 chars). Groups are written
 * in id order in one transaction each, so a re-run starts after the last id written.
 */
async function addVectorsGpu(db, opts) {
  await useEmbeddingModel({ model: opts.embeddingModel });
  const dims = EMBEDDING_MODEL.dims ?? 384;
  // --add-chunk-vecs: lead_vecs stay the pack's own; each GPU lead vector is only compared with the stored one.
  const keepLeads = Boolean(opts.addChunkVecs);
  db.exec(`${keepLeads ? "" : "CREATE TABLE IF NOT EXISTS lead_vecs (article_id INTEGER PRIMARY KEY, scale REAL NOT NULL, vec BLOB NOT NULL);"}
           ${opts.chunkVecs ? "CREATE TABLE IF NOT EXISTS chunk_vecs (chunk_id INTEGER PRIMARY KEY, scale REAL NOT NULL, vec BLOB NOT NULL);" : ""}`);
  const hasLeadTable = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'lead_vecs'").get());
  const insLead = keepLeads ? null : db.prepare("INSERT OR REPLACE INTO lead_vecs VALUES (?, ?, ?)");
  const storedLead = keepLeads && hasLeadTable ? db.prepare("SELECT vec FROM lead_vecs WHERE article_id = ?") : null;
  const leadCos = [];
  const insChunk = opts.chunkVecs ? db.prepare("INSERT OR REPLACE INTO chunk_vecs VALUES (?, ?, ?)") : null;
  const total = opts.chunkVecs
    ? db.prepare("SELECT COUNT(*) AS n FROM chunks").get().n
    : db.prepare("SELECT COUNT(*) AS n FROM articles").get().n;
  const after = opts.chunkVecs
    ? db.prepare("SELECT COALESCE(MAX(chunk_id), 0) AS m FROM chunk_vecs").get().m
    : db.prepare("SELECT COALESCE(MAX(article_id), 0) AS m FROM lead_vecs").get().m;
  const already = opts.chunkVecs
    ? db.prepare("SELECT COUNT(*) AS n FROM chunk_vecs").get().n
    : db.prepare("SELECT COUNT(*) AS n FROM lead_vecs").get().n;
  log(`GPU vectors (${opts.chunkVecs ? "every chunk + leads" : "leads"}): ${already} of ${total} written, resuming after id ${after}`);
  const srv = await startEmbedServer({
    bin: opts.embedServer, model: opts.embeddingModel, port: opts.embedPort, parallel: opts.embedParallel, batch: opts.embedUbatch, log,
  });
  const block = db.prepare("SELECT zdata FROM blocks WHERE id = ?");
  const firstTwo = db.prepare("SELECT id, start, end FROM chunks WHERE article_id = ? ORDER BY id LIMIT 2");
  let cachedId = 0;
  let cached = null;
  const articleText = (a) => {
    if (cachedId !== a.block_id) {
      cached = zstdDecompressSync(block.get(a.block_id).zdata);
      cachedId = a.block_id;
    }
    return cached.subarray(a.off, a.off + a.len).toString("utf8");
  };
  const leadOfArticle = new Map(); // article id → its lead chunk id (the article being read)
  const leadChunkId = (articleId, text) => {
    let id = leadOfArticle.get(articleId);
    if (id === undefined) {
      const rows = firstTwo.all(articleId);
      id = rows[leadChunkIndex(text, rows.map((r) => [r.start, r.end]))].id;
      leadOfArticle.clear();
      leadOfArticle.set(articleId, id);
    }
    return id;
  };
  // Items: { text, chunkId|null, articleId|null (lead) }
  function* items() {
    if (opts.chunkVecs) {
      const rows = db.prepare(
        `SELECT c.id AS cid, c.start, c.end, a.id, a.title, a.block_id, a.off, a.len FROM chunks c
         JOIN articles a ON a.id = c.article_id WHERE c.id > ? ORDER BY c.id`
      );
      for (const r of rows.iterate(after)) {
        const text = articleText(r);
        const isLead = leadChunkId(r.id, text) === r.cid;
        yield { text: referenceText(r.title, text.slice(r.start, r.end)), chunkId: r.cid, articleId: isLead ? r.id : null };
      }
    } else {
      const rows = db.prepare(`SELECT id, title, block_id, off, len FROM articles WHERE id > ? ORDER BY id`);
      for (const a of rows.iterate(after)) {
        const text = articleText(a);
        const spans = firstTwo.all(a.id);
        if (!spans.length) continue;
        const r = spans[leadChunkIndex(text, spans.map((x) => [x.start, x.end]))];
        yield { text: referenceText(a.title, text.slice(r.start, r.end)), chunkId: null, articleId: a.id };
      }
    }
  }
  const GROUP = 8192;
  const it = items();
  const nextGroup = () => {
    const g = [];
    while (g.length < GROUP) {
      const x = it.next();
      if (x.done) break;
      g.push(x.value);
    }
    return g;
  };
  const t0 = Date.now();
  let done = 0;
  let leads = 0;
  let group = nextGroup();
  let lastLog = 0;
  try {
    while (group.length) {
      const pending = embedAll(srv.url, group.map((g) => g.text), { batch: opts.embedBatch, concurrency: opts.embedConcurrency, dims });
      const following = nextGroup(); // read the next texts while the GPU works
      const vecs = await pending;
      const { data, scales } = quantizeInt8(vecs, dims);
      db.exec("BEGIN");
      group.forEach((g, i) => {
        const v = Buffer.from(data.buffer, data.byteOffset + i * dims, dims);
        if (insChunk) insChunk.run(g.chunkId, scales[i], v);
        if (g.articleId !== null && insLead) (insLead.run(g.articleId, scales[i], v), leads++);
        if (g.articleId !== null && storedLead) {
          const s = storedLead.get(g.articleId);
          if (s) (leadCos.push(int8Cosine(v, s.vec)), leads++);
        }
      });
      db.exec("COMMIT");
      done += group.length;
      group = following;
      if (Date.now() - lastLog > 60000 || !group.length) {
        lastLog = Date.now();
        const rate = done / ((Date.now() - t0) / 1000);
        const left = total - already - done;
        log(`GPU vectors: ${already + done}/${total} (${rate.toFixed(0)}/s, ~${Math.round(left / rate / 60)} min left), leads this run ${leads}`);
      }
    }
  } finally {
    srv.stop();
  }
  const seconds = Math.round((Date.now() - t0) / 1000);
  return {
    embedder: `llama-server (CUDA) ${opts.embedServer}`,
    device: srv.device,
    model: opts.embeddingModel.split("/").pop(),
    text: "title + newline + chunk, first 1200 chars (the CPU reference path's text)",
    encoding: "int8, scale = max|x|/127 (quantizeInt8)",
    leadVecs: hasLeadTable || !keepLeads ? db.prepare("SELECT COUNT(*) AS n FROM lead_vecs").get().n : 0,
    chunkVecs: opts.chunkVecs ? db.prepare("SELECT COUNT(*) AS n FROM chunk_vecs").get().n : 0,
    ...(keepLeads ? { leadVecsKept: true, leadCheck: cosineStats(leadCos) } : {}),
    lastRunSeconds: seconds,
  };
}

/** Cosine of two int8 vectors (scales cancel). */
function int8Cosine(a, b) {
  const x = new Int8Array(a.buffer, a.byteOffset, a.length);
  const y = new Int8Array(b.buffer, b.byteOffset, b.length);
  let d = 0, nx = 0, ny = 0;
  for (let k = 0; k < x.length; k++) (d += x[k] * y[k], nx += x[k] * x[k], ny += y[k] * y[k]);
  return nx && ny ? d / Math.sqrt(nx * ny) : 0;
}

function cosineStats(xs) {
  if (!xs.length) return { n: 0 };
  const s = [...xs].sort((a, b) => a - b);
  const r = (x) => Math.round(x * 1e6) / 1e6;
  return { n: s.length, mean: r(s.reduce((a, x) => a + x, 0) / s.length), min: r(s[0]), p01: r(s[Math.floor(s.length * 0.01)]), median: r(s[Math.floor(s.length / 2)]) };
}

/**
 * --add-chunk-vecs: chunk_vecs added to a finished pack. Nothing else in the file changes: not its text, index or
 * lead_vecs, and of meta only the key `vectors` (how chunk_vecs were made) is written.
 */
async function addChunkVecsOnly(opts) {
  const t0 = Date.now();
  if (!existsSync(opts.out)) throw new Error(`${opts.out} not found (--add-chunk-vecs adds to an existing pack)`);
  const db = new DatabaseSync(opts.out);
  const meta = Object.fromEntries(db.prepare("SELECT key, value FROM meta").all().map((r) => [r.key, r.value]));
  if (meta.format !== "boar-knowledge-pack" || meta.formatVersion !== "2") throw new Error(`${opts.out} is not a format-2 pack`);
  await useEmbeddingModel({ model: opts.embeddingModel });
  if (meta.embeddingModelSha256 !== EMBEDDING_MODEL.sha256) {
    throw new Error(`${opts.out} was embedded with ${meta.embeddingModelSha256 || "no model"}, not ${opts.embeddingModel} (${EMBEDDING_MODEL.sha256})`);
  }
  if (Number(meta.dims ?? 384) !== (EMBEDDING_MODEL.dims ?? 384)) throw new Error(`meta.dims ${meta.dims} ≠ ${EMBEDDING_MODEL.dims ?? 384}`);
  const vectors = await addVectorsGpu(db, opts);
  db.prepare("INSERT OR REPLACE INTO meta VALUES ('vectors', ?)").run(JSON.stringify(vectors));
  const chunks = db.prepare("SELECT COUNT(*) AS n FROM chunks").get().n;
  db.close();
  if (vectors.chunkVecs !== chunks) throw new Error(`chunk_vecs has ${vectors.chunkVecs} rows, chunks ${chunks}`);
  const summary = { file: opts.out, sizeBytes: statSync(opts.out).size, sha256: await sha256File(opts.out), chunks, vectors, buildSeconds: Math.round((Date.now() - t0) / 1000) };
  writeFileSync(`${opts.out}.json`, `${JSON.stringify(summary, null, 2)}\n`);
  console.log(JSON.stringify(summary, null, 2));
}

/**
 * --refresh-escaped-leads: the CPU builder ran llama-embedding without --no-escape, so a lead with "\theta", "\n" or "\\"
 * was embedded with the escape applied. This embeds those leads again (same text, same CPU path, now with --no-escape,
 * same int8 encoding) and rewrites only their lead_vecs rows, in place. Nothing else in the file changes, apart from
 * meta.vectors.escapedLeadsRefreshed (how many, how, and the cosine of each new vector to the old one).
 */
async function refreshEscapedLeads(opts) {
  const t0 = Date.now();
  if (!existsSync(opts.out)) throw new Error(`${opts.out} not found (--refresh-escaped-leads changes an existing pack)`);
  const db = new DatabaseSync(opts.out);
  const meta = Object.fromEntries(db.prepare("SELECT key, value FROM meta").all().map((r) => [r.key, r.value]));
  if (meta.format !== "boar-knowledge-pack" || meta.formatVersion !== "2") throw new Error(`${opts.out} is not a format-2 pack`);
  await useEmbeddingModel({ model: opts.embeddingModel, llamaBin: opts.llamaEmbedding });
  if (meta.embeddingModelSha256 !== EMBEDDING_MODEL.sha256) {
    throw new Error(`${opts.out} was embedded with ${meta.embeddingModelSha256 || "no model"}, not ${opts.embeddingModel} (${EMBEDDING_MODEL.sha256})`);
  }
  const dims = EMBEDDING_MODEL.dims ?? 384;
  if (Number(meta.dims ?? 384) !== dims) throw new Error(`meta.dims ${meta.dims} ≠ ${dims}`);
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'lead_vecs'").get()) throw new Error(`${opts.out} has no lead_vecs`);
  const stored = db.prepare("SELECT vec FROM lead_vecs WHERE article_id = ?");
  // The leads addLeadEmbeddings embedded (same batches, same text), kept when the text has a processed escape.
  const affected = [];
  const old = [];
  let seen = 0;
  for (const batch of leadBatches(db, 50000, 0, opts.wiki.source)) {
    for (const l of batch) {
      const s = stored.get(l.articleId);
      if (!s) continue;
      seen++;
      if (changedByEscapes(referenceText(l.title, l.body))) (affected.push(l), old.push(Buffer.from(s.vec)));
    }
  }
  const total = db.prepare("SELECT COUNT(*) AS n FROM lead_vecs").get().n;
  if (seen !== total) throw new Error(`found the lead text of ${seen} of ${total} lead_vecs rows; nothing changed`);
  log(`--refresh-escaped-leads: ${affected.length} of ${total} leads have a processed escape`);
  if (!affected.length) {
    // Nothing to fix: the file isn't written at all (not even meta), so it stays byte for byte as it was.
    db.close();
    console.log(JSON.stringify({ file: opts.out, leads: 0, of: total, unchanged: true }, null, 2));
    return;
  }
  const cos = [];
  {
    const cache = `${opts.out}.escaped-leads-${EMBEDDING_MODEL.sha256.slice(0, 12)}-${affected.length}.f32`;
    const { data, scales } = quantizeInt8(await embedChunks(affected, cache, opts.embedThreads), dims);
    const upd = db.prepare("UPDATE lead_vecs SET scale = ?, vec = ? WHERE article_id = ?");
    db.exec("BEGIN");
    affected.forEach((l, i) => {
      const v = Buffer.from(data.buffer, data.byteOffset + i * dims, dims);
      upd.run(scales[i], v, l.articleId);
      cos.push(int8Cosine(v, old[i]));
    });
    db.exec("COMMIT");
    rmSync(cache, { force: true });
  }
  const vectors = meta.vectors ? JSON.parse(meta.vectors) : {};
  vectors.escapedLeadsRefreshed = {
    embedder: `llama-embedding --no-escape (CPU) ${opts.llamaEmbedding}`,
    rule: "lead text (title + newline + lead chunk, 1200 chars) changed by llama.cpp string_process_escapes",
    leads: affected.length,
    of: total,
    cosineToOld: cosineStats(cos),
    at: new Date().toISOString(),
  };
  db.prepare("INSERT OR REPLACE INTO meta VALUES ('vectors', ?)").run(JSON.stringify(vectors));
  db.close();
  const summaryFile = `${opts.out}.json`;
  const summary = existsSync(summaryFile) ? JSON.parse(readFileSync(summaryFile, "utf8")) : { file: opts.out };
  Object.assign(summary, { sizeBytes: statSync(opts.out).size, sha256: await sha256File(opts.out), vectors });
  summary.escapedLeadsRefreshed = { articleIds: affected.map((l) => l.articleId), seconds: Math.round((Date.now() - t0) / 1000) };
  writeFileSync(summaryFile, `${JSON.stringify(summary, null, 2)}\n`);
  console.log(JSON.stringify({ file: opts.out, sha256: summary.sha256, sizeBytes: summary.sizeBytes, ...vectors.escapedLeadsRefreshed }, null, 2));
}

/** meta.sources / meta.license / meta.manifestSha256 from a topic pack's manifest. */
function manifestMeta(path) {
  const raw = readFileSync(path);
  const docs = JSON.parse(raw.toString("utf8"));
  const sources = {};
  for (const d of docs) {
    const s = (sources[d.source] ??= { documents: 0, licenses: {} });
    s.documents++;
    s.licenses[d.license] = (s.licenses[d.license] ?? 0) + 1;
  }
  return {
    sources: JSON.stringify(sources),
    license: [...new Set(docs.map((d) => d.license))].join("; "),
    manifestSha256: createHash("sha256").update(raw).digest("hex"),
  };
}

function tableBytes(db) {
  try {
    return Object.fromEntries(
      db.prepare("SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name ORDER BY bytes DESC").all().map((r) => [r.name, r.bytes])
    );
  } catch {
    return null; // dbstat isn't compiled into every SQLite
  }
}

async function main() {
  const opts = options();
  if (opts.addChunkVecs) return addChunkVecsOnly(opts);
  if (opts.refreshEscapedLeads) return refreshEscapedLeads(opts);
  const t0 = Date.now();
  const views = opts.pageviews ? loadPageviews(opts.pageviews, opts.pageviewDays) : null;
  let fullIds = null;
  if (views && opts.allFull) {
    log(`pageviews for ${views.size} pages (popularity prior only); --all-full: every article is kept whole`);
  } else if (views) {
    fullIds = new Set([...views.keys()].sort((a, b) => views.get(b) - views.get(a)).slice(0, opts.fullTop));
    log(`pageviews for ${views.size} pages; the top ${fullIds.size} are kept in full`);
  }
  let w;
  let wikiArticles;
  let kept = null; // with --embed-only --no-embed: the existing embeddings' model and dims stay in meta
  if (opts.embedOnly) {
    // Pick up a pack whose text, redirects and index are already written.
    const db = new DatabaseSync(opts.out);
    const m = Object.fromEntries(db.prepare("SELECT key, value FROM meta").all().map((r) => [r.key, r.value]));
    if (!opts.embed) kept = { sha: m.embeddingModelSha256 ?? "", dims: Number(m.dims ?? 384) };
    // Embedding again with another model: the old model's vectors go first. chunk_vecs would otherwise look current
    // to the app (PassageRerank), and the GPU path resumes after the last id written, keeping old rows.
    const runSha = opts.embed ? (opts.embeddingModel ? await sha256File(opts.embeddingModel) : EMBEDDING_MODEL.sha256) : null;
    if (opts.embed) {
      if (!vectorsStay(m.embeddingModelSha256, runSha)) {
        const had = (t) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(t));
        const gone = ["chunk_vecs", "lead_vecs"].filter(had);
        for (const t of gone) db.exec(`DROP TABLE ${t}`);
        if (gone.length) log(`${gone.join(", ")} dropped: made by ${m.embeddingModelSha256?.slice(0, 12) || "no model"}, this run embeds with ${runSha.slice(0, 12)}`);
      }
    }
    // With --no-embed this only rewrites the metadata and keeps existing embeddings.
    db.exec(`PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; ${opts.embed && !opts.embedServer ? "DROP TABLE IF EXISTS lead_vecs;" : ""} DELETE FROM meta;`);
    // The model of the vectors being written, kept from the start: an interrupted GPU run resumes its own rows.
    if (runSha) db.prepare("INSERT INTO meta VALUES ('embeddingModelSha256', ?)").run(runSha);
    const n = (sql) => db.prepare(sql).get().n;
    const stats = {
      articles: n("SELECT COUNT(*) AS n FROM articles"),
      full: null,
      chunks: n("SELECT COUNT(*) AS n FROM chunks"),
      indexed: n("SELECT COUNT(*) AS n FROM fts_docsize"),
      textBytes: n("SELECT SUM(len) AS n FROM articles"),
      voyage: n(`SELECT COUNT(*) AS n FROM articles WHERE source = ${SOURCE.enwikivoyage}`),
    };
    w = { db, stats };
    wikiArticles = n(`SELECT COUNT(*) AS n FROM articles WHERE source = ${opts.wiki.source}`);
    log(`embedding leads of an existing pack: ${JSON.stringify(stats)}`);
    // --pageviews with --embed-only: the popularity signal of a pack built before its pageviews were in.
    if (views) {
      const upd = db.prepare("UPDATE articles SET views = ? WHERE page_id = ? AND source = ?");
      db.exec("BEGIN");
      let n = 0;
      for (const [pid, v] of views) n += Number(upd.run(v, pid, opts.wiki.source).changes);
      db.exec("COMMIT");
      log(`views set on ${n} articles from ${opts.pageviews}`);
    }
  } else {
    w = new PackWriter(opts);
    await addWikipedia(w, opts, views, fullIds);
    wikiArticles = w.stats.wiki;
    const voyageRedirects = opts.wikivoyage ? await addWikivoyage(w, opts.wikivoyage) : [];
    w.finishText();
    log(`text done: ${JSON.stringify(w.stats)}`);

    await addRedirects(w.db, opts, voyageRedirects, w.aliases);
    w.db.exec(`CREATE INDEX chunks_article ON chunks (article_id)`);

    if (opts.optimize) {
      log("optimizing the keyword index");
      w.db.exec("INSERT INTO fts (fts) VALUES ('optimize')");
    }
    w.db.exec(`CREATE VIRTUAL TABLE temp.fts_v USING fts5vocab(main, 'fts', 'row');
               CREATE TABLE df (term TEXT PRIMARY KEY, doc INTEGER NOT NULL) WITHOUT ROWID;
               INSERT INTO df SELECT term, doc FROM temp.fts_v WHERE doc >= ${DF_MIN};`);
  }
  let vectors = null;
  if (opts.embed && opts.embedServer) vectors = await addVectorsGpu(w.db, opts);
  const embedCaches = opts.embed && !opts.embedServer ? await addLeadEmbeddings(w.db, opts) : [];

  const meta = {
    format: "boar-knowledge-pack",
    formatVersion: 2,
    dims: kept ? kept.dims : (EMBEDDING_MODEL.dims ?? 384),
    language: opts.lang,
    tokenizer: opts.wiki.tokenizer,
    // Also when a metadata-only run (--embed-only --no-embed) keeps embeddings made earlier.
    embeddingModelSha256: kept
      ? kept.sha
      : opts.embed || w.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'lead_vecs'").get() ? EMBEDDING_MODEL.sha256 : "",
    // A topic pack (--manifest, e.g. scripts/fetch-preparedness.mjs) lists every document with its source,
    // URL and license; the meta keeps per-source counts and licenses and the manifest's hash.
    ...(opts.manifest && !wikiArticles
      ? manifestMeta(opts.manifest)
      : {
          sources: JSON.stringify({
            ...(opts.manifest ? JSON.parse(manifestMeta(opts.manifest).sources) : {}),
            [opts.wiki.wiki]: { dataset: `HuggingFaceFW/finewiki (${opts.wiki.wiki}, Enterprise HTML dumps of August 2025)`, shards: opts.shards.map((s) => s.split("/").pop()), articles: wikiArticles },
            ...(opts.select ? { selection: { file: opts.select.split("/").pop(), sha256: createHash("sha256").update(readFileSync(opts.select)).digest("hex") } } : {}),
            ...(opts.wikivoyage ? { enwikivoyage: { dump: opts.wikivoyage.split("/").pop(), articles: w.stats.voyage } } : {}),
            ...(opts.redirects ? { redirects: opts.redirects.split("/").pop() } : {}),
            ...(opts.pageviews ? { pageviews: opts.pageviews.split("/").pop(), days: opts.pageviewDays } : {}),
          }),
          license: opts.manifest ? `CC BY-SA 4.0 (Wikipedia); ${manifestMeta(opts.manifest).license}` : "CC BY-SA 4.0 (Wikipedia, Wikivoyage)",
          ...(opts.manifest ? { manifestSha256: manifestMeta(opts.manifest).manifestSha256 } : {}),
        }),
    ...(opts.license ? { license: opts.license } : {}),
    ...(opts.notice ? { notice: readFileSync(opts.notice, "utf8").trim() } : {}),
    ...(opts.name ? { name: opts.name } : {}),
    articles: w.stats.articles,
    chunks: w.stats.chunks,
    indexedChunks: w.stats.indexed,
    dfMin: DF_MIN,
    ...(opts.conventionName ? { conventionName: opts.conventionName } : {}),
    ...(vectors ? { vectors: JSON.stringify(vectors) } : {}),
    params: JSON.stringify({ capChars: opts.capChars, allFull: opts.allFull, fullTop: opts.fullTop, leadChars: opts.leadChars, chunkChars: opts.chunkChars, blockKb: opts.blockBytes / 1024, zlevel: opts.zlevel, limit: opts.limit, embedTop: opts.embedTop }),
    builtAt: new Date().toISOString(),
  };
  const setMeta = w.db.prepare("INSERT OR REPLACE INTO meta VALUES (?, ?)");
  for (const [k, v] of Object.entries(meta)) setMeta.run(k, String(v));
  const tables = tableBytes(w.db);
  w.db.close();
  for (const c of embedCaches) rmSync(c, { force: true });

  const sizeBytes = statSync(opts.out).size;
  const summary = {
    file: opts.out,
    sizeBytes,
    sha256: await sha256File(opts.out),
    ...w.stats,
    tables,
    buildSeconds: Math.round((Date.now() - t0) / 1000),
  };
  writeFileSync(`${opts.out}.json`, `${JSON.stringify(summary, null, 2)}\n`);
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((e) => {
  console.error(`\n✗ ${e.stack ?? e.message}`);
  process.exit(1);
});
