# Design note: `type: toolbox` sources over an MCP Toolbox sidecar

Status: proposed, second draft, waiting for approval. Branch `feat/toolbox-sources`.

## Summary

A `type: toolbox` source lets `nf` query any database that MCP Toolbox for Databases can connect to, through one adapter and one protocol. The principle, agreed in discussion, is that **the Toolbox source is the contract**. The Toolbox file decides the connection, the identity the source signs on as, and the tools attached to it. `nf` is a way to query that source: it keeps the sandbox, the budgets, the evidence and the envelope, and it applies its own per-source checks before a call reaches Toolbox, but it no longer decides what a database identity may do.

A Go sidecar, built on Toolbox's own source and tool packages, speaks one engine-neutral protocol to `nf`: JSON-RPC 2.0 over standard input and output, opened by an `initialize` handshake in the manner of MCP. The protocol's methods are the existing adapter contract in `spec/adapter.d.ts`, carried over the wire, plus two methods for Toolbox tools. On the `nf` side there is a single Toolbox adapter that forwards calls, so adding a database means adding code to the sidecar, not to `nf`. This MVP implements PostgreSQL only.

## Decisions from the discussion

1. The Toolbox source is the source of truth for the connection, the identity and the tools. `nf` reports what the source allows rather than enforcing its own rules about identities.
2. One standard protocol between `nf` and the sidecar, for every database Toolbox supports.
3. `block:` lists and `restricted:` columns stay, as checks that `nf` makes before a call goes to Toolbox.
4. Tools attached to the Toolbox source become callable from scripts as `tools.<name>(...)`, run by Toolbox's own tool code.
5. A writer source, and with it propose and apply, is a follow-up. The MVP is read-only from `nf`'s side.

These replace two parts of the original brief. The connection baseline from PR #90 (the read-only startup options) no longer applies to Toolbox sources, because the connection settings now belong to the Toolbox file. The brief's `kind: toolbox` becomes `type: toolbox`, because `nf.yaml` names a source's kind with `type:`.

## Configuration

```yaml
sources:
  shop:
    type: toolbox
    file: tools.yaml        # a Toolbox file, relative to nf.yaml
    source: shop-pg         # the source in it; optional when the file has exactly one source
    block:                  # optional, checked by nf before a call reaches the sidecar
      statements: [COPY]
    restricted:             # optional, as on any source
      - public.customers.email
```

`nf` reads the file with the loader it already has for Toolbox files. That loader reads Toolbox's flat format, fills in `${NAME}` and `${NAME:default}` as Toolbox does, and refuses the older `sources:` map with a pointer to Toolbox's `migrate` command. `nf` passes the sidecar the source's document and the documents of every tool whose `source` is that source, with their variables filled in. Fields that `nf`'s loader does not model, such as `connectTimeout`, TLS `queryParams` or `queryExecMode`, reach Toolbox unchanged, because the sidecar decodes the documents with Toolbox's own decoder.

The MVP takes the definition from a file only. Writing a Toolbox source inline in `nf.yaml` is a small addition later, but it would mix two variable syntaxes in one file, and a file is what Toolbox users already have.

The existing Toolbox import does not change. A file listed under `toolbox:` in `nf.yaml`, or passed with `--tools-file`, still turns its Postgres sources into native `postgres` sources, whose tools `nf` runs itself. `type: toolbox` is the new path, in which Toolbox runs everything.

## The protocol

One sidecar process serves one source and holds one database connection, as the JDBC bridge does. Every request carries an `id`, and the sidecar may answer out of order. While a statement runs, the sidecar keeps reading requests, so that `cancel` can reach it.

