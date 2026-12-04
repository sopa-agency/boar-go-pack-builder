# Plan

## Why this repo exists

This repo makes pack generation reproducible and version-controlled. Corpora and built
packs stay out of git (data, not code).

## First module: the full-source oracle (desktop test only)

Goal: separate three failure modes that every capped-pack test conflates —

1. **Data deficit** — the fact is not in our corpus at all.
2. **Search deficit** — the fact is in the corpus, but retrieval missed it.
3. **Model deficit** — the fact was in the prompt, but the model didn't use it.

Without an uncapped, full-text benchmark we can't tell these apart.

### Layer 1 — Presence oracle (cheap, both languages, no GPU) — FIRST

- Full text of **all English (~6.9M articles)** and **all Portuguese (~1.1M)** Wikipedia
  into SQLite FTS5, one row per article/section, **uncapped**.
- For every benchmark failure, answer: *is the key fact present anywhere in full
  Wikipedia?* Tag each failure **in-corpus** or **not-in-corpus**.
- Immediately isolates how many of our benchmark failures are true domain gaps vs.
  truncation losses.

### Layer 2 — Full search oracle (expensive)

- **PT:** build the complete uncapped Portuguese pack with FTS5 + int8 vectors. ~1.1M
  articles — feasible on the desktop GPU. First 100%-complete search oracle.
- **EN:** don't block on a 100+ GB full-EN embedding run. Embed the full articles for the
  top candidate hits returned by FTS5 across the benchmark questions — exact retrieval
  ceiling for the eval suite now, with the full 6.9M embed as a background job later.

### Outcome labels

- *Missing from oracle* → we need domain-specific packs.
- *In oracle, missed by search* → tune retrieval (heading paths, alias expansion, pool depth).
- *In context, missed by model* → tune prompt structure / evidence anchoring.

## Pack-depth experiment (rides on the oracle)

Three arms on the held-out benchmark, equal-token control, judge gated on maintainer:

- **BASE** — 5,500-char cap (today's shipped packs).
- **12K** — 12,000-char cap.
- **FULL** — uncapped (the oracle).

Metrics: Fact Recovery Count and Download Delta. Measures what deeper packs buy and what
they cost in download size, before we decide what to ship.

Follow-up: **pageview-weighted budgeting** — give high-traffic Wikipedia Vital Articles a
deeper cap than the long tail. Only after the depth numbers land.

## Builder roadmap (after the oracle proves the ingest/index path)

The oracle's ingest + FTS5 + int8 vector path is the same code that will emit shippable
packs. Reuse it to:

- parameterized character caps and heading-aware section chunking;
- build-time metadata: alias tables, redirect mapping, hypothetical-question keys;
- a single CLI: ingest corpus → build `.sqlite` → verify SHA-256 → update `catalog.json`;
- for the official BOAR packs only: a maintainer-gated upload to BOAR's Hugging Face repo
  (personal packs stay local and go to the phone over USB).

## Hard rules

- Own our chunking/capping: the cap is a parameter, chunking is heading-aware.
- Corpora and built packs are gitignored.
- No network in the output; packs import by file.
- Nothing pushed here or uploaded to Hugging Face without the maintainer's word.
