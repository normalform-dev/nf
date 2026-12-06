# Design note: `type: toolbox` sources over an MCP Toolbox sidecar

Status: proposed, third draft, waiting for approval. Branch `feat/toolbox-sources`.

## Summary

A `type: toolbox` source lets `nf` query any database that MCP Toolbox for Databases can connect to, through one adapter and one protocol. The principle, agreed in discussion, is that **the Toolbox source is the contract**. The Toolbox file decides the connection, the identity the source signs on as, and the tools attached to it. `nf` is a way to query that source: it keeps the sandbox, the budgets, the evidence and the envelope, and it applies its own per-source checks before a call reaches Toolbox, but it no longer decides what a database identity may do.

The protocol is MCP. A Go sidecar, built on Toolbox's own source and tool packages, is a standard MCP server on standard input and output. It offers the Toolbox tools attached to the source exactly as configured, plus four query tools whose output schemas are the same for every database: `execute`, `describe`, `explain` and `catalog`. On the `nf` side a single Toolbox adapter is an MCP client, built on the `@modelcontextprotocol/sdk` package that `nf` already uses. Adding a database means adding code to the sidecar behind the same four tools, not to `nf`. Because the sidecar is an ordinary MCP server, any agent can also use it directly. This MVP implemented PostgreSQL; MySQL followed as the second engine, through the steps of [toolbox-new-engine.md](toolbox-new-engine.md).

## Decisions from the discussion

1. The Toolbox source is the source of truth for the connection, the identity and the tools. `nf` reports what the source allows rather than enforcing its own rules about identities.
2. One standard protocol between `nf` and the sidecar for every database Toolbox supports, and that protocol is MCP.
3. `block:` lists and `restricted:` columns stay, as checks that `nf` makes before a call goes to the sidecar.
4. Tools attached to the Toolbox source become callable from scripts as `tools.<name>(...)`, run by Toolbox's own tool code.
5. A writer source, and with it propose and apply, is a follow-up. The MVP is read-only from `nf`'s side.

These replace two parts of the original brief. The connection baseline from PR #90 (the read-only startup options) no longer applies to Toolbox sources, because the connection settings now belong to the Toolbox file. The brief's `kind: toolbox` becomes `type: toolbox`, because `nf.yaml` names a source's kind with `type:`.

### Why not Toolbox's own MCP server

`nf` could act as a client of Toolbox's existing MCP server, with no sidecar at all. That server offers only the tools a file configures, though. Ad hoc SQL would need an `execute-sql` tool, which returns untyped rows with no row limit, truncation flag or per-call deadline. Describe, explain and the catalog do not exist as such, and the nearest tools, such as `postgres-list-tables`, return a different shape on each engine, so `nf` would again need code for each engine. The sidecar adds exactly what the existing server lacks, in a form that does not change from engine to engine.

## What the user does

The user writes, or already has, a Toolbox `tools.yaml` with a source and its tools, and adds one entry to `nf.yaml` that points at it. That is the whole setup. `nf` starts the sidecar itself the first time a run uses the source, speaks MCP to it over the child process's standard input and output, and stops it when the run ends. The user never starts, configures or sees the sidecar, and it listens on no port or socket.

The sidecar is a separate operating-system process because it is Go and `nf` is Node, in the same way that `nf` runs the JDBC bridge as a child process today. The ways to avoid a second process, compiling the Go code to WebAssembly or loading it into Node as a native addon, do not fit: WebAssembly cannot open the database's network connections, and a native addon needs a C build for every platform and can crash `nf` itself.

In the MVP the sidecar binary must be built once, with `npm run build:toolbox`, before the first run, as the JDBC bridge is built with `scripts/build-mapepire.sh`. Shipping prebuilt binaries for each platform with `nf`'s package, so that this step disappears, is a follow-up.

## Configuration

```yaml
sources:
  shop:
    type: toolbox
    file: tools.yaml        # a Toolbox file, relative to nf.yaml
    source: shop-pg         # the source in it; optional when the file has exactly one source
    block:                  # optional, checked by nf before a call reaches the sidecar
      statements: [DO]
    restricted:             # optional, as on any source
      - public.customers.email
```

