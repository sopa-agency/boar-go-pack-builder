// What a build reads from disk: FineWiki shards, the scope's article list, pageviews, redirect dumps, the r2 model.
// Only looks; never downloads.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { selectListPath } from "./config.mjs";

/** FineWiki shard rows per byte of parquet, about (enwiki: ~6.9M rows in ~38 GB). For the "all" scope's estimate. */
export const SHARD_BYTES_PER_ROW = 5500;

/** Shards of a language: <lang>wiki-*.parquet. One with a .ranges file but no .done marker is still downloading. */
export function findShards(dir, lang) {
  if (!existsSync(dir)) return { shards: [], partial: [], bytes: 0 };
  const names = readdirSync(dir).filter((f) => f.startsWith(`${lang}wiki-`) && f.endsWith(".parquet")).sort();
  const shards = [];
  const partial = [];
  let bytes = 0;
  for (const f of names) {
    const p = join(dir, f);
    if (existsSync(`${p}.ranges`) && !existsSync(`${p}.done`)) partial.push(p);
    else (shards.push(p), (bytes += statSync(p).size));
  }
  return { shards, partial, bytes };
}

/** Page ids in a select list (lines whose first tab field is a positive integer). */
export function countSelect(path) {
  let n = 0;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const id = Number(line.split("\t", 1)[0]);
    if (Number.isInteger(id) && id > 0) n++;
  }
  return n;
}

/**
 * Everything the config needs, or `missing` saying what isn't there. units = the articles the build is expected to
 * keep (the list's size, the "all" estimate, or --limit), the ETA's scale.
 */
export function discoverInputs(c) {
  const missing = [];
  const notes = [];
  const { shards, partial, bytes } = findShards(c.paths.finewiki, c.lang);
  if (!shards.length) missing.push(`no ${c.lang}wiki-*.parquet shards in ${c.paths.finewiki}`);
  if (partial.length) notes.push(`${partial.length} shard(s) still downloading, left out`);
  const selectSource = selectListPath(c);
  let selectCount = null;
  if (selectSource) {
    if (existsSync(selectSource)) selectCount = countSelect(selectSource);
    else missing.push(`no article list for ${c.scope} ${c.lang}: ${selectSource}`);
  }
  const pv = join(c.paths.lists, `${c.lang}-pageviews.tsv`);
  const pageviews = c.pageviews && existsSync(pv) ? pv : null;
  if (c.pageviews && !pageviews) notes.push(`no pageviews (${pv}); articles get no popularity signal`);
  const sql = join(c.paths.dumps, `${c.lang}wiki-latest-redirect.sql.gz`);
  const index = join(c.paths.dumps, `${c.lang}wiki-latest-pages-articles-multistream-index.txt.bz2`);
  const redirects = c.redirects && existsSync(sql) && existsSync(index) ? { sql, index } : null;
  if (c.redirects && !redirects) notes.push(`no redirect dumps in ${c.paths.dumps}; the pack has no alternative titles`);
  if (!c.skipEmbed) {
    if (!existsSync(c.paths.model)) missing.push(`no r2 model: ${c.paths.model}`);
    if (!existsSync(c.paths.llamaEmbedding)) missing.push(`no llama-embedding: ${c.paths.llamaEmbedding} (or set skipEmbed)`);
  }
  const listed = selectCount ?? Math.round(bytes / SHARD_BYTES_PER_ROW);
  const units = c.limit ? Math.min(c.limit, listed || c.limit) : listed;
  return { shards, shardBytes: bytes, selectSource, selectCount, pageviews, redirects, missing, notes, units };
}

/**
 * The topic lists carry per-article skip/cap columns (a topic pack holds the rest of what the core pack has). A Go Pack
 * stands alone at the chosen depth, so the builder gets a copy with only page_id and title.
 */
export function writePlainSelect(source, dest) {
  const out = [];
  for (const line of readFileSync(source, "utf8").split("\n")) {
    const [id, title = ""] = line.split("\t");
    if (Number.isInteger(Number(id)) && Number(id) > 0) out.push(`${id}\t${title}`);
  }
  writeFileSync(dest, `${out.join("\n")}\n`);
  return dest;
}
