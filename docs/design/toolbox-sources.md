# Design note: `type: toolbox` sources over an MCP Toolbox sidecar

Status: proposed, waiting for approval. Branch `feat/toolbox-sources`.

## Summary

A `type: toolbox` source lets `nf` reach PostgreSQL through the connection code of MCP Toolbox for Databases. A small Go sidecar decodes a Toolbox source definition with Toolbox's own `postgres` source package, opens the connection with Toolbox's own `Initialize`, and then hands that already-authenticated connection to `nf`'s existing PostgreSQL adapter by relaying the PostgreSQL wire protocol over a private Unix socket.

The brief suggested a stdio JSON-RPC protocol. This note proposes the wire relay instead, because it lets the native adapter run without a single changed line. Its card, guard, effects analysis, restricted columns, read-only transaction and cancel all apply by construction, so the statement policy and connection baseline from PR #90 hold unchanged, and the existing `test/pg` suite can run against the sidecar as it is. The section on the protocol choice explains why the alternatives cost more.

## What was checked before writing this

- The Toolbox submodule is at `vendor/mcp-toolbox`, pinned to tag **v1.19.0** (commit `e396fc7d4787ac3aaa9b369764d91e4f9241ba9e`, released 2026-12-04). It is the latest release. A tagged release is a fixed point to rebase onto later, and its source format is the one current Toolbox users write.
- Toolbox keeps every source package under `internal/`, which Go lets only packages under `github.com/googleapis/mcp-toolbox/` import. A spike module named `github.com/googleapis/mcp-toolbox/nfsidecar`, with a `replace` directive pointing at the submodule, built and imported `internal/sources/postgres` without any change to Toolbox. This is the arrangement `golang.org/x/tools/gopls` uses to import `golang.org/x/tools/internal`. The module path is never published, so it claims nothing outside this repository.
- The Postgres source returns a `*pgxpool.Pool` (`PostgresPool()`). From it the sidecar can take one connection and call pgx's public `Hijack()`, which returns the socket together with the backend's process id, its cancel key and the server's parameter statuses.
- The spike found a bug in Toolbox. `BuildPostgresURL` encodes `queryParams` with `url.Values.Encode`, which writes a space as `+`, but pgx 5.13 decodes connection URLs with libpq's rules, where `+` is a literal plus sign. Any `queryParams` value that contains a space is therefore corrupted. The value `nf` needs to pass, `options=-c default_transaction_read_only=on -c TimeZone=UTC ...`, contains spaces, and PostgreSQL refused it with `unrecognized configuration parameter "+default_transaction_read_only"`. With a one-line fix the setting arrived intact.

## How a connection works

The sidecar is one process per source. `nf` starts it when the source connects and stops it when the adapter closes.

1. `nf` reads the source's Toolbox definition, fills in its `${VAR}` references, and starts the sidecar. It writes one JSON line to the sidecar's standard input, holding the reader definition, the writer definition when the source has a writer, and a random token for this process. Passwords travel only in this line, never in arguments or environment variables.
2. The sidecar decodes each definition with `sources.DecodeConfig("postgres", ...)`, which is Toolbox's own decoder and field validation. If a definition is invalid, it writes `{"error": ..., "code": "BAD_CONFIG"}` and exits, and `nf` reports `BAD_CONFIG` naming the source. Otherwise it creates a directory that only the current user can open (mode 0700), listens on a Unix socket inside it, and writes `{"ready": true, "socket": "<dir>", "port": 5432}`.
3. `nf` calls the unchanged `connectPostgres()` with `host` set to that directory, `user` set to each definition's user, and the token as the password.
4. When node-postgres connects, the sidecar reads its startup message, asks for the password, and compares it with the token. It picks the reader or writer definition by the startup `user`. It copies the client's `options` and `application_name` into the definition's `queryParams`, after any `options` the definition already sets, so that `nf`'s read-only baseline comes last and wins. Then it calls Toolbox's `Initialize`, takes the pool's single connection, and hijacks it.
5. The sidecar sends node-postgres the messages that end a normal sign-on: authentication OK, the real server's parameter statuses, the real backend process id and cancel key, and ready-for-query. After that it copies bytes in both directions until either side closes, so every query, error and cancel is ordinary PostgreSQL traffic.
6. When `nf` closes its standard input, or `nf` exits and kills the process, the sidecar closes every connection and removes its socket directory. `nf` also keeps the last lines of the sidecar's standard error and adds them to the error when the process exits unexpectedly, as the JDBC bridge client does.

