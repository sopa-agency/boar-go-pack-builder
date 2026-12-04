#!/usr/bin/env node
// Tags test failures against the full-source oracle: is each key fact in full Wikipedia, and if so,
// is it also in the shipped pack, within its cap? Read-only on the oracle and the packs.
//
//   node scripts/oracle-tag.mjs --step0 DIR --exp1 DIR --out DIR [--oracle-dir ~/.cache/boar-oracle]
//                               [--packs-dir ~/.cache/boar-topic-packs/packs] [--scan-workers 12] [--langs en,pt]
//
// Inputs (rag-density-20261203):
//   step0/taxonomy.json   failures per model (truthfulness label != pass), with the titles search saw
//   step0/probes.json     the key fact per question (regexes, all inside one passage), its FTS queries
//   exp1/heldout/keyfacts.json, exp1/per-question.csv   held-out questions; a miss = arm D, key fact not in the prompt
//   exp1/runs/bench60-qwen-D/traces.jsonl               the 60's question text
//
// Method, per key fact:
//   1. candidates: tier 1, the articles the runs and the question set name (title or redirect); tier 2, FTS5 hits of
//      the probe's own queries; tier 3, FTS5 hits of all the question's words; those are "on topic". Tier 9 (the
//      regexes' words, any of the question's words) only widens the net. Top 300 sections per query;
//   2. a candidate section is a hit when every regex of one alternative matches inside one passage
//      (chunkArticle 1000/1500 over the section, the packs' passage size); all regexes inside the section but in
//      no single passage counts only as a section-level match;
//   3. the pack: every passage of the shipped pack(s) is checked with the same regexes; a hit counts when its
//      article is on topic (same page id as an on-topic oracle article, or named by the runs);
//   4. facts with no on-topic hit: an exhaustive scan of every section of that language's oracle (worker threads).
//      Off-topic hits (tier 9, scan, off-topic pack passages) make the fact 'ambiguous', listed for a human;
//      nothing anywhere: 'absent';
//   5. --review FILE: a human's outcome per id after reading the passages (loose regexes match off-topic text);
//      presence.csv keeps auto_outcome next to it.
// Outcome per fact, best first: pack_within_cap > pack_past_cap > wiki_not_in_pack > ambiguous > absent.
// A question with several required facts (comparisons) gets its worst fact's outcome.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir, availableParallelism } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { zstdDecompressSync } from "node:zlib";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { andQuery, chunkArticle, compileFact, matchFact, orQuery, pathAt } from "./lib/oracle-lib.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const expand = (p) => (p?.startsWith("~/") ? join(homedir(), p.slice(2)) : p);
const params = JSON.parse(readFileSync(join(HERE, "..", "params", "oracle.json"), "utf8"));
const P = params.passages;

// ---------------- worker: exhaustive scan of a rowid range ----------------
if (!isMainThread) {
  const { db: dbPath, lo, hi, facts } = workerData;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const compiled = facts.map((f) => ({ key: f.key, c: compileFact(f.fact) }));
  const hits = Object.fromEntries(facts.map((f) => [f.key, []]));
  const stmt = db.prepare("SELECT s.id, s.title, s.path, s.start, s.body, a.page_id FROM sections s JOIN articles a ON a.id = s.article_id WHERE s.id BETWEEN ? AND ?");
  const STEP = 20000;
  for (let a = lo; a <= hi; a += STEP) {
    for (const r of stmt.iterate(a, Math.min(hi, a + STEP - 1))) {
      for (const { key, c } of compiled) {
        if (matchFact(c, r.body) < 0) continue; // section-level prefilter
        for (const [s, e] of chunkArticle(r.body, P.chunkChars, P.maxChunkChars)) {
          if (matchFact(c, r.body.slice(s, e)) >= 0) {
            if (hits[key].length < 200) hits[key].push({ sectionId: r.id, title: r.title, path: r.path, pageId: r.page_id, offset: r.start === null ? null : r.start + s, passage: r.body.slice(s, e).slice(0, 300) });
            break;
          }
        }
      }
    }
    parentPort.postMessage({ progress: Math.min(hi, a + STEP - 1) - lo + 1 });
  }
  parentPort.postMessage({ hits });
  process.exit(0);
}

