# NormalForm (nf)

`nf` is one command that runs SQL on a configured database and prints the rows, so that an agent can use it from its shell. [docs/DESIGN.md](docs/DESIGN.md) explains why it is this small; keep it that way, and push back on features that a shell pipeline could do instead.

## Layout

| Path | What it holds |
|---|---|
| `src/main.ts` | The command, its options and `--help`, which is everything an agent is told about `nf` |
| `src/config.ts` | Finding and reading `nf.yaml`, `${VAR}` interpolation and `.env` |
| `src/drivers.ts` | The `postgres`, `db2i` and `command` drivers |
| `src/format.ts` | TSV, CSV, JSON and NDJSON output, and the row objects that JSON output and the client share |
| `src/log.ts`, `src/learn.ts`, `src/model.ts` | The query log, `nf learn` and the log processor, and the SQLite graph with `nf about` and `nf path`. [docs/source-model.md](docs/source-model.md) explains them |
| `src/sdk.ts` | The TypeScript client, the package's export. It reuses the config, drivers and row objects above, so it cannot drift from the command |
| `test/unit/`, `test/pg/` | Tests that need nothing running, and tests of the built command against the compose PostgreSQL |
| `examples/` | `nf.yaml` for the sample shop, its seed, and `scripts/`, example bash scripts |
| `skills/nf/` | The thin agent skill. Like `--help`, it states facts and gives no workflow |
| `eval/harness/`, `eval/lib/`, `bench/lib/` | The harness evaluation, restored from `main`: a Haiku coding agent answers the same tasks through this `nf`, `main`'s `nf` and Postgres MCP Pro. Its README says how to run it; results go to `eval/results/` |

## Checks

```bash
npm run typecheck && npm run lint && npm test
node scripts/test-db.mjs shop_<you> && npm run build && NF_PGDATABASE=shop_<you> npm run test:pg
```

`test:pg` runs the built `dist/`, so build first. Each session uses its own seeded database so parallel runs do not share rows.

## Rules

- Never read, print or commit `.env`. Stage files by explicit path, never `git add -A`.
- Read-only must be enforced by the database or its driver, never by parsing SQL.
- `--help` is the agent's whole interface: it states facts and gives no advice. Measure its words when you change it.
- Every change reaches `main` through a pull request whose CI is green, landed with `scripts/land.sh <number>`. No attribution lines in commits.
- User docs change with the behaviour they describe: `README.md`, `docs/databases.md`, `docs/scripts.md`, `docs/reference.md`, `docs/security.md`, and `docs/DESIGN.md` for design changes.
