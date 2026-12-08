# Contributing to NormalForm

## What you need

- Node.js 22.18 or later
- Podman or Docker with the compose plugin, for the PostgreSQL tests

## Build and check

Install, build, and run the checks that need nothing running:

```bash
npm ci && npm run build
npm run typecheck && npm run lint && npm test
```

## PostgreSQL tests

The PostgreSQL tests run the built `nf` against the compose container. Start it, give yourself a seeded database of your own so parallel runs don't share rows, and run the tests:

```bash
npm run db:up
node scripts/test-db.mjs shop_you && NF_PGDATABASE=shop_you npm run test:pg
```

The container listens on `127.0.0.1:54329`. `test:pg` runs `dist/`, so build first.

## Before you open a pull request

- A change to what `nf` does also changes the page that describes it: [README.md](README.md) or a page in [docs/](docs/).
- A change to `nf --help` reports the help's new word count in the pull request, because the help is everything an agent reads. It is 348 words now.

## Where to look

- [CLAUDE.md](CLAUDE.md) maps the source files and lists the repository's rules.
- [docs/DESIGN.md](docs/DESIGN.md) explains why `nf` is this small.