Because the backend process id is real, the native adapter's `pg_cancel_backend` cancel, its per-statement `SET LOCAL statement_timeout`, and its `BEGIN TRANSACTION READ ONLY` all work exactly as they do on a direct connection.

## Errors

Database errors pass through unchanged as PostgreSQL error messages, so the native adapter maps their SQLSTATEs as it does today. A connection the sidecar cannot open, such as one with a wrong password or an unreachable host, reaches node-postgres as a PostgreSQL error carrying the original SQLSTATE (for example `28P01`), with passwords removed from the text. The native adapter then reports it as a failed sign-on, as on a direct connection. A wrong token gets `28P01` from the sidecar itself. A definition Toolbox rejects is `BAD_CONFIG` at start, and a missing sidecar binary is `BAD_CONFIG` with the build command in the message, as a missing Mapepire jar is today.

## Go side

The sidecar lives in `toolbox/sidecar/` as its own Go module and imports only these Toolbox packages:

- `internal/sources` for `DecodeConfig` and the `Source` interface
- `internal/sources/postgres` for the source itself

It does not import `internal/server`, the tools or the MCP server. pgx and its `pgproto3` package come in through Toolbox's own `go.mod`, at the versions Toolbox pins.

There is one Go change, the URL-encoding fix in `BuildPostgresURL`, which replaces `+` with `%20` in the encoded query. It is a genuine Toolbox bug, so it can go upstream as it is. It lives in one file, `toolbox/patches/0001-postgres-url-encode-spaces.patch`. A submodule cannot carry local commits, so the build applies the patch to a copy of `postgres.go` and passes that copy to `go build -overlay`. The submodule's working tree stays clean, and rebasing onto a later Toolbox means checking whether that one patch still applies, or whether upstream has fixed the bug.

A post-connect `SET` would avoid the patch, but `RESET default_transaction_read_only` would undo it and return the session to the server's default. A startup option is the value `RESET` returns to, which is why the native adapter uses one, and why the sidecar should too.

## Configuration

`nf.yaml` names a source's kind with `type:`, so the new source is `type: toolbox` rather than the `kind: toolbox` the brief used. It takes the definition either from a Toolbox file or written inline:

```yaml
sources:
  shop:
    type: toolbox
    definition: tools.yaml      # a Toolbox file, relative to nf.yaml
    source: shop-pg             # the source in that file; optional when it holds one postgres source
    writer:                     # optional; makes the source level 3, as on a postgres source
      user: nf_writer
      password: ${NF_WRITER_PASSWORD}

  shop-inline:
    type: toolbox
    definition:                 # one Toolbox source, written in place
      type: postgres
      host: ${PGHOST:-127.0.0.1}
      port: 54329
      database: shop
      user: nf_reader
      password: ${NF_READER_PASSWORD}
```

A file is read with the loader `nf` already uses for Toolbox files. That loader accepts Toolbox's flat format, which v1.19 writes, fills in `${NAME}` and `${NAME:default}` the way Toolbox does, and refuses the older `sources:` map with a pointer to Toolbox's `migrate` command. An inline definition is part of `nf.yaml`, so its variables use `nf.yaml`'s own `${NAME:-default}` form, like every other field there. Either way the sidecar receives the definition's complete fields, so Toolbox settings that `nf`'s own loader does not model, such as `connectTimeout` or TLS `queryParams`, still reach Toolbox. Only `type: postgres` is accepted.

A Toolbox definition holds one user, while the write path needs a second identity. `writer:` therefore takes a user and a password, as on a `postgres` source, and the sidecar uses the reader's definition with those credentials in place of the reader's. The writer must be a different role from the reader, because the sidecar tells them apart by user name.

The source also takes `restricted`, `notes` and `block`, which work exactly as on a `postgres` source. `nf sources` lists it with type `toolbox` and engine `postgresql`.