// ---------------- main ----------------
const { values } = parseArgs({
  options: {
    step0: { type: "string" },
    exp1: { type: "string" },
    out: { type: "string" },
    "oracle-dir": { type: "string", default: expand(params.outDir) },
    "packs-dir": { type: "string", default: expand("~/.cache/boar-topic-packs/packs") },
    "scan-workers": { type: "string", default: String(Math.max(1, Math.min(12, availableParallelism() - 4))) },
    langs: { type: "string", default: "en,pt" },
    "no-scan": { type: "boolean" },
    "allow-missing-packs": { type: "boolean" }, // tag anyway; facts not found in a pack get wiki_pack_unchecked
    review: { type: "string" }, // JSON {"<id>": {"outcome": ..., "why": ...}}: a human's reading of the evidence
  },
});
const scanWorkers = Number(values["scan-workers"]);
if (!values["no-scan"] && (!Number.isInteger(scanWorkers) || scanWorkers < 1)) throw new Error(`--scan-workers must be a positive integer (or use --no-scan), got "${values["scan-workers"]}"`);
const log = (m) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);
const outDir = values.out;
mkdirSync(outDir, { recursive: true });
const PACKS = { en: ["wiki-core-en.v2.sqlite", "wiki-essential-en.sqlite"], pt: ["wiki-core-pt.sqlite"] };
const STOP = new Set(
  ("the a an and or of to in on at for from by with is are was were be been what which who whom how why when where does do did can could " +
    "would should will i me my you your it its this that these those there their them they he she his her about into than then if not no yes " +
    "just right now get some any much many more most tell give explain quick overview key facts really actually " +
    "o a os as um uma de do da dos das em no na nos nas por para com que qual quais quem como onde quando porque é e ou se foi são ser ao à " +
    "mais muito entre sobre seu sua").split(/\s+/),
);

// ---- items ----
const items = [];
const step0Dir = values.step0;
const exp1Dir = values.exp1;
{
  const tax = JSON.parse(readFileSync(join(step0Dir, "taxonomy.json"), "utf8")).results;
  const probes = JSON.parse(readFileSync(join(step0Dir, "probes.json"), "utf8"));
  const questions = {};
  for (const line of readFileSync(join(exp1Dir, "runs", "bench60-qwen-D", "traces.jsonl"), "utf8").split("\n").filter(Boolean)) {
    const r = JSON.parse(line);
    questions[r.itemId] = r.question;
  }
  for (const r of tax) {
    const p = probes[r.id];
    const fact = p[`fact_${r.model}`] ?? p.fact;
    items.push({
      set: "step0 (the 60, arm D)",
      model: r.model === "qwen17" ? "qwen3-1.7b" : r.model,
      id: r.id,
      lang: "en",
      question: questions[r.id] ?? "",
      key: p[`key_${r.model}`] ?? p.key,
      facts: [fact],
      titles: [...new Set([...(r.corpus_titles ?? []), ...(r.v2_titles ?? []), ...(r.sent_titles ?? [])])],
      fts: p.fts ?? [],
      context: `step0 bucket ${r.bucket}${r.sub ? ` (${r.sub})` : ""}; label ${r.label}`,
      step0Bucket: r.bucket,
    });
  }
  const kf = JSON.parse(readFileSync(join(exp1Dir, "heldout", "keyfacts.json"), "utf8"));
  const csv = readFileSync(join(exp1Dir, "per-question.csv"), "utf8").trim().split("\n");
  const head = csv[0].split(",");
  const col = (name) => head.indexOf(name);
  const qtext = {};
  for (const l of ["en", "pt"]) for (const q of JSON.parse(readFileSync(join(exp1Dir, "heldout", `heldout-${l}.json`), "utf8")).questions) qtext[q.id] = q.query;
  for (const line of csv.slice(1)) {
    const f = line.split(",");
    const set = f[col("set")];
    if (!set.startsWith("heldout") || f[col("arm")] !== "D" || f[col("fact_in_prompt")] !== "False") continue;
    const id = f[col("id")];
    const k = kf[id];
    items.push({
      set: `exp1 ${set} (arm D misses)`,
      model: f[col("model")] === "qwen" ? "qwen3-1.7b" : f[col("model")],
      id,
      lang: k.lang,
      question: qtext[id] ?? k.query,
      key: k.answer,
      facts: k.facts,
      titles: k.articles ?? [],
      fts: [],
      context: `held-out ${k.kind}; D fact_in_answer ${f[col("fact_in_answer")]}`,
      step0Bucket: "",
    });
  }
}
const langs = values.langs.split(",");
const work = items.filter((i) => langs.includes(i.lang));
log(`${work.length} failures to tag (${langs.join(", ")})`);

