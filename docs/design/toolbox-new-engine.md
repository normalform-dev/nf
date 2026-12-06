# Adding a database to nf's Toolbox sidecar

This is a developer guide for serving another MCP Toolbox source type to `nf` as a `type: toolbox` source, written so that a coding agent can follow it from a cold start. It assumes you can read Go and TypeScript and have this repository checked out with the `vendor/mcp-toolbox` submodule.

Read these first, in this order:

1. [spec/toolbox-protocol.md](../../spec/toolbox-protocol.md): the contract between `nf` and the sidecar. A new engine changes no part of it.
2. [spec/adapter.d.ts](../../spec/adapter.d.ts): the shapes the protocol carries (Column, DialectCard, Identity, the catalog rows, the error codes) and the wire value of each portable type.
3. [toolbox-sources.md](toolbox-sources.md): why the sidecar exists and what it is allowed to decide.
4. `toolbox/sidecar/postgres.go`: the one engine that exists. Every step below points at the function in it that does the same job.

## How the pieces fit

```
nf.yaml (type: toolbox, file, source)
   └─ src/adapters/toolbox/index.ts      spawns the sidecar, speaks MCP, implements nf's Adapter
        └─ toolbox/sidecar (Go)          one process per source
             ├─ main.go                  reads tools.yaml, decodes and opens the source with Toolbox's code
             ├─ tools.go                 the four query tools + the attached Toolbox tools
             └─ <engine>.go              everything engine-specific: card, identity, read, describe,
                                         explain, catalog, type map, error map
```

The runtime, the configuration, `block:`, budgets, the journal and the attached tools are already engine-neutral. **A new engine is one Go file, a dispatch line, some imports, a fragment entry in TypeScript, and tests.** If you find yourself changing the protocol or `src/runtime/`, stop and write a design note instead.

## Rules

- **Do not edit Toolbox.** The submodule stays at its pinned tag with a clean `git -C vendor/mcp-toolbox status`. The sidecar's module path, `github.com/googleapis/mcp-toolbox/nfsidecar`, sits under Toolbox's, which is what lets it import Toolbox's `internal/` packages. If you truly need a Toolbox change, keep it to one marked place and record it in the design note.
- **Open the source with Toolbox's own code** (`sources.DecodeConfig`, then `Initialize`), and take the connection handle the source package exposes. Never parse the source's connection fields yourself: the Toolbox file is the source of truth.
- **Don't change the PostgreSQL engine's behaviour** while you add another. `npm run test:toolbox` must still pass.
- **Write the minimum code.** Add a shared abstraction only when a second engine needs it; the first new engine introduces the `engine` interface below, and nothing more general.
- **Use your own database for tests.** For PostgreSQL that means `node scripts/test-db.mjs shop_<you>`. Never `npm run db:up`: start an existing container with `podman start`.

## Step 1: find the source type and its handle

Each Toolbox source type is a package under `vendor/mcp-toolbox/internal/sources/`. List the types and the handles they expose:

```bash
cd vendor/mcp-toolbox/internal/sources
for d in */; do d=${d%/}
  t=$(grep -rhoE 'const SourceType string = "[^"]+"' $d | head -1 | sed 's/.*= //')
  h=$(grep -rhoE 'func \(s \*Source\) [A-Z][A-Za-z]*(Pool|Client|DB|Session|Driver)[A-Za-z]*\(\)[^{]*' $d | sed 's/func (s \*Source) //' | head -2 | tr '\n' ';')
  echo "$d $t | $h"
done
```

The handle decides which path you take:

| Handle | Types (v1.19) | Path |
|---|---|---|
| `*pgxpool.Pool` from `PostgresPool()` | `postgres`, `cloud-sql-postgres`, `alloydb-postgres`, `cockroachdb`, `yugabytedb` (the last has only `YugabyteDBPool()`) | **A**: reuse `postgres.go` |
| `*sql.DB` | MySQL protocol: `mysql`, `cloud-sql-mysql`, `tidb`, `singlestore`, `oceanbase`, `mindsdb`. Others: `mssql`, `cloud-sql-mssql`, `oracle`, `clickhouse`, `firebird`, `sqlite`, `trino`, `snowflake` (`*sqlx.DB`) | **B**: new engine file, one per wire family |
| A vendor client | `bigquery`, `spanner` | **B**, written against the client |
| Anything else | Document, key-value, graph, search and cloud-service types | Not a fit: the four query tools assume SQL. Needs a design note (a "tools only" source) |

