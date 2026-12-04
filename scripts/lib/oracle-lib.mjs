// Pure helpers for the full-source oracle (no I/O).
//
// articleText() builds an article's text exactly the way boar-app's scripts/build-wiki-pack.mjs
// (addRow) does before it caps it: "# Title", the infobox's "Key facts" paragraph, then the body
// without its own title heading. With cap 0 that is the text a pack would hold, so offsets into it
// line up with the packs' offsets (a pack holds capText(text, capChars), a prefix of it).
import { capText, chunkArticle, infoboxText } from "./wiki-pack-lib.mjs";

export { capText, chunkArticle };

const HEADING_LINE = /^(#{1,6})\s+(.*)$/gm;

/** The article text as the pack builder makes it, uncapped when cap is 0. */
export function articleText(title, body, infoboxes, { infoboxChars = 800, cap = 0 } = {}) {
  const box = infoboxText(infoboxes, infoboxChars);
  const capped = capText(body, cap);
  const withoutTitle = capped.replace(/^# [^\n]*\n+/, "");
  return `# ${title}\n\n${box ? `${box}\n\n` : ""}${withoutTitle}`;
}

/**
 * Every infobox fact, long values included (infoboxText drops values of 200+ chars, as the packs do), or "";
 * kept as its own section. Same "Key facts: k: v; ..." shape.
 */
export function fullInfobox(infoboxes) {
  if (!infoboxes) return "";
  let boxes;
  try {
    boxes = JSON.parse(infoboxes);
  } catch {
    return "";
  }
  if (!Array.isArray(boxes)) return "";
  const facts = [];
  for (const box of boxes) for (const [k, v] of Object.entries(box?.data ?? {})) if (typeof v === "string" && k && v) facts.push(`${k}: ${v}`);
  return facts.length ? `Key facts: ${facts.join("; ")}` : "";
}

/**
 * Splits an article text into sections: one per heading, holding the text under that heading up to the
 * next heading (of any level). The lead is the text under the "# Title" line, path "".
 * Paths use the same rule as build-wiki-pack.mjs sectionsAt(): the heading names in force, level 1 dropped,
 * joined with " > ". start/end are UTF-16 offsets into `text` (what JavaScript and the app's String use).
 */
export function splitSections(text) {
  const heads = [...text.matchAll(HEADING_LINE)].map((m) => ({ at: m.index, lineEnd: m.index + m[0].length, level: m[1].length, name: m[2].trim() }));
  const out = [];
  const path = [];
  const push = (start, end, p) => {
    // trim, keeping offsets exact
    while (start < end && /\s/.test(text[start])) start++;
    while (end > start && /\s/.test(text[end - 1])) end--;
    if (end > start) out.push({ path: p, start, end });
  };
  if (!heads.length) {
    push(0, text.length, "");
    return out;
  }
  if (heads[0].at > 0) push(0, heads[0].at, "");
  heads.forEach((h, i) => {
    path.length = Math.max(0, h.level - 1);
    path[h.level - 1] = h.name;
    const end = i + 1 < heads.length ? heads[i + 1].at : text.length;
    push(h.lineEnd, end, path.slice(1).filter(Boolean).join(" > "));
  });
  return out;
}

/** Heading path in force at offset `pos` of an article text (same rule as splitSections). */
export function pathAt(text, pos) {
  const path = [];
  for (const m of text.matchAll(HEADING_LINE)) {
    if (m.index > pos) break;
    const level = m[1].length;
    path.length = Math.max(0, level - 1);
    path[level - 1] = m[2].trim();
  }
  return path.slice(1).filter(Boolean).join(" > ");
}

// ---- key-fact probes ----
// A fact is a list of alternatives; an alternative is a list of regexes (case-insensitive) that must all
// match inside ONE passage. Same semantics as step0/classify.py (re.I) and exp1/heldout/verify.py.

/** Python-flavoured regex source → JavaScript RegExp (case-insensitive, unicode). */
export function compileRegex(src) {
  const js = src.replace(/\(\?P<(\w+)>/g, "(?<$1>").replace(/\(\?P=(\w+)\)/g, "\\k<$1>");
  try {
    return new RegExp(js, "iu");
  } catch {
    return new RegExp(js, "i");
  }
}

export function compileFact(fact) {
  return fact.map((alt) => alt.map(compileRegex));
}

/** Index of the first alternative whose regexes all match `text`, or -1. */
export function matchFact(compiled, text) {
  for (let i = 0; i < compiled.length; i++) if (compiled[i].every((r) => r.test(text))) return i;
  return -1;
}

/** The terms of an FTS5 query or a sentence, as a safe OR query (quoted tokens), dropping stop words. */
export function orQuery(text, stop, minLen = 3) {
  const words = [...new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length >= minLen && !stop.has(w)))];
  return words.map((w) => `"${w}"`).join(" OR ");
}

/** An FTS5 query string with every bare token quoted (AND semantics kept), safe against FTS syntax errors. */
export function andQuery(text, stop = new Set()) {
  const words = (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => !stop.has(w));
  return [...new Set(words)].map((w) => `"${w}"`).join(" ");
}

// ---- pack names (docs/NAMING.md, params/naming.json) ----

/** `<corpus>-<scope>-<lang>-<depth>-<embed>[-<ver>]` + extension, checked against params/naming.json. */
export function packName(f, naming) {
  const parts = [];
  for (const field of naming.fields) {
    const v = f[field.name];
    if (v === undefined || v === null || v === "") {
      if (field.required) throw new Error(`pack name: ${field.name} is required`);
      continue;
    }
    const s = String(v).toLowerCase();
    if (field.enum && !field.enum.includes(s)) throw new Error(`pack name: ${field.name} "${s}" not in ${field.enum.join(", ")}`);
    if (field.name === "depth" && !/^(full|\d+k?c)$/.test(s)) throw new Error(`pack name: depth "${s}" must be <N>c, <N>kc or full`);
    parts.push(s);
  }
  return parts.join(naming.separator) + naming.extension;
}

/** The depth field for a char cap: 0 → full, 12000 → 12kc, 5500 → 5500c. */
export function depthOf(capChars) {
  if (!(capChars > 0)) return "full";
  return capChars % 1000 === 0 ? `${capChars / 1000}kc` : `${capChars}c`;
}
