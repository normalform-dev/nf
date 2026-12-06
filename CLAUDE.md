# Normal Form (nf)

An agent writes one TypeScript script per question; `nf` runs it in a QuickJS sandbox, checks every database call at the bridge, and prints one JSON envelope with the result and its evidence. The plan is [docs/ROADMAP.md](docs/ROADMAP.md); progress and decisions go in [docs/V1-LOG.md](docs/V1-LOG.md).

## Layout

| Path | What it holds |
|---|---|
| `spec/` | The contracts: `script.d.ts` (what a script sees), `adapter.d.ts` (what a database implements), `envelope.schema.json` (what `nf` prints), `card.schema.json` (an adapter's dialect card), `bridge.schema.json` (every message between the script's prelude and the host) and `note.schema.json` (a field note) |
| `src/runtime/` | Sandbox, bridge (`run.ts`), budgets, journal, errors and exit codes (`errors.ts`) |
| `src/adapters/postgres/` | The PostgreSQL adapter, level 3 |
| `src/cli/` | The `nf` command and `nf.yaml` loading |
| `src/adapters/toolbox/`, `toolbox/sidecar/` | `type: toolbox` sources: the adapter that starts the Go sidecar, and the sidecar, which serves an MCP Toolbox source over MCP. To serve another database through it, follow `docs/design/toolbox-new-engine.md` |
| `src/conformance/` | The conformance kit, `runConformance()`, and its oracle; `nf adapter test` runs it |
| `packages/adapter-kit/`, `examples/connectors/` | The kit a custom connector is built with, and an example connector over SQLite |
| `bench/` | The benchmark harness; its README says how to load the data and run it |
| `test/unit/` | Tests that need nothing running; `fake.ts` is a scriptable adapter |
| `test/pg/` | Integration tests against a real PostgreSQL |
| `docs/guides/` | The task guides of the user docs, each taking one task on the sample shop; `docs/README.md` indexes every user-facing page |
| `skills/` | The agent skill `skills/normalform/`, which a coding agent installs to learn how to use `nf` |

Untracked `.mjs` files under `src/`, `bin/`, `test/conformance.test.mjs` and `test/fixtures/` are an older prototype from another session. Read them for ideas; never commit them.

## Checks

Run all three before a pull request:

```bash
npm run typecheck && npm test && npm run test:pg
```

The PostgreSQL tests reseed their database. When more than one agent works at once, each uses its own database in the compose container (`npm run db:up` starts it):

```bash
node scripts/test-db.mjs shop_<you> && NF_PGDATABASE=shop_<you> npm run test:pg
```

## Rules

- Never read, print or commit `.env`. Stage files by explicit path, never `git add -A`.
- Every change reaches `main` through a pull request whose CI is green. No attribution lines in commits.
- Land a pull request with `scripts/land.sh <number>`, not `gh pr merge`. Several sessions merge into `main` at once; the script lands one pull request at a time, merges the current `main` into it, merges only the head commit whose CI passed, and waits for `main`'s CI before the next one lands. If it stops on a conflict (exit 10), resolve the conflict in the worktree it names, commit, push, and run it again. Appended entries in `docs/V1-LOG.md` never conflict, because `.gitattributes` merges that file by keeping both sides.
- Change the contracts in `spec/` only when the task says so; every adapter and the runtime depend on them.
- User-facing docs change with the behaviour they describe: `README.md`, `CONTRIBUTING.md`, `docs/README.md`, `docs/quickstart.md`, every page in `docs/guides/`, `docs/reference.md`, `docs/security.md`, `docs/mcp.md`, `docs/toolbox.md`, `docs/connectors.md`, every page in `docs/dbs/`, `docs/troubleshooting.md`, and the skill in `skills/normalform/`.
