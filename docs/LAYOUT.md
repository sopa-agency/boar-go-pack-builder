# Repository layout

| Path | What | In git? |
|---|---|---|
| `scripts/` | ingest + build CLI (`oracle-build.mjs`, `oracle-tag.mjs`, the Layer 2 sizing scripts; later `build-wiki-pack.*`) | yes |
| `gopack/` | BOAR Go Pack, the terminal wizard over `scripts/build-wiki-pack.mjs` (`make start`) | yes |
| `examples/` | Go Pack build configs (`make build CONFIG=…`) | yes |
| `scripts/lib/` | shared text code (`wiki-pack-lib.mjs`, `strip.mjs`, `oracle-lib.mjs`) | yes |
| `schema/`  | pack + catalog schema | yes |
| `params/`  | cap / chunking params (BASE 5500 / 12K / uncapped), per-pack configs (`oracle.json`), naming (`naming.json`), Go Pack defaults (`gopack.json`) | yes |
| `docs/`    | `PLAN.md` (oracle layers, depth experiment, roadmap), `ORACLE.md` (build and internals), `NAMING.md`, this file | yes |
| `corpora/` | source dumps + working data (tens of GB) | **no, gitignored** |
| `dist/`    | built `.sqlite` + `catalog.json` | **no, gitignored**; local output, to the phone over USB |

## Principles

- **Own our chunking and capping.** The character cap is a parameter, not a hardcoded
  constant; chunking is heading-aware. This is what lets us test deeper packs and, later,
  pageview-weighted budgeting.
- **Corpora and outputs never enter git.** The repo holds the builder, not the content.
- **No network in the output.** Packs are content + index only; the app imports them by
  file, never over the wire.
- **The builder publishes nothing.** Output stays in `dist/` and goes to the phone over
  USB. Only the official BOAR packs go to BOAR's Hugging Face repo, a maintainer-gated team
  step; nothing is pushed here without the maintainer's say-so.
