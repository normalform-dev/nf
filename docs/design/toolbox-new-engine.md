# Adding a database to nf's Toolbox sidecar

This is a developer guide for serving another MCP Toolbox source type to `nf` as a `type: toolbox` source, written so that a coding agent can follow it from a cold start. It assumes you can read Go and TypeScript and have this repository checked out with the `vendor/mcp-toolbox` submodule.

Read these first, in this order:

1. [spec/toolbox-protocol.md](../../spec/toolbox-protocol.md): the contract between `nf` and the sidecar. A new engine changes no part of it.
2. [spec/adapter.d.ts](../../spec/adapter.d.ts): the shapes the protocol carries (Column, DialectCard, Identity, the catalog rows, the error codes) and the wire value of each portable type.
3. [toolbox-sources.md](toolbox-sources.md): why the sidecar exists and what it is allowed to decide.
4. `toolbox/sidecar/engine.go`, then `postgres.go` and `mysql.go`: the interface every engine implements, and the two engines that exist. Every step below points at the functions in them that do the same job. MySQL is the closer model for an engine reached through `database/sql`.

## How the pieces fit

```
nf.yaml (type: toolbox, file, source)
   └─ src/adapters/toolbox/index.ts      spawns the sidecar, speaks MCP, implements nf's Adapter
        └─ toolbox/sidecar (Go)          one process per source
             ├─ main.go                  reads tools.yaml, decodes and opens the source with Toolbox's code,
             │                           and picks the engine by the source's Go type
             ├─ tools.go                 the four query tools + the attached Toolbox tools
             ├─ engine.go                the interface the query tools call
             └─ postgres.go, mysql.go    everything engine-specific: card, identity, read, describe,
                                         explain, catalog, type map, error map
```

The runtime, the configuration, `block:`, budgets, the journal and the attached tools are already engine-neutral. **A new engine is one Go file, a case in the dispatch, some imports, two map entries in TypeScript, and tests.** If you find yourself changing the protocol or `src/runtime/`, stop and write a design note instead.

## Rules

- **Do not edit Toolbox.** The submodule stays at its pinned tag with a clean `git -C vendor/mcp-toolbox status`. The sidecar's module path, `github.com/googleapis/mcp-toolbox/nfsidecar`, sits under Toolbox's, which is what lets it import Toolbox's `internal/` packages. If you truly need a Toolbox change, keep it to one marked place and record it in the design note.
- **Open the source with Toolbox's own code** (`sources.DecodeConfig`, then `Initialize`), and take the connection handle the source package exposes. Never parse the source's connection fields yourself: the Toolbox file is the source of truth.
- **Don't change the PostgreSQL engine's behaviour** while you add another. `npm run test:toolbox` must still pass.
- **Write the minimum code.** The `engine` interface is the one shared abstraction; add to it only when an engine cannot work without the addition.
- **Use your own database for tests.** For PostgreSQL that means `node scripts/test-db.mjs shop_<you>`, and for MySQL `node scripts/mysql-db.mjs shop_<you>`. Never `npm run db:up`: start an existing container with `podman start`, and run a new engine's container with plain `podman run`, not compose, because compose could recreate the shared `normalform-postgres-1`.
- **Try the engine's behaviour before you build on it.** Read-only, describe, cancel and the row cut each behave differently from one engine to the next, as the MySQL notes below show. Check each against a real server with its own client first.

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
| `*sql.DB` | MySQL protocol: `mysql` (served by `mysql.go`), `cloud-sql-mysql`, `tidb`, `singlestore`, `oceanbase`, `mindsdb`. Others: `mssql`, `cloud-sql-mssql`, `oracle`, `clickhouse`, `firebird`, `sqlite`, `trino`, `snowflake` (`*sqlx.DB`) | **B**: new engine file, one per wire family; a MySQL-protocol type is path **A** against `mysql.go` |
| A vendor client | `bigquery`, `spanner` | **B**, written against the client |
| Anything else | Document, key-value, graph, search and cloud-service types | Not a fit: the four query tools assume SQL. Needs a design note (a "tools only" source) |