| Method | What it does |
|---|---|
| `initialize` | `nf` sends the protocol version, the source document and its tool documents. The sidecar decodes them, opens the connection with Toolbox's `Initialize`, and returns the dialect card, the identity, Toolbox's own `IsReadOnly()` answer for the source, and the list of tools with their parameters |
| `execute` | Runs one statement with parameters, a row limit, a deadline and a call id. Returns typed columns (with each column's origin table where the engine reports one), rows in the contract's wire values, and whether the result was cut off |
| `describe` | Prepares a statement without running it and returns its columns |
| `explain` | Returns the optimizer's estimate and plan |
| `catalog` | One method with a `kind` of `schemas`, `tables`, `columns` or `keys`, returning the contract's catalog rows |
| `cancel` | Stops the statement of one call id, or every statement when none is given |
| `tools/call` | Runs one attached tool with Toolbox's `Invoke` and returns its result as Toolbox gives it |
| `shutdown` | Closes the connection; the sidecar then exits |

Errors are JSON-RPC errors whose `data` holds the contract's error shape: the common `code` (`UNKNOWN_COLUMN`, `SYNTAX`, `READ_ONLY`, `TIMEOUT` and the rest), the SQLSTATE, the position and the candidate names. The sidecar does this mapping, because it knows the engine. The protocol is written down in a new file, `spec/toolbox-protocol.md`, and `spec/adapter.d.ts` does not change.

The dialect card still exists, but the sidecar supplies it. It holds facts the agent needs in order to write correct SQL, such as the parameter style, identifier quoting and the limit syntax, and it is not policy. The identity is reported in every envelope, together with Toolbox's read-only answer, so that a person can see what the run was allowed to do. `nf` does not refuse a source because its identity could write.

## What nf still checks

Before a call goes to the sidecar, `nf` applies everything that belongs to the script or that the user configured in `nf.yaml`: one statement per call, the run's row, time and call budgets, the source's `block:` list, and its `restricted:` columns. Restricted columns need each result column's origin, which the Postgres sidecar reports from pgx's field descriptions. A future engine that cannot report origins would refuse a source with restricted columns, as the runtime already does for any adapter without `columnOrigin`.

Two questions about the read path need your answer, because they decide how far "the source is the contract" goes:

- **The engine's default guard.** Today the PostgreSQL card lists routines with side effects, such as `dblink` and `pg_sleep`, which `nf` refuses in observe mode. Under the new principle the sidecar could report an empty list and leave that protection to the identity and to `block:`, or it could report PostgreSQL's usual list as an engine fact. I recommend the empty list, with `docs/toolbox.md` showing a recommended `block:` for PostgreSQL. That keeps all policy either in the Toolbox file or in `nf.yaml`, where a person can see it.
- **The read-only transaction.** The contract's `execute` is the read path. I recommend that the sidecar run each `execute` inside the engine's read-only transaction where the engine has one (`BEGIN TRANSACTION READ ONLY` on PostgreSQL), since that is the engine enforcing read-only rather than `nf`. Tools are different: a tool runs exactly as Toolbox runs it, because the Toolbox file defines what a tool does.

## Tools

At `initialize` the sidecar decodes each tool document with Toolbox's own `tools.DecodeConfig` and `Initialize`, and it returns each tool's name, description and parameters from the tool's `Manifest`. A script calls one as `tools.<name>({ ... })`, `nf` checks the call against the run's budgets and records it in the evidence, and the sidecar runs it with `Invoke`. Toolbox returns a tool's rows without column types, so a tool's result carries no column types in the envelope.

In the MVP the sidecar refuses two kinds of tool and lists them in the envelope's warnings: tools that need an `authService`, because Toolbox verifies their tokens in its server, which the sidecar does not include; and tools whose parameters need an embedding model. Both are follow-ups.

## Lifecycle

`nf` starts the sidecar when the source first connects and stops it when the adapter closes, in the same way it runs the JDBC bridge. It sends `initialize` on standard input, so passwords never appear in arguments or the environment. It keeps the last lines of the sidecar's standard error and adds them to the error when the process exits unexpectedly. It removes secrets from any message it reports, and it kills the process if `nf` itself exits. A sidecar whose standard input closes shuts down. A missing sidecar binary is `BAD_CONFIG`, with the build command in the message.

## Go side

The sidecar is its own Go module in `toolbox/sidecar/`. Its module path is `github.com/googleapis/mcp-toolbox/nfsidecar`, with a `replace` directive that points at the submodule. Go lets only packages under `github.com/googleapis/mcp-toolbox/` import Toolbox's `internal/` packages, and a spike confirmed that this arrangement builds without changing Toolbox. It is the same arrangement `gopls` uses. The module path is never published.

It imports these Toolbox packages:

- `internal/sources` and `internal/sources/postgres`, to decode and open the source
- `internal/tools` and the 24 `internal/tools/postgres*` packages, which register the Postgres tool types
- `internal/util/parameters`, to turn a script's arguments into a tool's parameter values

It does not import `internal/server` or the MCP server. Everything the protocol needs from the source is public: `PostgresPool()` returns pgx's pool, from which the sidecar holds one connection, reads typed field descriptions with each column's table and attribute number, and cancels a statement with pgx's `CancelRequest`.

**No change to Toolbox's code is needed.** The first draft needed one patch, for a Toolbox bug in `BuildPostgresURL` that corrupts any `queryParams` value containing a space. That patch was only needed to pass `nf`'s startup options through Toolbox's URL, and in this design `nf` passes none, so the bug is no longer on `nf`'s path. It is still worth reporting upstream as a separate issue.

All PostgreSQL knowledge on the Go side sits in one file: the card, the identity query, the catalog queries, the SQLSTATE mapping and the conversion of values to the contract's wire values. A later engine adds a file beside it. The MVP does not build a generic layer for other engines in advance.

## Build

`npm run build:toolbox` runs `scripts/build-toolbox.sh`, which initialises the submodule if needed and writes the binary to `.nf/toolbox/nf-toolbox-sidecar` in `nf`'s own folder, which git already ignores. `NF_TOOLBOX_DIR` overrides the folder, as `NF_MAPEPIRE_DIR` does for the JDBC bridge. Toolbox v1.19.0 requires **Go 1.27.4 or newer**. An older Go 1.21 or later that may switch toolchains (the default, `GOTOOLCHAIN=auto`) downloads 1.27.4 by itself, which is what happened on this machine with Go 1.27.3. The first build downloads Toolbox's modules and takes about a minute.

The submodule is `vendor/mcp-toolbox`, pinned to tag **v1.19.0** (commit `e396fc7d4787ac3aaa9b369764d91e4f9241ba9e`, released 2026-12-04). It was the latest release when this work started, and a tagged release is a fixed point to rebase onto later.

## Tests

- **Existing coverage.** `npm run test:toolbox` runs the in-process files of `test/pg` with a vitest setup file that, for those files only, replaces `connectPostgres` with a connection through a `type: toolbox` source and the real sidecar. Some tests cannot pass on this path by design: the change tests (no writer yet), the effects analysis (a native-adapter feature), and any test that expects the PostgreSQL default guard if you choose the empty one. Test files that start the built `nf` command against `examples/nf.yaml` need a toolbox variant of that configuration. The final report will name every `test/pg` file and say whether it ran, and why not where it did not.
- **New tests** against `normalform-postgres-1`: the protocol's handshake and each method; configuration errors; a `block:` list and a `restricted:` column on a toolbox source; a tool called from a script; a refused tool that needs an `authService`; cancel and deadline; and a sidecar that exits mid-run, giving a clean error with its log tail.
- `npm test` and `npm run typecheck` stay free of Go. The toolbox tests run only in `test:toolbox`, as the Mapepire tests run only in `test:mapepire`.

User-facing docs change with the feature: `docs/toolbox.md`, `docs/reference.md`, `docs/security.md` (how the safety model differs for a Toolbox source), `docs/dbs/` for PostgreSQL, and the skill.

## Left out of the MVP

- Every Toolbox source type other than `postgres`, including the other PostgreSQL-family types (`cloudsql-postgres`, `alloydb-postgres`, `cockroachdb`, `yugabytedb`), which would reuse most of the Postgres file.
- A writer source, and so propose and apply.
- Tools that need an `authService` or an embedding model.
- Inline Toolbox definitions in `nf.yaml`.
- Toolbox's OpenTelemetry tracing; the sidecar passes Toolbox a no-op tracer.
- Routing the existing `toolbox:` list and `--tools-file` imports through the sidecar.

## For approval

1. The protocol as described: the adapter contract plus tool methods, over JSON-RPC 2.0 with an `initialize` handshake, written down in `spec/toolbox-protocol.md`.
2. An empty default guard for Toolbox sources, with a recommended `block:` in the docs.
3. Each `execute` run in the engine's read-only transaction, while tools run exactly as Toolbox runs them.
4. Toolbox definitions from a file only, in the MVP.
