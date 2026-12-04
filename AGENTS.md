# Agent guide: boar-pack-builder

Reproducible desktop builder for BOAR knowledge packs. See `README.md` for layout and
`docs/PLAN.md` for the roadmap.

## Hard rules

- **Corpora and built packs never enter git.** They are data (tens of GB). Keep them in
  `corpora/` and `dist/` (both gitignored). The repo holds the builder, not the content.
- **Own our chunking and capping.** The character cap is a parameter in `params/`, not a
  constant in code; chunking is heading-aware.
- **No network in pack output.** Packs are content + index only; the app imports by file.
- **Publishing is maintainer-gated.** Do not push to this repo or upload to Hugging Face
  without the maintainer's explicit say-so.
- **Record build parameters.** Every pack's cap, chunking and index settings live in
  `params/` and are part of the commit that built it, so a pack is reproducible from git.

## boar-app boundary

`boar-app` is mobile-runtime only and consumes the output `.sqlite` + `catalog.json`. Pack
*building* happens here, never in the app repo.