This does not change the existing Toolbox import. A file listed under `toolbox:` in `nf.yaml`, or passed with `--tools-file`, still turns its sources into native `postgres` sources and its tools into script tools. `type: toolbox` is a separate, explicit choice to connect through Toolbox's Go code.

## Build

`npm run build:toolbox` runs `scripts/build-toolbox.sh`. The script initialises the submodule if needed, applies the patch through the overlay, and writes the binary to `.nf/toolbox/nf-toolbox-sidecar` in `nf`'s own folder, which git already ignores. `NF_TOOLBOX_DIR` overrides the folder, as `NF_MAPEPIRE_DIR` does for the JDBC bridge. Toolbox v1.19.0 requires **Go 1.27.4 or newer**. An older Go 1.21+ that is allowed to switch toolchains (the default, `GOTOOLCHAIN=auto`) downloads 1.27.4 by itself, which is what happened on this machine with Go 1.27.3. The first build downloads Toolbox's Go modules and takes about a minute.

## Tests

- **Existing coverage.** A new `npm run test:toolbox` runs the in-process `test/pg` files with a vitest setup file that replaces `connectPostgres` for those test files only. The replacement builds a Toolbox definition from the test's settings and connects through the real `type: toolbox` path, sidecar included. Test files that start the built `nf` command and read `examples/nf.yaml` cannot be redirected that way. For those I will either add a toolbox variant of the example configuration or list them as not covered, and the final report will name each file and which way it went.
- **New tests**, against `normalform-postgres-1`: configuration parsing for both forms; sign-on and identity through the sidecar; a wrong token refused with `28P01`; a sidecar that exits mid-run giving a clean error with its log tail; a `block:` list on a toolbox source refusing a statement; `nf sources --check` on a toolbox source; and the URL patch keeping the read-only setting.
- `npm test` and `npm run typecheck` stay free of Go. The toolbox tests run only in `test:toolbox`, as the Mapepire tests run only in `test:mapepire`.

User-facing docs change with the feature: `docs/toolbox.md`, `docs/reference.md` (the source fields), `docs/dbs/` for PostgreSQL, and the skill.

## Alternatives considered

- **Use the Mapepire adapter's PostgreSQL profile with a JSON protocol.** The sidecar could speak the line-delimited protocol `nf` already speaks to the JDBC bridge. That profile, however, is shaped by JDBC: it uses `?` parameters, contract 1.0, no column origin (so no restricted columns), no effects analysis, and it refuses dollar quotes. `test/pg` could not run through it, and the Go side would have to imitate JDBC type codes and `DatabaseMetaData` row layouts.
- **A new adapter over a new JSON-RPC protocol.** This needs a third copy of the PostgreSQL card, identity SQL, catalog SQL, type mapping and error mapping, or new exports from the native adapter, which the brief asked not to change. It is several hundred lines of TypeScript and Go that would drift from the native adapter over time.

The relay is the smallest of the three. The Go side is a socket, a handshake and two copy loops, and the TypeScript side is a launcher that hands `connectPostgres` a host and a token.

## Left out of the MVP

- Every Toolbox source type other than `postgres`, including `cloudsql-postgres` and `alloydb-postgres`. The relay would carry them without change, but the brief limits this work to Postgres.
- Toolbox settings that act on statements rather than on the connection, `queryExecMode` and `sqlCommenter`, have no effect, because node-postgres sends its own statements. `nf` will report them in the envelope's warnings rather than ignore them silently.
- Toolbox's OpenTelemetry tracing. The sidecar passes Toolbox a no-op tracer.
- Windows, which this sidecar would need a named pipe or a loopback port for, in place of the Unix socket.
- Routing the existing `toolbox:` list and `--tools-file` imports through the sidecar.

## Decisions for approval

1. A PostgreSQL wire relay over a private Unix socket, rather than stdio JSON-RPC.
2. `type: toolbox` in `nf.yaml`, rather than `kind: toolbox`.
3. Toolbox files in the flat format only, as `nf`'s loader reads them today; the older `sources:` map is refused with the `migrate` hint.
4. A `writer:` with its own user and password, reusing the reader's definition, so that the source reaches level 3 and the change tests in `test/pg` run.
5. One Go patch, applied through `go build -overlay`, for the Toolbox URL-encoding bug.
