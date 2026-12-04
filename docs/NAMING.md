# Pack naming convention

Every pack filename encodes its build facts, LLM-model style (like
`granite-embedding-97m-multilingual-r2`). Read the name, know the pack.

## Schema

```
<corpus>-<scope>-<lang>-<depth>-<embed>[-<ver>].sqlite
```

Separator: **hyphen** (`-`). Fields in this order, all lowercase.

| Field | Meaning | Values |
|---|---|---|
| `corpus` | where the content is from | `wiki`, `factbook`, `wikisource`, `law`, `mixed` |
| `scope` | which slice | `vital4`, `vital5`, `all` (whole corpus), `core`; or a topic slug: `history`, `geography`, `arts`, `nature`, `business`, `sports`, `home-diy`, `farming`, `school`, `survival`, `food`, `vida-pratica`, `lusophone` |
| `lang` | language | `en`, `pt`, `multi` |
| `depth` | per-article char budget | `<N>c` char cap (e.g. `5500c`, `12kc`) or `full` (uncapped) |
| `embed` | search model | `r2` (granite-embedding-97m-multilingual-r2), `bge` (bge-small) |
| `ver` | schema/format, optional | `fmt2` |

## Examples (current packs → convention)

| Pack | Name |
|---|---|
| Vital 5 EN core, 5,500-char cap, r2 (`wiki-core-en.v2.sqlite` today) | `wiki-vital5-en-5500c-r2.sqlite` |
| History EN topic pack | `wiki-history-en-5500c-r2.sqlite` |
| Lusophone law pack, uncapped | `law-lusophone-pt-full-r2.sqlite` |
| Full PT Wikipedia oracle (all ~1.1M, uncapped) | `wiki-all-pt-full-r2.sqlite` |
| Full EN Wikipedia oracle (all ~6.9M, uncapped) | `wiki-all-en-full-r2.sqlite` |
| Depth experiment, 12k arm | `wiki-vital5-en-12kc-r2.sqlite` |

## Rules

- The name is the source of truth for scope and depth. A `vital5` + `5500c` pack is the
  ~50k selected, capped pack that ships; an `all` + `full` pack is the whole uncapped
  corpus (oracle, desktop only).
- `depth` is the effective per-article character budget the builder applied, not the raw
  Wikipedia length.
- A pack loads only if its `embed` matches the running search model (the catalog still
  carries `embeddingModelSha256`; the name is the human-readable echo of it).
- `catalog.json` ids and the Hugging Face dataset paths use these same names.
- Machine-readable field list and enums: `params/naming.json`.
