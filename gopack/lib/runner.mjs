// Runs the real builder (scripts/build-wiki-pack.mjs) as a child process and turns its log into stage states.
// The builder is not changed or re-implemented here: this reads the lines it already prints.
import { spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { REPO, builderArgs, builderEnv, displayName } from "./config.mjs";
import { runKey, saveRun } from "./eta.mjs";
import { writePlainSelect } from "./inputs.mjs";
import { packFile } from "./naming.mjs";

/** One builder log line → an event, or null. Lines look like "[12:34:56] text done: {...}". */
export function parseLine(line) {
  const m = /^\[\d\d:\d\d:\d\d\] (.*)$/.exec(line);
  if (!m) return /^\s*✗/.test(line) ? { type: "error", message: line.trim().replace(/^✗\s*/, "") } : null;
  const t = m[1];
  let x;
  if ((x = /^shard (\d+)\/(\d+) done/.exec(t))) return { type: "shardDone", i: Number(x[1]), n: Number(x[2]) };
  if ((x = /^(.+\.parquet): (\d+) rows$/.exec(t))) return { type: "shardStart", shard: x[1], rows: Number(x[2]) };
  if ((x = /^(\d+) articles \((\d+) full\)/.exec(t))) return { type: "articles", n: Number(x[1]) };
  if ((x = /^text done: (\{.*\})$/.exec(t))) {
    try {
      return { type: "textDone", stats: JSON.parse(x[1]) };
    } catch {
      return { type: "textDone", stats: {} };
    }
  }
  if (/^redirect rows:|^wikipedia redirects into the pack/.test(t)) return { type: "detail", detail: "redirects" };
  if (/^optimizing the keyword index/.test(t)) return { type: "detail", detail: "optimizing index" };
  if (/^embedding model |^embeddings: \d+ cached, \d+ to compute/.test(t)) return { type: "embedStart" };
  if ((x = /^embeddings: (\d+)\/(\d+)/.exec(t))) return { type: "embedProgress", done: Number(x[1]), total: Number(x[2]) };
  if ((x = /^lead embeddings: (\d+)/.exec(t))) return { type: "leads", n: Number(x[1]) };
  return null;
}

/** Applies an event to the stages (in place). ctx carries what later events need (article count, leads so far). */
export function applyEvent(stages, ev, ctx, now) {
  const by = Object.fromEntries(stages.map((s) => [s.id, s]));
  const finish = (s) => {
    if (s.state === "running") (s.state = "done"), (s.elapsed = (now - s.startedAt) / 1000), (s.detail = null);
  };
  const begin = (s) => {
    if (s.state === "next") (s.state = "running"), (s.startedAt = now), (s.elapsed = 0);
  };
  switch (ev.type) {
    case "start":
      begin(by.text);
      break;
    case "shardStart":
      ctx.shardIndex = (ctx.shardIndex ?? 0) + 1;
      by.text.detail = ctx.shards ? `shard ${ctx.shardIndex}/${ctx.shards}` : null;
      break;
    case "shardDone":
      by.text.frac = Math.min(0.95, ev.i / ev.n);
      break;
    case "articles":
      if (ctx.units) by.text.frac = Math.max(by.text.frac ?? 0, Math.min(0.95, ev.n / ctx.units));
      break;
    case "textDone":
      ctx.articles = ev.stats.articles ?? null;
      by.text.detail = "index";
      break;
    case "detail":
      by.text.detail = ev.detail;
      break;
    case "embedStart":
      finish(by.text);
      begin(by.embed);
      break;
    case "embedProgress":
      if (ctx.articles) by.embed.frac = Math.min(1, ((ctx.leads ?? 0) + ev.done) / ctx.articles);
      by.embed.detail = `${(ctx.leads ?? 0) + ev.done} leads`;
      break;
    case "leads":
      ctx.leads = ev.n;
      by.embed.detail = `${ev.n} leads`;
      if (ctx.articles && ev.n >= ctx.articles) {
        by.embed.frac = 1;
        finish(by.embed);
        begin(by.catalog);
      }
      break;
    case "exit":
      if (ev.code === 0) {
        finish(by.text);
        finish(by.embed);
        begin(by.catalog);
      } else {
        const state = ev.code === 130 ? "cancelled" : "failed";
        for (const s of stages) if (s.state === "running") (s.state = state), (s.elapsed = (now - s.startedAt) / 1000);
      }
      break;
    case "catalogDone":
      finish(by.catalog);
      break;
    default:
  }
  return stages;
}

/** Live elapsed seconds of running stages. */
export function tick(stages, now) {
  for (const s of stages) if (s.state === "running") s.elapsed = (now - s.startedAt) / 1000;
  return stages;
}

/** Row counts and meta of a finished pack (the proof it opens). */
export async function inspectPack(path) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const n = (t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => r.name);
    const meta = Object.fromEntries(db.prepare("SELECT key, value FROM meta").all().map((r) => [r.key, r.value]));
    const counts = {};
    for (const t of ["articles", "chunks", "redirects", "lead_vecs", "blocks", "df"]) if (tables.includes(t)) counts[t] = n(t);
    if (tables.includes("fts")) counts.fts = n("fts_docsize");
    return { tables, counts, meta };
  } finally {
    db.close();
  }
}

