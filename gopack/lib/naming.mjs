// Pack names by the locked convention (docs/NAMING.md, params/naming.json):
//   <corpus>-<scope>-<lang>-<depth>-<embed>[-<ver>]
import { readFileSync } from "node:fs";

export const NAMING = JSON.parse(readFileSync(new URL("../../params/naming.json", import.meta.url), "utf8"));
const field = (name) => NAMING.fields.find((f) => f.name === name);

export const CORPORA = field("corpus").enum;
export const LANGS = field("lang").enum;
export const EMBEDS = field("embed").enum;
export const TOPICS = field("scope").topicSlugs;
export const BASE_SCOPES = ["vital4", "vital5", "all", "core"];

/** "5500c" → 5500, "12kc" → 12000, "full" → 0 (uncapped). null when the token isn't a depth. */
export function depthToChars(depth) {
  if (depth === "full") return 0;
  const m = /^(\d+(?:\.\d+)?)(k?)c$/.exec(String(depth ?? ""));
  if (!m) return null;
  const n = Math.round(Number(m[1]) * (m[2] ? 1000 : 1));
  return n > 0 ? n : null;
}

/** 5500 → "5500c", 12000 → "12kc", 0 → "full": whole thousands from 10k up use the k form, like the examples. */
export function charsToDepth(chars) {
  if (!chars) return "full";
  return chars >= 10000 && chars % 1000 === 0 ? `${chars / 1000}kc` : `${chars}c`;
}

export function isScope(scope) {
  return BASE_SCOPES.includes(scope) || TOPICS.includes(scope);
}

/** The name without its extension. Missing fields show as "…" (the wizard's live preview). */
export function packName({ corpus = "wiki", scope, lang, depth, embed = "r2", ver } = {}) {
  const parts = [corpus, scope, lang, depth, embed].map((p) => p || "…");
  if (ver) parts.push(ver);
  return parts.join(NAMING.separator);
}

export const packFile = (name) => `${name}${NAMING.extension}`;

/**
 * Problems with a (possibly hand-edited) name, [] when it's fine. Off-convention names are allowed only as
 * warnings: the file can be named anything, the convention is how people read it.
 */
export function checkName(name) {
  const errors = [];
  const warnings = [];
  if (!name) errors.push("empty name");
  else if (!/^[a-z0-9][a-z0-9.-]*$/.test(name)) errors.push("use lowercase letters, digits, '-' and '.' only");
  else if (name.length > 120) errors.push("name too long");
  if (!errors.length) {
    const p = parseName(name);
    if (!p) warnings.push("not <corpus>-<scope>-<lang>-<depth>-<embed>[-<ver>] (docs/NAMING.md)");
  }
  return { errors, warnings };
}

/** Splits a conventional name into its fields, or null. Topic slugs may contain hyphens (home-diy, vida-pratica). */
export function parseName(name) {
  const base = name.endsWith(NAMING.extension) ? name.slice(0, -NAMING.extension.length) : name;
  const parts = base.split(NAMING.separator);
  const corpus = parts.shift();
  if (!CORPORA.includes(corpus)) return null;
  // lang is the first part after scope that is a language; scope is everything before it.
  const li = parts.findIndex((p, i) => i > 0 && LANGS.includes(p));
  if (li < 1) return null;
  const scope = parts.slice(0, li).join("-");
  const [lang, depth, embed, ver, ...extra] = parts.slice(li);
  if (extra.length || !isScope(scope) || depthToChars(depth) === null || !EMBEDS.includes(embed)) return null;
  return { corpus, scope, lang, depth, embed, ...(ver ? { ver } : {}) };
}
