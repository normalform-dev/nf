# Contributing to NormalForm

This page explains how to build `nf` from a clone, run its tests, and find your way around the repository. To use `nf` rather than work on it, start with the [quickstart](docs/quickstart.md).

## Build

You need Node.js 22.18 or later, and Podman or Docker with the compose plugin for the integration tests. Install the locked dependencies and build:

```bash
npm ci && npm run build
```

The build writes `dist/`, and `npx nf --version` then prints the version.

## Test

Three checks must pass before a pull request. The type check and the unit tests need nothing running:

```bash
npm run typecheck && npm test
```

The integration tests need the compose PostgreSQL, which `npm run db:up` starts on `127.0.0.1:54329`. They reseed their database, and they run every example in `examples/scripts/` and every recovery pair in `examples/recover/` against it:

```bash
npm run db:up && npm run test:pg
```

When several people or agents run the integration tests at once, each one should use a seeded database of their own in the same container, so that one reseed does not change another's rows. Replace `shop_you` with a name of your own:

```bash
node scripts/test-db.mjs shop_you && NF_PGDATABASE=shop_you npm run test:pg
```

The [MCP Toolbox sources](docs/dbs/toolbox.md) have their own suite, which needs Go 1.27.4 or newer for the sidecar. It runs the Toolbox tests and the PostgreSQL tests that connect in the test process through the sidecar, skipping by name those listed in `test/toolbox/not-on-toolbox.ts`:

```bash
npm run build:toolbox && NF_PGDATABASE=shop_you npm run test:toolbox
```

The suite's MySQL tests, `test/toolbox/mysql.test.ts`, run when MySQL listens on 127.0.0.1:53306, as [MCP Toolbox sources](docs/dbs/toolbox.md#mysql) shows how to start it, and are skipped otherwise. They seed their own database, `shop_toolbox_test`, or the one `NF_MYSQL_TEST_DATABASE` names.

A pull request must also pass `npm run lint`, which CI runs on every push and pull request. It checks the formatting and the lint rules of `src/`, `scripts/`, `packages/adapter-kit/src` and `test/` with [Biome](https://biomejs.dev) and changes no file. `npm run format` rewrites those files in Biome's formatting and applies its safe fixes, so that what `npm run lint` still reports afterwards needs a change by hand. `biome.json` holds the rules and lists the files Biome leaves alone, such as the generated files and the example scripts.

## Generated text

Several copies of `nf`'s surface are generated from the code: `src/generated/surface.json`, which `nf guide` and the MCP server read, the regions of [docs/reference.md](docs/reference.md) between `<!-- nf:gen NAME -->` and `<!-- /nf:gen -->`, and the skill's generated references. Do not edit them by hand. Change the code they come from, such as `spec/script.d.ts`, `src/cli/options.ts` or the error codes, and run:

```bash
npm run gen
```

`npm test` fails when a generated region no longer matches its sources, and when a user-facing page or the skill names a command, option, error code, global or link that does not exist.

## Layout

| Path | What it holds |
|---|---|
| `spec/` | The contracts: what a script sees (`script.d.ts`), what a database adapter implements (`adapter.d.ts`), and the JSON schemas of the envelope, the dialect card, the bridge messages and a field note |
| `src/runtime/` | The sandbox, the bridge, budgets, the journal, and the error and exit codes |
| `src/adapters/` | The PostgreSQL adapter, the Mapepire adapter for Db2 for i, and the DuckDB adapter that holds a run's workspace |
| `src/cli/` | The `nf` command and the loading of `nf.yaml` |
| `src/conformance/` | The conformance kit that `nf adapter test` runs |
| `packages/adapter-kit/`, `examples/connectors/` | The kit that a custom connector is built with, and an example connector over SQLite |
| `examples/` | The sample shop's seed and roles, `nf.yaml`, the example scripts and the recovery pairs |
| `docs/` | The user docs; `docs/design/` holds the design notes, and `docs/ROADMAP.md` and `docs/V1-LOG.md` the plan and its log |
| `bench/` | The benchmark harness; its [README](bench/README.md) explains how to load the data and run it, and [RERUN.md](bench/RERUN.md) walks someone outside the project through a rerun |
| `test/unit/`, `test/pg/` | Tests that need nothing running, and tests against a real PostgreSQL |

## Pull requests

Every change reaches `main` through a pull request whose CI is green. A change to how `nf` behaves updates the user docs that describe it in the same pull request, and a change to the contracts in `spec/` needs a reason, because every adapter and the runtime depend on them.