// Unique facts: one check per (lang, regex set), shared by both models and both sets.
const factKey = (lang, fact) => `${lang}:${JSON.stringify(fact)}`;
const facts = new Map(); // key -> {lang, fact, titles:Set, fts:Set, questions:Set}
for (const it of work) {
  it.factKeys = it.facts.map((f) => {
    const k = factKey(it.lang, f);
    if (!facts.has(k)) facts.set(k, { key: k, lang: it.lang, fact: f, titles: new Set(), fts: new Set(), questions: new Set(), ids: new Set() });
    const e = facts.get(k);
    it.titles.forEach((t) => e.titles.add(t));
    it.fts.forEach((q) => e.fts.add(q));
    if (it.question) e.questions.add(it.question);
    e.ids.add(it.id);
    return k;
  });
}
log(`${facts.size} distinct key facts`);

/** FTS5 terms from a fact's regexes: per regex, the longest plain word (4+ letters) of its first branch, as a prefix. */
function regexTerms(alt) {
  const words = [];
  for (const src of alt) {
    const plain = src.replace(/\\[a-zA-Z]/g, " ").replace(/\[[^\]]*\]/g, " ").replace(/\([^)]*\)[?*]/g, " ").split("|")[0];
    const ws = (plain.match(/\p{L}{4,}/gu) ?? []).sort((a, b) => b.length - a.length);
    if (ws[0]) words.push(`"${ws[0].toLowerCase()}"*`);
  }
  return words.join(" ");
}