Also list the tool packages for the type, because each one has to be imported so that it registers itself:

```bash
ls vendor/mcp-toolbox/internal/tools/<family>/
```

## Path A: a type of a family that is already served

A type such as `cloud-sql-postgres` or `cloud-sql-mysql` speaks the protocol of an engine the sidecar has, so it reuses that engine's file.

**1. Accept the type.** Add it to `servedTypes` in `main.go`.

**2. Dispatch to the engine.** `main()` decodes the source with the file's own type and picks the engine with a type switch on the source's Go type. Add a case for the new source type that hands its connection handle to the existing engine:

```go
case *cloudsqlpg.Source:
	closePool = s.PostgresPool().Close
	e, err = openPostgres(ctx, s.PostgresPool())
```

**3. Import the source package** in `main.go`. If the type has tools of its own beyond the family's, import those packages in `tools.go` too.

**4. Name its engine for TypeScript.** Add the type to `ENGINE_OF_TYPE` in `src/adapters/toolbox/index.ts`, so that `nf sources` shows the engine without connecting.

**5. Check what differs.** CockroachDB, YugabyteDB, TiDB and SingleStore speak a known protocol but differ in their catalogs and privileges. Run the identity query, the catalog queries and the explain against the real engine, and branch inside the engine's file only where the answers differ.

Then go to **Testing** below.

## Path B: a new engine

### B1. The engine interface

`engine.go` holds the interface that the four query tools and the attached tools call:

```go
type engine interface {
	read(ctx context.Context, sql string, params []any, maxRows int, timeoutMs int, origins bool) (*result, error)
	describe(ctx context.Context, sql string) ([]column, error)
	explain(ctx context.Context, sql string, params []any) (map[string]any, error)
	catalog(ctx context.Context, kind string, schema *string, table string) (any, error)
	refusal(sql string) *dbError
	mapError(err error) *dbError
	card() map[string]any
	identity() map[string]any
}
```

`mapError` maps errors of the attached tools too, so it must accept an error from Toolbox's own code for the source, not only from your `read`. It passes a `*dbError` through unchanged.

### B2. Write `<engine>.go`

Copy the structure of `mysql.go` (or of `postgres.go` for a driver with its own protocol API) and fill in each part. The table names the functions to read for each part and what the result must be.