Also list the tool packages for the type, because each one has to be imported so that it registers itself:

```bash
ls vendor/mcp-toolbox/internal/tools/<family>/
```

## Path A: a PostgreSQL-family type

**1. Accept the type.** In `main.go`, `pickSource` refuses anything but `postgres`. Replace the check with a set:

```go
var servedTypes = map[string]bool{"postgres": true, "cloud-sql-postgres": true}
```

**2. Decode with the file's type, and reach the pool through an interface.** In `main()`, change `sources.DecodeConfig(ctx, "postgres", ...)` to use `srcDoc["type"].(string)`, and replace the `src.(*postgres.Source)` assertion:

```go
type pgPooled interface{ PostgresPool() *pgxpool.Pool }
pooled, ok := src.(pgPooled)
if !ok {
	fail(exitConfig, "source %s: type %s has no PostgreSQL pool", sourceName, typ)
}
pg, err := openPostgres(ctx, pooled.PostgresPool())
```

The shutdown line `pgSource.PostgresPool().Close()` becomes `pooled.PostgresPool().Close()`.

**3. Import the source package** so that it registers its type: `_ "github.com/googleapis/mcp-toolbox/internal/sources/cloudsqlpg"`. If the type has tools of its own beyond the `postgres*` ones, import those packages in `tools.go` too.

**4. Check what differs.** CockroachDB and YugabyteDB speak the PostgreSQL protocol but differ in their catalogs and privilege functions. Run `identitySQL`, the catalog queries and `EXPLAIN (FORMAT JSON)` against the real engine, and branch inside `postgres.go` only where the answers differ.

Then go to **Testing** below.

## Path B: a new engine

### B1. Introduce the engine interface (first new engine only)

`addQueryTools(s *mcp.Server, pg *postgresDB)` in `tools.go` takes the PostgreSQL type directly. Give it an interface whose methods are the ones `postgresDB` already has:

```go
// engine.go: what the four query tools need from a database.
type engine interface {
	read(ctx context.Context, sql string, params []any, maxRows int, timeoutMs int, origins bool) (*result, error)
	describe(ctx context.Context, sql string) ([]column, error)
	explain(ctx context.Context, sql string, params []any) (map[string]any, error)
	catalog(ctx context.Context, kind string, schema *string, table string) (any, error)
	// refusal is a statement the engine cannot carry as rows, refused before it is sent; nil when none.
	refusal(sql string) *dbError
	describeSource() (card, identity map[string]any)
}
```

Then make these changes:
- `addQueryTools(s, e engine)` calls `e.read(...)` and the other methods.
- The `copyStream` check in the `execute` handler moves into `postgresDB.refusal`.
- `meta` in `main.go` reads the card and identity from `describeSource()`.

`mapError` is PostgreSQL's. Rename it `mapPostgresError`. Make `errorResult` take a `*dbError` that the engine has already mapped, so that each engine maps its own errors.

Run `npm run test:toolbox` after this refactor and before writing the new engine: nothing may change.

### B2. Write `<engine>.go`

Copy the structure of `postgres.go` and fill in each part for the new engine. The table names the PostgreSQL function to read for each part and what the result must be.