/** Adds or replaces the pack's entry in dist/catalog.json (the local list of built packs; never uploaded). */
export function upsertCatalog(file, entry) {
  let cat = { format: "boar-gopack-catalog", version: 1, packs: [] };
  if (existsSync(file)) {
    try {
      const old = JSON.parse(readFileSync(file, "utf8"));
      if (Array.isArray(old.packs)) cat = { ...cat, ...old };
    } catch {
      // unreadable: start over (the packs themselves are untouched)
    }
  }
  cat.packs = [...cat.packs.filter((p) => p.id !== entry.id), entry].sort((a, b) => a.id.localeCompare(b.id));
  cat.updatedAt = new Date().toISOString();
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(cat, null, 2)}\n`);
  renameSync(tmp, file);
  return cat;
}

/**
 * Starts a build. Returns { stages, ctx, done: Promise<result>, cancel() }. onChange() is called after every state
 * change. Work files live in dist/.building/ until the pack is complete, so dist/ only ever holds finished packs.
 */
export function startBuild(c, inputs, stages, { onChange = () => {}, timingsFile } = {}) {
  const dist = c.paths.dist;
  const work = join(dist, ".building");
  mkdirSync(work, { recursive: true });
  const file = packFile(c.name);
  const tmpOut = join(work, file);
  const finalOut = join(dist, file);
  const logPath = join(dist, `${c.name}.build.log`);
  for (const p of [tmpOut, `${tmpOut}.json`]) rmSync(p, { force: true });
  const select = inputs.selectSource ? writePlainSelect(inputs.selectSource, join(work, `${c.name}.select.tsv`)) : null;
  const args = builderArgs(c, { ...inputs, select }, tmpOut);
  const ctx = { units: inputs.units, shards: inputs.shards.length, tail: [] };
  const t0 = Date.now();
  const log = createWriteStream(logPath);
  log.write(`# ${new Date().toISOString()} ${process.execPath} ${args.join(" ")}\n`);
  // Its own process group, so a cancel also stops the llama-embedding processes it started (and nothing else).
  const child = spawn(process.execPath, args, { cwd: REPO, env: builderEnv(c), stdio: ["ignore", "pipe", "pipe"], detached: true });
  let cancelled = false;
  const emit = (ev) => {
    applyEvent(stages, ev, ctx, Date.now());
    onChange(ev);
  };
  emit({ type: "start" });
  const onLine = (line) => {
    log.write(`${line}\n`);
    ctx.tail = [...ctx.tail, line].slice(-12);
    const ev = parseLine(line);
    if (ev) emit(ev);
  };
  createInterface({ input: child.stdout }).on("line", onLine);
  createInterface({ input: child.stderr }).on("line", onLine);

  const done = new Promise((resolve) => {
    child.on("close", async (code, signal) => {
      const exitCode = code ?? 1;
      emit({ type: "exit", code: cancelled ? 130 : exitCode });
      if (cancelled || exitCode !== 0) {
        // A cancelled build leaves nothing half-made in dist/.building; a failed one keeps its files to look at.
        if (cancelled) for (const f of readdirSync(work)) if (f.startsWith(file) || f === `${c.name}.select.tsv`) rmSync(join(work, f), { force: true });
        log.end();
        resolve({ ok: false, cancelled, code: exitCode, signal, logPath, tail: ctx.tail });
        return;
      }
      try {
        // write catalog: move the pack into dist/, check it opens, list it in dist/catalog.json, keep the timings.
        renameSync(tmpOut, finalOut);
        if (existsSync(`${tmpOut}.json`)) renameSync(`${tmpOut}.json`, `${finalOut}.json`);
        const summary = existsSync(`${finalOut}.json`) ? JSON.parse(readFileSync(`${finalOut}.json`, "utf8")) : {};
        summary.file = finalOut;
        writeFileSync(`${finalOut}.json`, `${JSON.stringify(summary, null, 2)}\n`);
        const pack = await inspectPack(finalOut);
        const sizeBytes = statSync(finalOut).size;
        const entry = {
          id: c.name, filename: file, kind: "corpus", label: displayName(c),
          corpus: c.corpus, scope: c.scope, language: c.lang, depth: c.depth, capChars: c.capChars,
          embed: c.skipEmbed ? null : c.embed, embeddingModelSha256: pack.meta.embeddingModelSha256 || null,
          sizeBytes, sha256: summary.sha256 ?? null,
          articles: pack.counts.articles, chunks: pack.counts.chunks, leadVectors: pack.counts.lead_vecs ?? 0,
          license: pack.meta.license ?? null, builtAt: pack.meta.builtAt ?? new Date().toISOString(),
          ...(c.limit ? { limit: c.limit } : {}), builder: "boar-gopack",
        };
        upsertCatalog(join(dist, "catalog.json"), entry);
        if (select) rmSync(select, { force: true });
        emit({ type: "catalogDone" });
        const byId = Object.fromEntries(stages.map((s) => [s.id, s]));
        saveRun(
          {
            at: new Date().toISOString(), host: hostname(), key: runKey(c), name: c.name,
            scope: c.scope, lang: c.lang, depth: c.depth, capChars: c.capChars, limit: c.limit, skipEmbed: c.skipEmbed, device: c.device,
            units: inputs.units, articles: pack.counts.articles, sizeBytes,
            stages: { text: byId.text.elapsed, embed: c.skipEmbed ? null : byId.embed.elapsed, catalog: byId.catalog.elapsed },
            totalSeconds: (Date.now() - t0) / 1000,
          },
          timingsFile
        );
        log.end();
        resolve({ ok: true, file: finalOut, sizeBytes, sha256: entry.sha256, pack, entry, logPath, seconds: (Date.now() - t0) / 1000 });
      } catch (e) {
        for (const s of stages) if (s.state === "running") s.state = "failed";
        onChange({ type: "error", message: e.message });
        log.end();
        resolve({ ok: false, code: 1, error: e.message, logPath, tail: ctx.tail });
      }
    });
  });
  return {
    stages, ctx, done, logPath, args,
    cancel() {
      cancelled = true;
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        child.kill("SIGTERM");
      }
    },
  };
}