The file is in Toolbox's flat format, which v1.19 writes. As built, `nf` reads only the names of the file's tools whose `source` is the configured source, without filling in variables, so that a script's `meta` can be checked before anything starts; a missing variable is reported by the sidecar when the source connects. The sidecar refuses a document without `kind`, such as the older `sources:` map. The sidecar reads the same file itself and decodes the source and its tools with Toolbox's own decoders, so fields that `nf`'s loader does not model, such as `connectTimeout`, TLS `queryParams` or `queryExecMode`, reach Toolbox unchanged.

The existing Toolbox import does not change. A file listed under `toolbox:` in `nf.yaml`, or passed with `--tools-file`, still turns its Postgres sources into native `postgres` sources, whose tools `nf` runs itself. `type: toolbox` is the new path, in which Toolbox runs everything.

## The protocol

`nf` starts the sidecar as `nf-toolbox-sidecar --tools-file <path> --source <name>`, the same arguments Toolbox's own server takes, so the sidecar can also be run by hand when debugging. It fills in the file's `${NAME}` and `${NAME:default}` references from its environment, using Toolbox's syntax, so passwords never appear in its arguments. It serves MCP over standard input and output. One sidecar process serves one source. Each statement takes its own connection from the pool Toolbox opened and returns it when it ends, so a run's parallel statements run at once, and the sidecar keeps reading messages while a statement runs, so that a cancel can reach it. `--source` may be left out when the file has one source.

What `nf` needs maps onto MCP as follows:

| What nf needs | In MCP |
|---|---|
| Open the source, learn its dialect, identity and read-only answer | `initialize`. The sidecar connects with Toolbox's `Initialize` before it answers, and returns the dialect card, the identity and Toolbox's own `IsReadOnly()` answer in the result's `_meta` under `nf/source` |
| Run a statement | `tools/call` of `execute`, with the statement, parameters, row limit and deadline. Its `structuredContent` holds typed columns (with each column's origin table where the engine reports one), rows in the contract's wire values, and whether the result was cut off |
| Columns of a statement without running it | `tools/call` of `describe` |
| The optimizer's estimate and plan | `tools/call` of `explain` |
| Schemas, tables, columns and keys | `tools/call` of `catalog`, with a `kind` of `schemas`, `tables`, `columns` or `keys`, returning the contract's catalog rows |
| Stop a statement | `notifications/cancelled` with the id of the `tools/call` request to stop |
| The attached Toolbox tools | `tools/list`, which lists them beside the four query tools, and `tools/call`, which runs one with Toolbox's `Invoke` |
| Close | Standard input closes; the sidecar closes the connection and exits |

The four query tools carry an `outputSchema`, and their names are fixed by the protocol. An attached Toolbox tool may not have one of those four names; the sidecar refuses the file at start if one does. Errors from a query tool are tool results with `isError` set, whose `structuredContent` holds the contract's error shape: the common `code` (`UNKNOWN_COLUMN`, `SYNTAX`, `READ_ONLY`, `TIMEOUT` and the rest), the SQLSTATE, the position and the candidate names. The sidecar does this mapping, because it knows the engine. Errors in the protocol itself, such as an unknown tool, are ordinary MCP errors.

`spec/toolbox-protocol.md` writes this down: the start command, the `nf/source` contents of `initialize`, and the input and output schemas of the four query tools, which are the shapes `spec/adapter.d.ts` already defines. `spec/adapter.d.ts` does not change.

The dialect card still exists, but the sidecar supplies it. It holds facts the agent needs in order to write correct SQL, such as the parameter style, identifier quoting and the limit syntax, and it is not policy. The identity is reported in every envelope, together with Toolbox's read-only answer, so that a person can see what the run was allowed to do. As built, the runtime keeps its usual identity checks, as "What nf still checks" says, and the envelope does not yet show Toolbox's read-only answer.

## What nf still checks

As built, the runtime also keeps its usual identity checks on a Toolbox source: it refuses a reading identity that is unsafe, and one that may write unless the source sets `allowWritableReader`. The sidecar refuses `COPY` to STDOUT or from STDIN, as the native adapter does, because its data does not arrive as rows.

Before a call goes to the sidecar, `nf` applies everything that belongs to the script or that the user configured in `nf.yaml`: one statement per call, the run's row, time and call budgets, the source's `block:` list, and its `restricted:` columns. Restricted columns need each result column's origin, which the Postgres sidecar reports from pgx's field descriptions. A future engine that cannot report origins would refuse a source with restricted columns, as the runtime already does for any adapter without `columnOrigin`.

Two questions about the read path need your answer, because they decide how far "the source is the contract" goes:

- **The engine's default guard.** Today the PostgreSQL card lists routines with side effects, such as `dblink` and `pg_sleep`, which `nf` refuses in observe mode. Under the new principle the sidecar could report an empty list and leave that protection to the identity and to `block:`, or it could report PostgreSQL's usual list as an engine fact. I recommend the empty list, with `docs/toolbox.md` showing a recommended `block:` for PostgreSQL. That keeps all policy either in the Toolbox file or in `nf.yaml`, where a person can see it.
- **The read-only transaction.** `execute` is the read path. I recommend that the sidecar run each `execute` inside the engine's read-only transaction where the engine has one (`BEGIN TRANSACTION READ ONLY` on PostgreSQL), since that is the engine enforcing read-only rather than `nf`. Attached tools are different: a tool runs exactly as Toolbox runs it, because the Toolbox file defines what a tool does.

## Tools

At start the sidecar decodes each tool whose `source` is the configured source with Toolbox's own `tools.DecodeConfig` and `Initialize`, and `tools/list` returns each one's name, description and input schema from the tool's `Manifest`. A script calls one as `tools.<name>({ ... })`; `nf` checks the call against the run's budgets, records it in the evidence, and sends it as `tools/call`. Toolbox returns a tool's rows without column types, so a tool's result carries no column types in the envelope.

In the MVP the sidecar leaves two kinds of tool out of `tools/list` and names them in a warning that `nf` puts in the envelope: tools that need an `authService`, because Toolbox verifies their tokens in its server, which the sidecar does not include; and tools whose parameters need an embedding model. Both are follow-ups.

## Lifecycle

`nf` starts the sidecar when the source first connects and stops it when the adapter closes, as it runs the JDBC bridge, and it hands the child its own environment, so the file's variables resolve as they would for Toolbox. It keeps the last lines of the sidecar's standard error and adds them to the error when the process exits unexpectedly, removes secrets from any message it reports, and kills the process if `nf` itself exits. A missing sidecar binary is `BAD_CONFIG`, with the build command in the message. A file or source that the sidecar cannot decode makes it exit before `initialize` completes, and `nf` reports that as `BAD_CONFIG` naming the source. A connection that fails at `initialize`, such as one with a wrong password, is a failed sign-on, as on any other source.

## Go side

The sidecar is its own Go module in `toolbox/sidecar/`. Its module path is `github.com/googleapis/mcp-toolbox/nfsidecar`, with a `replace` directive that points at the submodule. Go lets only packages under `github.com/googleapis/mcp-toolbox/` import Toolbox's `internal/` packages, and a spike confirmed that this arrangement builds without changing Toolbox. It is the same arrangement `gopls` uses. The module path is never published.

It imports these Toolbox packages:

- `internal/sources` and `internal/sources/postgres`, to decode and open the source
- `internal/tools` and the 24 `internal/tools/postgres*` packages, which register the Postgres tool types
- `internal/util/parameters`, to turn a script's arguments into a tool's parameter values

It does not import `internal/server`, which holds Toolbox's own MCP server. The MCP side comes from the official Go SDK, `github.com/modelcontextprotocol/go-sdk`, at a release pinned in the sidecar's `go.mod`. Everything the query tools need from the source is public: `PostgresPool()` returns pgx's pool, from which the sidecar takes a connection per statement, reads typed field descriptions with each column's table and attribute number, and cancels a statement with pgx's `CancelRequest`.

**No change to Toolbox's code is needed.** The first draft needed one patch, for a Toolbox bug in `BuildPostgresURL` that corrupts any `queryParams` value containing a space. That patch was only needed to pass `nf`'s startup options through Toolbox's URL, and in this design `nf` passes none, so the bug is no longer on `nf`'s path. It is still worth reporting upstream as a separate issue.

All PostgreSQL knowledge on the Go side sits in one file: the card, the identity query, the catalog queries, the SQLSTATE mapping and the conversion of values to the contract's wire values. A later engine adds a file beside it. The MVP does not build a generic layer for other engines in advance.

## Build

`npm run build:toolbox` runs `scripts/build-toolbox.sh`, which initialises the submodule if needed and writes the binary to `.nf/toolbox/nf-toolbox-sidecar` in `nf`'s own folder, which git already ignores. `NF_TOOLBOX_DIR` overrides the folder, as `NF_MAPEPIRE_DIR` does for the JDBC bridge. Toolbox v1.19.0 requires **Go 1.27.4 or newer**. An older Go 1.21 or later that may switch toolchains (the default, `GOTOOLCHAIN=auto`) downloads 1.27.4 by itself, which is what happened on this machine with Go 1.27.3. The first build downloads Toolbox's modules and takes about a minute.

The submodule is `vendor/mcp-toolbox`, pinned to tag **v1.19.0** (commit `e396fc7d4787ac3aaa9b369764d91e4f9241ba9e`, released 2026-12-04). It was the latest release when this work started, and a tagged release is a fixed point to rebase onto later.

## Tests

- **Existing coverage.** `npm run test:toolbox` runs the 18 files of `test/pg` that call `connectPostgres` in the test process, with a vitest setup file that replaces `connectPostgres` with a connection through the real sidecar. The 47 tests that cannot pass on this path by design are skipped by name in `test/toolbox/not-on-toolbox.ts`, grouped by reason: no writer (31), the empty guard (6), effects analysis (7), and native settings or level 3 claims (3). The 7 files that start the built `nf` command against `examples/nf.yaml` (examples, guide, kit, mcp, toolbox, bench, readiness) do not go through the sidecar.
- **New tests** against `normalform-postgres-1`: the sidecar as an MCP server on its own (`initialize`, `tools/list`, each query tool, cancel), checked with the MCP SDK's client; configuration errors; a `block:` list and a `restricted:` column on a toolbox source; an attached tool called from a script; a tool that needs an `authService` left out with a warning; a deadline that cancels a statement; and a sidecar that exits mid-run, giving a clean error with its log tail.
- `npm test` and `npm run typecheck` stay free of Go. The toolbox tests run only in `test:toolbox`, as the Mapepire tests run only in `test:mapepire`.

User-facing docs change with the feature: `docs/toolbox.md`, `docs/reference.md`, `docs/security.md` (how the safety model differs for a Toolbox source), `docs/dbs/` for PostgreSQL, and the skill.

## Left out of the MVP

- Every Toolbox source type other than `postgres` and `mysql`, including the other PostgreSQL-family types (`cloudsql-postgres`, `alloydb-postgres`, `cockroachdb`, `yugabytedb`), which would reuse most of the Postgres file.
- A writer source, and so propose and apply.
- Tools that need an `authService` or an embedding model.
- Toolbox definitions written inline in `nf.yaml`.
- Prebuilt sidecar binaries shipped with `nf`, which would remove the one build step.
- Toolbox's OpenTelemetry tracing; the sidecar passes Toolbox a no-op tracer.
- Routing the existing `toolbox:` list and `--tools-file` imports through the sidecar.
- The effects analysis of `src/adapters/postgres/effects.ts`, which finds functions and views that act outside the transaction.
- `nf mcp` does not list a source's attached tools as MCP tools of their own; scripts reach them.
- An attached tool's rows are fetched whole and cut at the call's limit afterwards.
- A source with `restricted:` columns and attached tools fails every run, even one that calls no tool.
- Toolbox's own `IsReadOnly()` answer, which the sidecar reports, is not shown in the envelope.
- Nothing checks that one file is listed both under the `toolbox:` import and as a `type: toolbox` source.

## For approval

1. The sidecar as a standard MCP server, with four query tools of fixed schemas beside the attached tools, written down in `spec/toolbox-protocol.md`.
2. An empty default guard for Toolbox sources, with a recommended `block:` in the docs.
3. Each `execute` run in the engine's read-only transaction, while attached tools run exactly as Toolbox runs them.
4. Toolbox definitions from a file only, in the MVP.
