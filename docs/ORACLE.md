# Full-source oracle

What it is for and its layers: [PLAN.md](PLAN.md). How to build it and how it works:

## Layer 1: build and internals

All of English and Portuguese Wikipedia (FineWiki parquet, Enterprise HTML dumps of August 2025, the
same shards the v2 packs were built from), uncapped, one row per section, in one SQLite FTS5 file per
language. Output goes to `~/.cache/boar-oracle/` (`params/oracle.json` → `outDir`), never to git.

```bash
ln -s /path/to/a/node_modules node_modules   # or: npm install (hyparquet, hyparquet-compressors)
node scripts/oracle-build.mjs --lang pt      # ~3 min, 8 GB
node scripts/oracle-build.mjs --lang en      # see the build log for time and size
scripts/build-oracle-all.sh                   # both, niced, logs in ~/.cache/boar-oracle/logs/
node scripts/oracle-tag.mjs --step0 DIR --exp1 DIR --out DIR   # tag test failures (read-only)
node --test test/*.mjs                        # unit tests of the section split
```

Needs Node >= 22.15 (`node:sqlite` with FTS5, `node:zlib` zstd, `fs.globSync`).

**Same text as the packs.** `oracle-lib.mjs` `articleText()` builds an article exactly as boar-app's
`scripts/build-wiki-pack.mjs` does (`# Title`, the infobox "Key facts" paragraph capped at 800 chars,
the body without its own title), only with `capChars` 0. A pack article's text is a prefix of the
oracle's, so offsets line up: `articles.cap_end` is where a pack capped at `packCap` (5,500 EN, 6,000
PT) stops. If the infobox has more than 800 chars of facts, all of them (long values too) are kept as an
extra section `(infobox, all facts)` with no offsets. (The oracles built on 3 Dec 2026 predate the
long-value fix: their extra section drops values of 200+ chars, as the packs do.)

**Sections.** One row per heading: the text under it up to the next heading of any level. `path` is
the heading names in force without the title (`History > Early years`), `''` for the lead, the rule
of `sectionsAt()` in build-wiki-pack.mjs. `start`/`end` are UTF-16 offsets into the article text.

**Index.** `fts(title, path, body)` is external-content over `sections`, `detail=full`, with the
packs' tokenizers (EN `porter unicode61 remove_diacritics 2`, PT `unicode61 remove_diacritics 2`,
from the packs' `meta.tokenizer`). Tables are indexed too (the packs leave table chunks out of FTS).
`redirects(title, article_id)` comes from `<wiki>-latest-redirect.sql.gz` and the multistream index
(the parquet has no redirects).

**Resumable.** Stages `parts` (one SQLite per shard, parallel, written to `.tmp` then renamed), `merge`
(one transaction per part, recorded in `parts_done`; each part is deleted once merged), `redirects`,
`fts` (`rebuild` + `optimize`). Re-running skips finished stages and parts. The build's identity (text,
section, passage, index and language parameters, `--limit`, the shard list) is stored in `meta.identity`;
a run with another identity refuses to reuse the database, and work files live under
`work/<output>-<identity hash>/`, so a test build never feeds a real one. A configured redirect dump
that is missing, or a `bzcat` that fails, stops the build without marking the stage done.

**Tagging** (`oracle-tag.mjs`): for each failed test question, every key fact (regexes that must all
match inside one passage, `chunkArticle` 1000/1500) is looked for in on-topic candidate sections (tier
1: articles the runs or the question set name; tier 2: FTS hits of the probe's own queries; tier 3: FTS
hits of all the question's words), in the shipped packs' passages of on-topic articles, and, when
nothing on topic matches, by an exhaustive scan of every section (worker threads, about 30 s for all of
English). Off-topic matches (wider FTS queries, the scan) only make a fact `ambiguous`.
Outcomes: `pack_within_cap`, `pack_past_cap` (the article is in the pack, the matched text is past the
pack's text), `wiki_not_in_pack`, `ambiguous`, `absent`; `wiki_pack_unchecked` only with
`--allow-missing-packs` (a missing pack otherwise stops the run). The probes' regexes are loose, so
`--review FILE` applies a human's reading of the passages; `presence.csv` keeps `auto_outcome` beside
it. The run also writes `candidate-articles-<lang>.txt` (the on-topic articles, for Layer 2 option b).

**FineWiki is not all of Wikipedia.** 640 of the 49,798 English Vital-5 selection (1.3%; e.g. Nile
crocodile, Alligator, Apatosaurus) are missing from the August 2025 shards, so from the oracle and the
v2 packs alike. `absent` means absent from FineWiki.

**Names.** Layer 1 writes work names, `oracle-en.sqlite` and `oracle-pt.sqlite` (sections + FTS, no
vectors). Under the pack naming convention (`docs/NAMING.md`, `params/naming.json`) they become
`wiki-all-en-full-r2.sqlite` and `wiki-all-pt-full-r2.sqlite` once Layer 2 adds the r2 vectors; the
name is stored in `meta.conventionName`, and `--out-name convention` makes the builder write it directly
(fields from `params/oracle.json` → `naming`, depth from `text.capChars`: 0 → `full`).

**Corpus source (for a backup or a rebuild).** Hugging Face dataset `HuggingFaceFW/finewiki`
(Wikimedia Enterprise HTML dumps of August 2025): `data/enwiki/000_00000.parquet` … `000_00014.parquet`
(15 shards, 6,614,655 rows) and `data/ptwiki/000_00000.parquet` … `000_00002.parquet` (3 shards,
1,135,383 rows), kept locally as `~/.cache/boar-topic-packs/finewiki/<wiki>-000_000NN.parquet`. Only the
columns `page_id`, `title`, `text`, `infoboxes` are read (the local copies hold just those byte ranges).
Redirects: `enwiki-latest-redirect.sql.gz` / `ptwiki-latest-redirect.sql.gz` with the
`*-pages-articles-multistream-index.txt.bz2` of the same dumps (`~/.cache/boar-topic-packs/dumps/`).

**Layer 2 sizing.** `scripts/layer2-estimate.mjs` (passage count from a 1% section sample, CPU throughput
through llama-embedding) and `scripts/layer2-gpu-bench.mjs` (a timed sample through a CUDA llama-server it
starts on its own port, 18290 by default, and stops). Neither embeds a whole language.

`scripts/lib/wiki-pack-lib.mjs` and `strip.mjs` are copies from boar-app's `scripts/lib/` (branch
`feat/topic-packs-build`, commits 56572e44 and de59a9f0), unchanged, so the oracle uses the packs' own
infobox, capping, chunking and redirect parsing.