| Part | In `postgres.go` / `mysql.go` | What the new engine must do |
|---|---|---|
| Open and sign on | `openPostgres`, `openMySQL`, `signOn` | Take the Toolbox handle and run the identity query. Fail with an error, which `main` turns into exit 3 |
| Identity | `identitySQL`, `mysqlIdentitySQL` | Report `user`; `safe` is false for privileges that reach past read-only (superuser, file or program access); `canWrite` is true for any write grant; `reasons` names each one. The runtime refuses an unsafe identity, and one that may write unless the source sets `allowWritableReader` |
| Card | `postgresCard`, `mysqlCard` | `contract: "1.1"`, `engine` (the name nf shows), `version`, `level: 2`, `parameters.style` (`numbered` for `$1`, `question` for `?`), `identifiers` (quote, unquoted fold, and `maxBytes` only if the engine silently cuts long names), `limit` syntax, `features`, `guard` left empty, and the `notes` an agent needs. `features.readOnly` is `transaction` or `connection`, whichever refuses the write. Set `columnOrigin` only if the driver reports each result column's table column; without it, leave out `exposing`, and the runtime refuses `restricted:` on the source. Check the card against `spec/card.schema.json` |
| Read | `read`, `session`, `stopper` | Take a connection of its own for each statement. Make it read-only in a way that also refuses DDL. Stop the statement on the server at its deadline, when the request's context ends, and after `maxRows + 1` rows; MySQL needs `KILL QUERY` from another connection for all three. Return columns, rows as arrays and `Truncated` |
| Session state | `discard` | If the engine has no transaction-scoped settings (no `SET LOCAL`), close the connection after the statement instead of returning it to the pool, because the pool is shared with Toolbox's tools |
| Wire values | `wire`, `mysqlWire`, `portable` | Map each native type to a portable type, and each value to its wire value as `spec/adapter.d.ts` defines it: integers past 2^53 and decimals as strings, timestamps as ISO text, bytes as base64, JSON as JSON. A driver may give different Go types with and without parameters: check that a statement gives the same wire values both ways |
| Parameters | `textParams`, `mysqlArgs` | Bind the values `nf` sends (numbers, strings, booleans, null, arrays, objects); refuse with `TYPE` what the engine cannot take, such as an array on MySQL |
| Describe | `describe` | The statement's columns without running it. Prepare it if the driver gives a prepared statement's columns (go-sql-driver does so only for MariaDB); otherwise run it with `LIMIT 0` and a short deadline |
| Explain | `explain` | The optimizer's row estimate, or null when the engine gives none, and the plan as text |
| Catalog | `catalog`, `keys` | `schemas`, `tables`, `columns` and `keys`, with exactly the row shapes `CatalogSchema`, `CatalogTable`, `CatalogColumn` and `CatalogKey` |
| Errors | `mapError` | Map the engine's error numbers to `UNKNOWN_COLUMN`, `UNKNOWN_TABLE`, `SYNTAX`, `READ_ONLY`, `DENIED`, `TYPE`, `TIMEOUT` and `OTHER`. Keep the SQLSTATE in `sqlstate`, plus a `position` and `candidates` where the engine gives them |
| Refusals | `refusal` | Anything the engine accepts but cannot return as rows, such as PostgreSQL's `COPY` to STDOUT |

Keep all of the engine's knowledge in this one file. A second type in the same family, such as TiDB beside MySQL, should branch inside it rather than copy it.

### B3. Dispatch and imports

Add the type to `servedTypes` and a case to the type switch in `main.go`, as path A shows, with a `closePool` that closes the handle. Refuse there, with `exitConfig`, any source setting that would undo the read path, as `main.go` refuses MySQL's `multiStatements`. Import the source package in `main.go`, and every tool package of the family in `tools.go`, as blank imports. A tool type that is not imported fails to decode, and the sidecar leaves it out with a warning.

### B4. The TypeScript side

Two tables in `src/adapters/toolbox/index.ts` hold what `nf` knows per engine:

- **`ENGINES`**, keyed by the card's `engine`, gives the SQL of the `bucket` and `decimal` fragments, and the SQLSTATE and message of a statement the sidecar stopped when `nf` cancelled it, which the adapter reports itself because MCP gives a cancelled request no reply. A sidecar whose card names an engine missing here fails to connect with `BAD_CONFIG`.
- **`ENGINE_OF_TYPE`** maps the Toolbox source type to that engine name, for `nf sources`, which does not connect.

An attached tool that a file lists with no parameters gets a note that Toolbox defines its parameters, unless its type is the family's plain `-sql` type; add that type to the pattern in `attachedTools`.

Nothing else in `src/` should need to change.

## Testing

**1. A database and a seeded shop.** Seed the shop (regions, customers, orders, order_lines) from `generate()` in `examples/seed.mjs`, so that the conformance kit's oracle matches, as `scripts/mysql-db.mjs` does for MySQL. Write the foreign keys as table constraints, because MySQL ignores a `REFERENCES` written on a column. Create two accounts: a reader that may only `SELECT`, and one that may also write. The conformance kit's read-only case needs the second, because a reader that lacks the privilege gets `DENIED`, which does not show that the engine refuses the write.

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

**4. Run the conformance kit.** It runs `nf`'s adapter cases against the seeded shop and must reach level 2. Point it at the account that may write, with `allowWritableReader: true` on the source:

