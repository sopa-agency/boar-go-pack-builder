# boar-pack-builder

**Build the offline library behind BOAR.**

BOAR answers questions on a phone with no network, citing its sources. Those sources are
knowledge packs: one SQLite file each, with the articles, a keyword index and the vectors
for meaning search. boar-pack-builder turns a whole encyclopedia into those packs on a
desktop, the same way every time.

## What it does

- **Whole Wikipedia**, English and Portuguese
- **Any depth**, from phone-sized to whole articles
- **Sections**, split at headings
- **Keyword search** the phone can run
- **Meaning search** with BOAR's search model
- **Resumable builds**
- **Names that tell what's inside**
- **A full-source oracle** to find why an answer failed
- **BOAR Go Pack**, a terminal wizard that builds your own pack

## Status

Working today: the full-text oracle for English and Portuguese (every section, FTS5,
redirects), the failure tagger, and timed embedding samples. Next: meaning vectors for all
of Portuguese, then building the shipped packs from here. See [PLAN.md](docs/PLAN.md).

## Quick start

```bash
npm install                                  # Node >= 22.15
node scripts/oracle-build.mjs --lang pt      # all of Portuguese Wikipedia: ~3 min, 8 GB
node scripts/oracle-build.mjs --lang en      # all of English Wikipedia: ~30 min, 66 GB
```

## BOAR Go Pack

*Pack for off-grid.* Build your own Wikipedia pack from the terminal.

```bash
make setup      # Node, npm install, adb (installed if missing), phone steps
make start      # pick scope, language, depth; it names and builds the pack
```

- **Whole plan up front**, every stage and its state
- **ETA from your last run** on this machine
- **Same build from a file**: `make build CONFIG=pack.json`
- **Coming soon**: documents, audiobooks, media, write→usb, export to your own Hugging Face account

Details: [GOPACK.md](docs/GOPACK.md).

## Docs

- [GOPACK.md](docs/GOPACK.md): the Go Pack wizard, its build config, inputs and output
- [ORACLE.md](docs/ORACLE.md): building the oracle, its sections, index, tagging and corpus source
- [PLAN.md](docs/PLAN.md): the oracle's layers, the depth experiment, the roadmap
- [NAMING.md](docs/NAMING.md): pack file names
- [LAYOUT.md](docs/LAYOUT.md): the repository's folders and principles

## Where packs go

The builder publishes nothing. A pack lands in `dist/` on your computer and goes to your
phone over USB. Packs are never committed here.

- **Official BOAR packs** (the cores and the topic packs): the BOAR team uploads them to
  its Hugging Face repo, `BOAR-App/boar-knowledge-packs`, by hand, maintainer-gated.
- **Sharing your own packs on Hugging Face** (coming soon): to your own account, with the
  Hugging Face CLI (`hf upload`) and your credentials, never to BOAR's repo.