| Part | In `postgres.go` | What the new engine must do |
|---|---|---|
| Open and sign on | `openPostgres`, `signOn` | Take the Toolbox handle and run one identity query. Fail with an error, which `main` turns into exit 3 |
| Identity | `identitySQL`, `signOn` | Report `user`; `safe` is false for privileges that bypass read-only (superuser, file or program access); `canWrite` is true for any write grant; `reasons` names each one. The runtime refuses an unsafe identity, and one that may write unless the source sets `allowWritableReader` |
| Card | `postgresCard` | `contract: "1.1"`, `engine` (the name nf shows), `version`, `level: 2`, `parameters.style` (`numbered` for `$1`, `positional` for `?`), `identifiers` (quote, unquoted fold, max bytes), `limit` syntax, `features` (set `columnOrigin` only if the engine reports each column's table), `guard` left empty, `exposing`, and `notes` the agent needs. Check it against `spec/card.schema.json` |
| Read | `read` | Take a connection per statement from the pool. Run it in the engine's read-only transaction with the deadline set server-side, and roll back. Read at most `maxRows + 1` rows and set `Truncated` when there are more. Stop the statement when the request's context ends (`context.AfterFunc`). Return columns, rows as arrays and `Truncated` |
| Wire values | `columnOf`, `wire`, `convertersOf` | Map each native type to a portable type, and each value to its wire value as `spec/adapter.d.ts` defines it: integers past 2^53 and decimals as strings, timestamps as ISO text, bytes as base64, JSON as JSON |
| Parameters | `textParams`, `paramText` | Bind the values `nf` sends (numbers, strings, booleans, null, arrays) the way the driver expects |
| Describe | `describe` | The statement's columns without running it: prepare it, or run it with `LIMIT 0` in a rolled-back transaction |
| Explain | `explain` | The optimizer's row estimate, or null when the engine gives none, and the plan as text |
| Catalog | `catalog`, `keys` | `schemas`, `tables`, `columns` and `keys`, with exactly the row shapes `CatalogSchema`, `CatalogTable`, `CatalogColumn` and `CatalogKey` |
| Errors | `mapError`, `isCancel` | Map the engine's error numbers to `UNKNOWN_COLUMN`, `UNKNOWN_TABLE`, `SYNTAX`, `READ_ONLY`, `DENIED`, `TYPE`, `TIMEOUT` and `OTHER`. Keep the native code in `sqlstate`, plus a `position` and `candidates` where the engine gives them |
| Refusals | `copyStream` (moving to `refusal`) | Anything the engine accepts but cannot return as rows |

Keep all of the engine's knowledge in this one file. A second file in the same family, such as TiDB beside MySQL, should branch inside it rather than copy it.

### B3. Dispatch in `main.go`

Accept the new types in `pickSource`, decode with the file's type, and choose the engine by the handle:

```go
var e engine
switch s := src.(type) {
case interface{ PostgresPool() *pgxpool.Pool }:
	e, err = openPostgres(ctx, s.PostgresPool())
case interface{ MySQLPool() *sql.DB }:
	e, err = openMySQL(ctx, s.MySQLPool())
default:
	fail(exitConfig, "source %s: type %s is not served yet", sourceName, typ)
}
if err != nil {
	fail(exitSignOn, "source %s: sign-on failed: %v", sourceName, err)
}
```

Close the handle when `server.Run` returns.

### B4. Import the packages

Import the source package in `main.go`, and every tool package of the family in `tools.go`, as blank imports. A tool type that is not imported fails to decode, and the sidecar leaves it out with a warning.

### B5. The TypeScript side

Two places in `nf` assume PostgreSQL:

- **`fragments` in `src/adapters/toolbox/index.ts`** gives the SQL for `bucket` and `decimal`. Key it by `meta.card.engine`, and refuse an engine that has no entry with an error that names it.
- **`configSources` in `src/cli/sources.ts`** lists a toolbox source's engine as `postgresql` without connecting. Read the source's `type` from the Toolbox file (`attachedTools` in `src/adapters/toolbox/index.ts` already parses it) and map it to the engine name the card gives.

Nothing else in `src/` should need to change. In particular, the runtime already refuses `restricted:` on a source whose card lacks `columnOrigin`.

## Testing

**1. A database and a seeded shop.** `examples/seed.mjs` writes PostgreSQL. Write the shop (regions, customers, orders, order_lines with the same rows) for the new engine. Put a seed script under `examples/toolbox/` or `scripts/`, and the container in the compose file or as documented commands. Create two roles: a reader that may only `SELECT`, and one that may write (for the identity test).

**2. A fixture Toolbox file.** Make it like `examples/toolbox/tools.yaml`: the source, one `<family>-sql` tool, and one prebuilt tool of the family. Add an `nf.yaml` beside it with the engine's recommended `block:` list.

**3. Smoke test the sidecar over MCP first,** before you involve `nf`. Build it with `npm run build:toolbox`, then call it from a short MCP client. The SDK is in `node_modules`, and the script must run from inside the repository so that it resolves:

```js
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
const c = new Client({ name: "smoke", version: "1" });
await c.connect(new StdioClientTransport({ command: ".nf/toolbox/nf-toolbox-sidecar", args: ["--tools-file", "tools.yaml"] }));
console.log((await c.listTools()).tools.map((t) => t.name));
console.log(await c.callTool({ name: "execute", arguments: { sql: "SELECT 1 AS one", maxRows: 10, timeoutMs: 5000 } }));
```

Check each query tool, a truncated read, an unknown column (code and candidates), a write (`READ_ONLY`), a timeout, and the attached tools.

**4. Run the conformance kit.** It runs `nf`'s adapter cases against the seeded shop and must reach level 2:

```bash
npx nf adapter test shop --config <your nf.yaml>
```

The report ends with `"declared": 2, "reached": 2`. Each failed case names the contract rule it broke.

**5. Write a test file:** `test/toolbox/<engine>.test.ts`, modelled on `test/toolbox/toolbox.test.ts`, covering:
- sign-on and the identity
- a wrong password (`SIGN_ON_FAILED`)
- an attached tool from a script
- `block:` refusing a routine
- a statement cancelled by the time budget
- the built `nf` with the envelope validated against `spec/envelope.schema.json`
- a replay

Skip the file with a clear message when the engine's container is not reachable, as the Mapepire tests do without their jars.

**6. Run every suite.** None may regress:

```bash
npm run typecheck && npm run lint && npm test
```

```bash
NF_PGDATABASE=shop_<you> npm run test:pg
```

```bash
NF_PGDATABASE=shop_<you> npm run test:toolbox
```

`test/toolbox/setup.ts` sends the PostgreSQL tests through the sidecar. It applies to PostgreSQL only; a new engine's coverage is its own test file and the conformance kit.

## Docs

These change with the engine:
- `docs/dbs/toolbox.md`: the engine in the at-a-glance table and in "How a Toolbox source differs". Or give the engine a page of its own, if its setup differs.
- `docs/README.md`: a row in the supported-databases table.
- `docs/reference.md`: the `sources.<name>.type` row.
- `docs/security.md#toolbox-sources`: what the engine protects and what it does not, such as no column origins.
- `examples/toolbox/`: the engine's recommended `block:` list.
- `docs/V1-LOG.md`: an entry with what changed, decisions, checks and what is open.
- `docs/design/toolbox-sources.md`: the engine in "Left out" no more.

## Done when

- `git -C vendor/mcp-toolbox status` is clean and the pin is unchanged, or the one Toolbox change is recorded.
- The smoke test, `nf adapter test` at level 2, the new test file, and the four suites pass.
- A fresh clone builds with `npm ci && npm run build && npm run build:toolbox` and runs the example.
- The docs above say what the engine does and does not protect.

## Pitfalls already found on PostgreSQL

Each of these cost a debugging round once. They have equivalents in most drivers:

- **Deferred calls that run too early.** `defer pc.Exec(bg, "ROLLBACK").ReadAll()` runs `Exec` at once and leaves the connection busy. Wrap the call in `defer func() { ... }()`.
- **Result metadata after close.** pgx invalidates `FieldDescriptions()` when the result is closed; copy it first (`slices.Clone`).
- **A cancel at the row limit aborts the transaction.** Any query after it, such as the column-origin lookup, then fails. Roll back and begin again before the next query.
- **Duplicate column names** in your own identity or catalog queries break the row-to-object mapping. Alias every column.
- **The order of JSON keys.** Re-encoding the engine's plan JSON sorts its keys; use `json.Compact` on the raw text.
- **One held connection serializes a run.** `nf` sends a script's parallel statements at once, so take a connection per statement.
- **MCP has no reply to a cancelled request.** The TypeScript adapter reports `TIMEOUT` with SQLSTATE `57014` itself. If the engine's cancel code differs, report it there.
- **A child killed by a signal has no exit code.** The adapter checks `transport.gone`, not `exitCode`, so this is already handled.
- **Toolbox's variable syntax is `${NAME:default}`,** with one colon; `nf.yaml` uses `${NAME:-default}`. Fixtures must use Toolbox's.
- **`BuildPostgresURL` in Toolbox** encodes a space in `queryParams` as `+`. Check how a source type builds its connection string before relying on `queryParams`.