```bash
npx nf adapter test shop --config <your nf.yaml>
```

The report ends with `"declared": 2, "reached": 2`. Each failed case names the contract rule it broke.

**5. Write a test file:** `test/toolbox/<engine>.test.ts`, modelled on `test/toolbox/mysql.test.ts`, covering:
- sign-on and the identity
- a wrong password (`SIGN_ON_FAILED`)
- an attached tool from a script
- `block:` refusing a routine
- a statement cancelled by the time budget
- the built `nf` with the envelope validated against `spec/envelope.schema.json`
- the conformance kit, through `runConformance`
- the same wire values with and without parameters
- an attached tool that reads the session's settings after a script statement, to show that none leaks

Skip the file with a clear message when the engine is not reachable, as `mysql.test.ts` does with a TCP check before its tests.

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

`test/toolbox/setup.ts` sends the PostgreSQL tests through the sidecar. It applies to PostgreSQL only; a new engine's coverage is its own test file and the conformance kit. Add the engine's test setup to `CONTRIBUTING.md`.

## Docs

These change with the engine:
- `docs/dbs/toolbox.md`: the engine in the at-a-glance table, and a section like "MySQL" with its example, its differences and how to run it locally.
- `docs/README.md`: the engine in the experimental table of "Databases".
- `docs/security.md#toolbox-sources`: what the engine protects and what it does not, such as no column origins.
- `README.md` and `skills/normalform/references/features.md`, where they name the engines.
- `examples/toolbox/<engine>/`: a Toolbox file, an `nf.yaml` with the engine's recommended `block:` list, and a script.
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
- **MCP has no reply to a cancelled request.** The TypeScript adapter reports `TIMEOUT` itself, with the engine's SQLSTATE from `ENGINES`.
- **A child killed by a signal has no exit code.** The adapter checks `transport.gone`, not `exitCode`, so this is already handled.
- **Toolbox's variable syntax is `${NAME:default}`,** with one colon; `nf.yaml` uses `${NAME:-default}`. Fixtures must use Toolbox's.
- **`BuildPostgresURL` in Toolbox** encodes a space in `queryParams` as `+`. Check how a source type builds its connection string before relying on `queryParams`.

## Pitfalls found on MySQL

- **A read-only transaction lets DDL through.** `START TRANSACTION READ ONLY` refuses `INSERT`, `UPDATE` and `DELETE`, but `CREATE TABLE` commits the transaction first and then runs. A read-only session (`SET SESSION transaction_read_only = ON`) refuses all four, and temporary tables too.
- **Session state outlives the statement.** MySQL has no `SET LOCAL`, and `GET_LOCK` still works in a read-only session. A connection returned to the pool would carry both to the next statement, or to a Toolbox tool. `discard` closes it instead, by returning `driver.ErrBadConn` from `conn.Raw`.
- **The driver's cancel leaves the query running.** go-sql-driver closes its socket when the context ends, and the server keeps executing. Stop a statement with `KILL QUERY <connection id>` from another connection, and repeat it until the statement ends, because a kill that arrives before the statement starts stops nothing.
- **Closing rows reads the rest of the result.** Kill the statement before `rows.Close()` when you stop at the row limit.
- **A prepared statement's columns are not exposed.** go-sql-driver keeps them only on MariaDB. `(statement) LIMIT 0` gives them without reading a row, but a `WITH` clause or derived table that MySQL materializes still runs, and an always-false `WHERE` around a derived table runs it too.
- **Toolbox sets `parseTime=true`.** `DATE`, `DATETIME` and `TIMESTAMP` arrive as `time.Time`, so the engine formats them itself; set the session's `time_zone` to UTC so that `TIMESTAMP` can carry a `Z`.
- **`multiStatements` in `queryParams`** would let one call send `SET SESSION transaction_read_only = OFF` before a write. The sidecar refuses such a source at start.