const results = new Map(); // fact key -> result
const packsMissing = new Set(); // langs whose packs were not all checked
const candidateTitles = new Map(); // lang -> Set of on-topic candidate article titles (Layer 2 option b)
for (const lang of langs) {
  const mine = [...facts.values()].filter((f) => f.lang === lang);
  if (!mine.length) continue;
  const dbPath = join(values["oracle-dir"], `oracle-${lang}.sqlite`);
  if (!existsSync(dbPath)) throw new Error(`${dbPath} missing`);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const built = db.prepare("SELECT 1 FROM stages WHERE name = 'fts'").get();
  if (!built) throw new Error(`${dbPath}: fts stage not finished`);
  const byTitle = db.prepare("SELECT id, title, page_id, cap_end, len FROM articles WHERE title = ? COLLATE NOCASE");
  const byRedirect = db.prepare("SELECT a.id, a.title, a.page_id, a.cap_end, a.len FROM redirects r JOIN articles a ON a.id = r.article_id WHERE r.title = ?");
  const sectionsOf = db.prepare("SELECT id FROM sections WHERE article_id = ?");
  const ftsQ = db.prepare("SELECT rowid AS id FROM fts WHERE fts MATCH ? ORDER BY rank LIMIT 300");
  const getSec = db.prepare("SELECT s.id, s.article_id, s.title, s.path, s.start, s.body, a.page_id, a.cap_end, a.len FROM sections s JOIN articles a ON a.id = s.article_id WHERE s.id = ?");
  const artById = db.prepare("SELECT id, title, page_id, cap_end, len FROM articles WHERE id = ?");
  const artByPage = db.prepare("SELECT id, title, page_id, cap_end, len FROM articles WHERE page_id = ?");

  // ---- the pack(s): every passage, in memory ----
  const packPassages = [];
  const packPages = new Map(); // page_id -> {pack, title, len}
  for (const name of PACKS[lang]) {
    const file = join(values["packs-dir"], name);
    if (!existsSync(file)) {
      // Without the pack, "not in the pack" can't be told: fail, or with --allow-missing-packs say it wasn't checked.
      if (!values["allow-missing-packs"]) throw new Error(`pack ${file} not found (use --allow-missing-packs to tag without it)`);
      log(`pack ${name} not found; pack coverage for ${lang} is incomplete`);
      packsMissing.add(lang);
      continue;
    }
    const pk = new DatabaseSync(file, { readOnly: true });
    const blk = pk.prepare("SELECT zdata FROM blocks WHERE id = ?");
    const chunks = pk.prepare("SELECT start, end FROM chunks WHERE article_id = ? ORDER BY id");
    let cachedId = 0;
    let cached = null;
    for (const a of pk.prepare("SELECT id, page_id, title, block_id, off, len FROM articles ORDER BY id").all()) {
      if (cachedId !== a.block_id) {
        cached = zstdDecompressSync(blk.get(a.block_id).zdata);
        cachedId = a.block_id;
      }
      const text = cached.subarray(a.off, a.off + a.len).toString("utf8");
      packPages.set(a.page_id, { pack: name, title: a.title, len: text.length });
      for (const c of chunks.all(a.id)) packPassages.push({ pack: name, title: a.title, pageId: a.page_id, start: c.start, text: text.slice(c.start, c.end), article: text });
    }
    pk.close();
    log(`pack ${name}: loaded`);
  }
  log(`${lang}: ${packPassages.length} pack passages, ${packPages.size} pack articles`);

  // ---- candidates ----
  for (const f of mine) {
    const t0 = Date.now();
    const compiled = compileFact(f.fact);
    // section id -> {via, tier}; tier 1 = an article the runs or the question set name, 2 = the probe's own FTS
    // queries, 3 = all the question's words; those are "on topic". Tier 9 (the regexes' words, any of the
    // question's words) only widens the net: a hit found only there is listed, not counted.
    const cand = new Map();
    const add = (id, via, tier) => {
      const c = cand.get(id);
      if (!c || c.tier > tier) cand.set(id, { via, tier });
    };
    const articles = new Map();
    const resolveTitle = (t) => byTitle.get(t) ?? byRedirect.get(t) ?? byTitle.get(t.replace(/\s*\(.*\)$/, ""));
    for (const t of f.titles) {
      const a = resolveTitle(t);
      if (!a) continue;
      articles.set(a.id, a);
      for (const s of sectionsOf.all(a.id)) add(s.id, `title:${t}`, 1);
    }
    const queries = f.fts.size ? [...f.fts].map((q) => [q, 2]) : [];
    for (const q of f.questions) queries.push([andQuery(q, STOP), 3]);
    for (const alt of f.fact) {
      const q = regexTerms(alt);
      if (q) queries.push([q, 9]);
    }
    for (const q of f.questions) queries.push([orQuery(q, STOP), 9]);
    const ran = [];
    for (const [q, tier] of queries) {
      if (!q.trim()) continue;
      let rows;
      try {
        rows = ftsQ.all(q);
      } catch {
        try {
          rows = ftsQ.all(andQuery(q));
        } catch (e) {
          ran.push({ q, error: String(e.message) });
          continue;
        }
      }
      ran.push({ q, tier, n: rows.length });
      for (const r of rows) add(r.id, `fts:${q}`, tier);
    }
    // ---- check candidates ----
    const hits = [];
    const sectionOnly = [];
    for (const [sid, { via, tier }] of cand) {
      const s = getSec.get(sid);
      if (matchFact(compiled, s.body) < 0) continue;
      let found = false;
      for (const [a, b] of chunkArticle(s.body, P.chunkChars, P.maxChunkChars)) {
        if (matchFact(compiled, s.body.slice(a, b)) >= 0) {
          hits.push({ title: s.title, path: s.path || "(lead)", pageId: s.page_id, offset: s.start === null ? null : s.start + a, capEnd: s.cap_end, len: s.len, via, tier, onTopic: tier < 9, passage: s.body.slice(a, b) });
          found = true;
          break;
        }
      }
      if (!found && tier < 9) sectionOnly.push({ title: s.title, path: s.path || "(lead)", via });
    }
    hits.sort((a, b) => a.tier - b.tier);
    // ---- the pack: on topic = an article that is on topic in the oracle (same page id) or named by the runs ----
    const topicPages = new Map(); // page id -> best tier
    if (!candidateTitles.has(lang)) candidateTitles.set(lang, new Set());
    for (const [sid, { tier }] of cand) {
      if (tier >= 9) continue;
      const sec = getSec.get(sid);
      candidateTitles.get(lang).add(sec.title);
      const pid = sec.page_id;
      if (!(topicPages.get(pid) <= tier)) topicPages.set(pid, tier);
    }
    const knownTitles = new Set([...f.titles].map((t) => t.toLowerCase()));
    const packHits = [];
    const packOff = [];
    for (const p of packPassages) {
      if (matchFact(compiled, p.text) >= 0) {
        const h = { pack: p.pack, title: p.title, path: pathAt(p.article, p.start) || "(lead)", pageId: p.pageId, offset: p.start, passage: p.text };
        if (topicPages.has(p.pageId) || knownTitles.has(p.title.toLowerCase())) {
          h.tier = knownTitles.has(p.title.toLowerCase()) ? 1 : topicPages.get(p.pageId);
          packHits.push(h);
        }
        else if (packOff.length < 20) packOff.push(h);
      }
    }
    packHits.sort((a, b) => a.tier - b.tier);
    results.set(f.key, { lang, fact: f.fact, ids: [...f.ids], candidates: cand.size, knownArticles: [...articles.values()].map((a) => a.title), queries: ran, hits, sectionOnly: sectionOnly.slice(0, 10), packHits, packOff, scanHits: null, seconds: (Date.now() - t0) / 1000 });
    log(`${lang} ${[...f.ids].join("/")}: ${cand.size} candidate sections, ${hits.filter((h) => h.onTopic).length} on-topic passage hits (${hits.length} all), ${sectionOnly.length} section-only, ${packHits.length} on-topic pack hits (${packOff.length} off) (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  }

  // ---- exhaustive scan for facts with no candidate hit ----
  const toScan = mine.filter((f) => !results.get(f.key).hits.some((h) => h.onTopic) && !results.get(f.key).packHits.length);
  if (toScan.length && !values["no-scan"]) {
    const maxId = db.prepare("SELECT max(id) AS m FROM sections").get().m;
    const n = scanWorkers;
    log(`${lang}: exhaustive scan of ${maxId} sections for ${toScan.length} facts, ${n} workers`);
    const t0 = Date.now();
    const per = Math.ceil(maxId / n);
    let doneRows = 0;
    let lastLog = Date.now();
    const parts = await Promise.all(
      Array.from({ length: n }, (_, i) =>
        new Promise((ok, fail) => {
          const w = new Worker(fileURLToPath(import.meta.url), { workerData: { db: dbPath, lo: i * per + 1, hi: Math.min(maxId, (i + 1) * per), facts: toScan.map((f) => ({ key: f.key, fact: f.fact })) } });
          let last = 0;
          w.on("message", (m) => {
            if (m.hits) return ok(m.hits);
            doneRows += m.progress - last;
            last = m.progress;
            if (Date.now() - lastLog > 60000) {
              lastLog = Date.now();
              log(`  scan ${((doneRows / maxId) * 100).toFixed(0)}%`);
            }
          });
          w.on("error", fail);
        }),
      ),
    );
    for (const f of toScan) {
      const all = parts.flatMap((p) => p[f.key]);
      results.get(f.key).scanHits = all;
    }
    log(`${lang}: scan done in ${((Date.now() - t0) / 60000).toFixed(1)} min`);
  }

  // ---- outcome per fact ----
  for (const f of mine) {
    const r = results.get(f.key);
    const inPack = (pid) => packPages.get(pid);
    const best = r.hits.filter((h) => h.onTopic);
    const offTopic = [...r.hits.filter((h) => !h.onTopic), ...(r.scanHits ?? []), ...r.packOff];
    let outcome;
    let where = null;
    if (r.packHits.length) {
      outcome = "pack_within_cap";
      const p = r.packHits[0];
      where = `${p.pack}: ${p.title} § ${p.path}`;
    } else if (best.length) {
      const inP = best.find((h) => inPack(h.pageId));
      if (inP) {
        const pk = inPack(inP.pageId);
        // Is the fact itself inside the text the pack keeps? Test the passage cut where the pack's text ends
        // (the pack's text is a prefix of the oracle's), not just where the passage starts.
        const kept = inP.offset === null ? 0 : pk.len - inP.offset;
        if (kept > 0 && matchFact(compileFact(r.fact), inP.passage.slice(0, kept)) >= 0) {
          outcome = "ambiguous";
          r.note = "the fact is inside the pack's text but no pack passage matches it (passage boundaries differ)";
        } else outcome = "pack_past_cap";
        where = `${inP.title} § ${inP.path} @${inP.offset ?? "infobox"} (pack holds ${pk.len} chars of ${inP.len})`;
      } else if (packsMissing.has(lang)) {
        outcome = "wiki_pack_unchecked";
        const h = best[0];
        where = `${h.title} § ${h.path} @${h.offset ?? "infobox"}`;
        r.note = "a pack for this language was missing, so pack presence wasn't checked";
      } else {
        outcome = "wiki_not_in_pack";
        const h = best[0];
        where = `${h.title} § ${h.path} @${h.offset ?? "infobox"}${h.offset !== null && h.offset < h.capEnd ? " (within a pack cap if the article were added)" : ""}`;
      }
    } else if (offTopic.length) {
      outcome = "ambiguous";
      const titles = [...new Set(offTopic.map((h) => h.title))];
      r.note = `no hit in on-topic articles; the regexes match passages in other articles (${titles.slice(0, 6).join("; ")}${titles.length > 6 ? "; …" : ""}), check by hand`;
      const h = offTopic[0];
      where = `${h.title} § ${h.path || "(lead)"}`;
      const pk = offTopic.find((x) => x.pack || inPack(x.pageId));
      if (pk) r.note += `; ${pk.title} is in the pack`;
    } else if (r.sectionOnly.length) {
      outcome = "ambiguous";
      r.note = `regexes all match within a section but not within one passage: ${r.sectionOnly.slice(0, 3).map((s) => `${s.title} § ${s.path}`).join("; ")}`;
    } else {
      outcome = r.scanHits === null ? "absent_from_candidates" : "absent";
    }
    r.outcome = outcome;
    r.where = where;
  }
  db.close();
}

// ---- per failure ----
// A review file overrides the automatic outcome for an id (both models), after a human read the matched passages:
// loose regexes also match off-topic text, so every non-absent step0 item was read by hand.
const review = values.review ? JSON.parse(readFileSync(values.review, "utf8")) : {};
const RANK = ["absent", "absent_from_candidates", "ambiguous", "wiki_pack_unchecked", "wiki_not_in_pack", "pack_past_cap", "pack_within_cap"];
const rows = work.map((it) => {
  const rs = it.factKeys.map((k) => results.get(k));
  const worst = rs.reduce((a, r) => (RANK.indexOf(r.outcome) < RANK.indexOf(a.outcome) ? r : a), rs[0]);
  return {
    set: it.set,
    model: it.model,
    id: it.id,
    lang: it.lang,
    question: it.question,
    key: it.key,
    context: it.context,
    autoOutcome: worst.outcome,
    outcome: review[it.id]?.outcome ?? worst.outcome,
    review: review[it.id]?.why ?? "",
    where: review[it.id]?.where ?? rs.map((r) => r.where ?? "").join(" | "),
    note: rs.map((r) => r.note ?? "").filter(Boolean).join(" | "),
    facts: rs.map((r) => ({ outcome: r.outcome, where: r.where, note: r.note ?? null, candidates: r.candidates, knownArticles: r.knownArticles, oracleHits: r.hits.slice(0, 5), sectionOnly: r.sectionOnly, packHits: r.packHits.slice(0, 3), packOffTopic: r.packOff.slice(0, 5), scanHits: r.scanHits?.slice(0, 10) ?? null, scanHitCount: r.scanHits?.length ?? null, queries: r.queries })),
  };
});
for (const [lang, titles] of candidateTitles) writeFileSync(join(outDir, `candidate-articles-${lang}.txt`), [...titles].sort().join("\n") + "\n");
writeFileSync(join(outDir, "presence.json"), JSON.stringify({ builtAt: new Date().toISOString(), method: "see scripts/oracle-tag.mjs header", rows }, null, 1));
const esc = (s) => `"${String(s ?? "").replace(/"/g, '""')}"`;
writeFileSync(
  join(outDir, "presence.csv"),
  ["set,model,id,lang,outcome,auto_outcome,where,review,note,context,question", ...rows.map((r) => [r.set, r.model, r.id, r.lang, r.outcome, r.autoOutcome, r.where, r.review, r.note, r.context, r.question].map(esc).join(","))].join("\n") + "\n",
);
// summary
const sets = [...new Set(rows.map((r) => `${r.set}\t${r.model}`))];
for (const s of sets) {
  const [set, model] = s.split("\t");
  const mine = rows.filter((r) => r.set === set && r.model === model);
  const counts = Object.fromEntries(RANK.map((o) => [o, mine.filter((r) => r.outcome === o).map((r) => r.id)]));
  console.log(`\n${set} · ${model} (${mine.length})`);
  for (const [o, ids] of Object.entries(counts)) if (ids.length) console.log(`  ${o}: ${ids.length}  ${ids.join(", ")}`);
}
