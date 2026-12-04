// ETA from the previous runs on THIS machine. Every finished build appends its per-stage seconds to a small state
// file; the next build's estimate is the same build's time (same key), or the latest run's time scaled by article
// count. No history: no estimate (the screen shows "~").
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";

export const STAGE_IDS = ["text", "embed", "catalog"];
const KEEP_RUNS = 50;

export function stateDir(env = process.env) {
  if (env.GOPACK_STATE_DIR) return env.GOPACK_STATE_DIR;
  return join(env.XDG_STATE_HOME || join(homedir(), ".local/state"), "boar-gopack");
}

export const timingsPath = (env) => join(stateDir(env), "timings.json");

export function loadTimings(path = timingsPath()) {
  try {
    const t = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(t.runs) ? t : { version: 1, runs: [] };
  } catch {
    return { version: 1, runs: [] };
  }
}

export function saveRun(run, path = timingsPath()) {
  const t = loadTimings(path);
  t.version = 1;
  t.host = hostname();
  t.runs = [...t.runs, run].slice(-KEEP_RUNS);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(t, null, 2)}\n`);
  renameSync(tmp, path);
}

/** Builds that should take the same time share a key. */
export const runKey = (c) => [c.corpus, c.scope, c.lang, c.depth, c.limit || 0, c.skipEmbed ? "text" : c.embed, c.device].join("|");

/**
 * Per-stage seconds for a planned build: { text, embed, catalog, basis }. basis "same" (this build ran before),
 * "scaled" (another build, scaled by articles), or null (first run: every value null). A skipped stage is 0.
 */
export function estimateStages(runs, plan) {
  const out = { text: null, embed: null, catalog: null, basis: null };
  if (plan.skipEmbed) out.embed = 0;
  const same = [...runs].reverse().find((r) => r.key === plan.key);
  if (same) {
    for (const id of STAGE_IDS) if (same.stages?.[id] != null && !(id === "embed" && plan.skipEmbed)) out[id] = same.stages[id];
    out.basis = "same";
    return out;
  }
  // Runs on the same device first (a CPU embed says little about a GPU one), then any.
  const ordered = [...runs].reverse();
  const pool = ordered.filter((x) => x.device === plan.device).concat(ordered.filter((x) => x.device !== plan.device));
  for (const id of STAGE_IDS) {
    if (id === "embed" && plan.skipEmbed) continue;
    const r = pool.find((x) => x.stages?.[id] != null && (x.articles || x.units) > 0);
    if (!r || !(plan.units > 0)) continue;
    out[id] = (r.stages[id] * plan.units) / (r.articles || r.units);
    out.basis = "scaled";
  }
  return out;
}

/** Seconds left in one stage. stage: { state, est, elapsed, frac }. null = unknown. */
export function stageRemaining(s) {
  if (s.state === "done" || s.state === "skipped") return 0;
  if (s.state === "next") return s.est;
  // running: progress beats the old estimate once there is enough of it.
  if (s.frac != null && s.frac >= 0.05 && s.elapsed > 0) return (s.elapsed * (1 - s.frac)) / s.frac;
  if (s.est != null) return Math.max(0, s.est - s.elapsed);
  return null;
}

/** Seconds left in the whole build, or null when any stage still left is unknown. */
export function totalRemaining(stages) {
  let sum = 0;
  for (const s of stages) {
    const r = stageRemaining(s);
    if (r == null) return null;
    sum += r;
  }
  return sum;
}

/** Bytes per article at a 5,500-char cap (wiki-core-en.v2: 284 MB, 49.8k articles), and the r2 lead vector's share. */
const BYTES_PER_ARTICLE_5500 = 5900;
const VECTOR_BYTES = 420;

/**
 * Expected pack size in bytes: from the latest run with the same depth (and kind of scope) on this machine, big enough
 * that the file's fixed overhead doesn't skew it (2,000+ articles), else from
 * the reference pack's per-article size, deeper caps growing sublinearly (most articles are shorter than the cap).
 */
export function estimateSize(runs, c, units) {
  if (!(units > 0)) return null;
  const like = [...runs].reverse().find((r) => r.capChars === c.capChars && r.skipEmbed === c.skipEmbed && (r.scope === "all") === (c.scope === "all") && r.articles >= 2000 && r.sizeBytes > 0);
  if (like) return (like.sizeBytes / like.articles) * units;
  const depth = c.capChars ? (c.capChars / 5500) ** 0.82 : 4.2;
  const scopeFactor = c.scope === "all" ? 0.25 : 1; // the long tail of short articles
  return units * (BYTES_PER_ARTICLE_5500 * depth * scopeFactor + (c.skipEmbed ? 0 : VECTOR_BYTES));
}
