// A Go Pack build config: what the wizard collects and what `make build CONFIG=file.json` reads. One shape for both,
// so the wizard is only a way to fill it in. Defaults: params/gopack.json.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { CORPORA, LANGS, TOPICS, charsToDepth, checkName, depthToChars, isScope, packName } from "./naming.mjs";

export const REPO = resolve(new URL("../..", import.meta.url).pathname);
export const DEFAULTS = JSON.parse(readFileSync(join(REPO, "params/gopack.json"), "utf8"));

/** The scopes the MVP builds. The others in the naming convention (vital4, core) have no article list here yet. */
export const BUILDABLE_SCOPES = ["vital5", "all", ...TOPICS];

export const expandHome = (p) => (typeof p === "string" && (p === "~" || p.startsWith("~/")) ? join(homedir(), p.slice(1)) : p);
const absolute = (p) => (isAbsolute(p) ? p : resolve(REPO, p));

/** Config object (or JSON text) → { config, errors }. config has every field, paths absolute. */
export function parseConfig(input) {
  const errors = [];
  let raw = input;
  if (typeof input === "string") {
    try {
      raw = JSON.parse(input);
    } catch (e) {
      return { config: null, errors: [`not JSON: ${e.message}`] };
    }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { config: null, errors: ["a config is a JSON object"] };
  const known = new Set([...Object.keys(DEFAULTS), "name", "ver"].filter((k) => !k.startsWith("_")));
  for (const k of Object.keys(raw)) if (!k.startsWith("_") && !known.has(k)) errors.push(`unknown field "${k}"`);

  const c = { ...DEFAULTS, ...raw, paths: { ...DEFAULTS.paths, ...(raw.paths ?? {}) } };
  delete c._doc;
  for (const k of Object.keys(c.paths)) c.paths[k] = absolute(expandHome(c.paths[k]));

  if (c.corpus !== "wiki") errors.push(`corpus "${c.corpus}": the MVP builds wiki text packs only${CORPORA.includes(c.corpus) ? " (coming soon)" : ""}`);
  if (!isScope(c.scope)) errors.push(`scope "${c.scope}": vital5, all, or a topic slug (${TOPICS.join(", ")})`);
  else if (!BUILDABLE_SCOPES.includes(c.scope)) errors.push(`scope "${c.scope}": no article list for it yet (coming soon)`);
  if (!["en", "pt"].includes(c.lang)) errors.push(`lang "${c.lang}": en or pt${LANGS.includes(c.lang) ? " (multi: coming soon)" : ""}`);
  // A number is a char cap: 5500 → "5500c", 0 → "full".
  if (typeof c.depth === "number" && Number.isInteger(c.depth) && c.depth >= 0) c.depth = charsToDepth(c.depth);
  if (depthToChars(c.depth) === null) errors.push(`depth "${c.depth}": <N>c, <N>kc or full`);
  if (c.embed !== "r2") errors.push(`embed "${c.embed}": r2 only (the app's search model)`);
  for (const k of ["limit", "threads"]) {
    if (!Number.isInteger(c[k]) || c[k] < 0) errors.push(`${k}: a whole number >= 0`);
  }
  if (c.threads === 0) errors.push("threads: at least 1");
  for (const k of ["skipEmbed", "redirects", "pageviews"]) if (typeof c[k] !== "boolean") errors.push(`${k}: true or false`);
  if (!["auto", "cpu"].includes(c.device)) errors.push(`device "${c.device}": auto (the embedder's default, GPU if it has one) or cpu`);

  if (!errors.length) {
    c.capChars = depthToChars(c.depth);
    c.autoName = defaultName(c);
    c.name = raw.name ?? c.autoName;
    const { errors: nameErrors } = checkName(c.name);
    errors.push(...nameErrors.map((e) => `name "${c.name}": ${e}`));
  }
  return { config: errors.length ? null : c, errors };
}

/**
 * The conventional name. A text-only pack (skipEmbed) says so in the embed slot, so nobody mistakes it for r2; a test
 * build (limit) says so at the end. Both are off-convention on purpose.
 */
export function defaultName(c) {
  const name = packName({ corpus: c.corpus, scope: c.scope, lang: c.lang, depth: c.depth, embed: c.skipEmbed ? "noembed" : c.embed, ver: c.ver });
  // A --limit test build is never mistaken for (or written over) the real pack.
  return c.limit ? `${name}-limit${c.limit}` : name;
}

export function loadConfigFile(path) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    return { config: null, errors: [`can't read ${path}: ${e.code ?? e.message}`] };
  }
  return parseConfig(text);
}

/** The select list file for a scope: lists/<lang>-select.tsv (vital5) or lists/topics/<slug>-<lang>.tsv; null for all. */
export function selectListPath(c) {
  if (c.scope === "all") return null;
  if (c.scope === "vital5") return join(c.paths.lists, `${c.lang}-select.tsv`);
  const file = DEFAULTS.topicFiles?.[c.scope] ?? c.scope;
  return join(c.paths.lists, "topics", `${file}-${c.lang}.tsv`);
}

export const LANG_NAMES = { en: "English", pt: "Portuguese" };

export function displayName(c) {
  const scope = c.scope === "vital5" ? "Vital articles" : c.scope === "all" ? "All of Wikipedia" : `Topic: ${c.scope}`;
  return `${scope} (${LANG_NAMES[c.lang]}), ${c.depth}`;
}

/**
 * The builder's command line (scripts/build-wiki-pack.mjs, see its USAGE). `inputs` is what discoverInputs found:
 * shards, the select file actually passed (a copy without per-article skip/cap columns), pageviews, redirects.
 */
export function builderArgs(c, inputs, out) {
  const a = ["scripts/build-wiki-pack.mjs", "--lang", c.lang, "--out", out, "--cap-chars", String(c.capChars),
    // Depth is the char cap alone: no pageview tiering into lead-only articles.
    "--full-top", "1000000000", "--name", displayName(c)];
  if (inputs.select) a.push("--select", inputs.select);
  if (inputs.pageviews) a.push("--pageviews", inputs.pageviews, "--pageview-days", "2");
  if (inputs.redirects) a.push("--redirects", inputs.redirects.sql, "--index", inputs.redirects.index);
  if (c.limit) a.push("--limit", String(c.limit));
  if (c.skipEmbed) a.push("--no-embed");
  else a.push("--embedding-model", c.paths.model, "--llama-embedding", c.paths.llamaEmbedding, "--embed-threads", String(c.threads));
  a.push("--shards", ...inputs.shards);
  return a;
}

/** Environment for the builder: device "cpu" hides every GPU from the embedder. */
export function builderEnv(c, base = process.env) {
  if (c.device !== "cpu") return { ...base };
  return { ...base, CUDA_VISIBLE_DEVICES: "", HIP_VISIBLE_DEVICES: "", GGML_VK_VISIBLE_DEVICES: "", LLAMA_ARG_N_GPU_LAYERS: "0" };
}
