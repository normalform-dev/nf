# MCP Toolbox sources

This page connects `nf` to a database through [MCP Toolbox for Databases](https://mcp-toolbox.dev), so that the Toolbox `tools.yaml` your team already keeps stays the one place that defines the connection. At the end, a script reads the source with `sql` and `catalog` as it would any other, and calls the file's Toolbox tools as `tools.<name>({ ... })`.

We'll do this in three parts: build the sidecar once, add the source to `nf.yaml`, and run a script.

| | |
|---|---|
| Source type | `type: toolbox` |
| Driver | MCP Toolbox's own code, in `nf`'s Toolbox sidecar |
| Engines | PostgreSQL (`type: postgres` in the Toolbox file) and [MySQL](#mysql) (`type: mysql`) |
| Level | 2: reads, describes and explains. A Toolbox source has no writer, so `propose` and `apply` are refused |
| Status | Experimental: the setup and behaviour may still change. See [Databases](../README.md#databases) for the supported ways to connect |

## How it works

`nf` does not read the database itself. For each `type: toolbox` source it starts a small program, the Toolbox sidecar, which opens the source with Toolbox's own code and answers `nf` over the Model Context Protocol (MCP) on its standard input and output. You never start or stop the sidecar: `nf` starts it when a run needs the source and stops it when the run ends.

```mermaid
sequenceDiagram
    participant S as Script
    participant N as nf
    participant T as Toolbox sidecar
    participant D as Database
    N->>T: start with tools.yaml and the source's name
    T->>D: sign on with the file's connection settings
    S->>N: sql`SELECT ...` or tools.my_tool({ ... })
    N->>N: block list, budgets and restricted columns
    N->>T: MCP tool call
    T->>D: the statement, read-only
    D-->>S: rows, through nf's evidence
```

The terms this page uses:

- **Toolbox file**: the `tools.yaml` in Toolbox's flat format, with one YAML document per source or tool.
- **Attached tool**: a `kind: tool` document whose `source` is the source `nf.yaml` names. A script calls it as `tools.<name>`, and the sidecar runs it as Toolbox would.
- **Block list**: the source's `block:` in `nf.yaml`, which `nf` checks before a statement leaves the machine.

## What you need

- `nf` built from a clone of this repository, as the [quickstart](../quickstart.md#build-nf) describes. The installed package does not include the sidecar's source.
- Go 1.27.4 or newer, which `go version` shows. An older Go, from 1.21, downloads 1.27.4 itself during the build.
- A Toolbox file with a `type: postgres` source whose `user` is a role that may only read, as [PostgreSQL](postgres.md#set-up-the-identity) describes. For a `type: mysql` source, see [MySQL](#mysql).

## Build the sidecar

Build it once from the clone's folder:

```bash
npm run build:toolbox
```

The command prints the binary's path, `.nf/toolbox/nf-toolbox-sidecar`. The first build downloads Toolbox's Go modules and takes about a minute. Run it again after you pull a new version of `nf`.

## Add the source

This page uses the sample shop from the [quickstart](../quickstart.md). The Toolbox file is [examples/toolbox/tools.yaml](../../examples/toolbox/tools.yaml); its source looks like this:

```yaml
kind: source
name: shop-pg
type: postgres
host: ${NF_PGHOST:127.0.0.1}
port: ${NF_PGPORT:54329}
database: ${NF_PGDATABASE:shop}
user: nf_reader
password: ${NF_READER_PASSWORD:nf-reader-dev}
```

The file follows Toolbox's rules, so a default is written `${NAME:default}` with one colon, where `nf.yaml` writes `${NAME:-default}`.

Name the file and its source in `nf.yaml`, with a block list:

```yaml
sources:
  shop:
    type: toolbox
    file: tools.yaml
    source: shop-pg
    block:
      statements: [DO]
      routines: [dblink, dblink_exec, pg_advisory_lock, pg_try_advisory_lock, query_to_xml]
```

`file` is relative to `nf.yaml`, and `source` may be left out when the file has one source. `nf` refuses a Toolbox source whose user may write, as it does any source; set `allowWritableReader: true` on it only if you accept the read-only transaction as the one guard, as [Security](../security.md#allowwritablereader) explains. Copy the full `block:` list from [examples/toolbox/nf.yaml](../../examples/toolbox/nf.yaml): it holds the routines that [the guard of observe mode](../reference.md#the-guard-of-observe-mode) refuses on a `postgres` source, which a Toolbox source does not refuse without it.

## Run a script

[examples/toolbox/region-revenue.ts](../../examples/toolbox/region-revenue.ts) calls the file's `region-revenue` tool and checks its answer with `sql`:

```ts
const [fromTool] = await tools["region-revenue"]({ region: "Central" });
const [fromSql] = await sql`SELECT SUM(l.amount)::float AS revenue FROM ... WHERE r.name = 'Central'`;
```

Run it:

```bash
npx nf run examples/toolbox/region-revenue.ts --config examples/toolbox/nf.yaml
```

The envelope's `result` shows the same revenue twice, `{ "tool": 2912040.92, "sql": 2912040.92 }`, and its evidence holds a `tool` entry with the tool's arguments and a `sql` entry with the statement.

## Check it works

`nf sources --check` starts the sidecar, signs on and checks the identity, as a run does:

```bash
npx nf sources --check --config examples/toolbox/nf.yaml
```

The source shows `"ok": true` and the reading identity. When the sidecar is not built, the check fails with `BAD_CONFIG` and says to run `npm run build:toolbox`.

## How a Toolbox source differs

| | `type: postgres` | `type: toolbox` |
|---|---|---|
| Where the connection is defined | `nf.yaml` | The Toolbox file |
| Writer, `propose` and `apply` | Yes | No |
| Guard of observe mode | The card's list | Empty: use `block:` |
| Functions and views that act outside the transaction | Found at sign-on and refused | Not checked |
| `statementTimeoutMs`, `poolSize`, `ssl` in `nf.yaml` | Yes | No: Toolbox's own settings apply |
| Toolbox tools | Through the [`toolbox:` import](../toolbox.md), which `nf` runs itself | Attached tools, which Toolbox runs |

An attached tool runs as Toolbox runs it: outside `nf`'s read-only transaction, without the block list, and with its rows read whole and then cut at the call's limit. Its columns carry no types from the database, so `nf` reads them off the values. A source with `restricted:` columns cannot have attached tools, because their results do not say which columns they read; a run on such a source stops with `BAD_CONFIG`. [Security](../security.md#toolbox-sources) says what this means for a tool such as `postgres-execute-sql`. A tool that needs an `authService` or an embedding model is left out, and the envelope's `warnings` names it.

## MySQL

A `type: mysql` source in the Toolbox file works the same way. [examples/toolbox/mysql/](../../examples/toolbox/mysql/) holds a Toolbox file, an `nf.yaml` and the revenue script for the sample shop in MySQL. Its source looks like this:

```yaml
kind: source
name: shop-mysql
type: mysql
host: ${NF_MYSQL_HOST:127.0.0.1}
port: ${NF_MYSQL_PORT:53306}
database: ${NF_MYSQL_DATABASE:shop}
user: ${NF_MYSQL_USER:nf_reader}
password: ${NF_MYSQL_PASSWORD:nf-reader-dev}
```

Give the source a MySQL account that holds `SELECT` alone, and copy the `block:` list from [examples/toolbox/mysql/nf.yaml](../../examples/toolbox/mysql/nf.yaml), which blocks the statements and routines that reach other sessions or the server's files, such as `KILL` and `GET_LOCK`. Then run the script as on PostgreSQL:

```bash
npx nf run examples/toolbox/mysql/region-revenue.ts --config examples/toolbox/mysql/nf.yaml
```

The result is `{ "tool": 2912040.92, "sql": 2912040.92 }`, the same revenue as on PostgreSQL. A MySQL source differs from a PostgreSQL one in these ways:

| | `type: postgres` | `type: mysql` |
|---|---|---|
| Parameters | `$1`, `$2` | `?` |
| What refuses a write | A read-only transaction | A read-only session on a connection that serves one statement and is then closed |
| `restricted:` columns | Kept for `sql` and `catalog` | Refused with `BAD_CONFIG`, because MySQL's results do not say which table column each column reads |
| `describe` | Prepares the statement | Runs it with `LIMIT 0`, which reads no row, unless it has a `WITH` clause or derived table that MySQL builds first; describe then stops after 5 seconds |
| `queryParams: { multiStatements: true }` | Not applicable | Refused with `BAD_CONFIG`, because a second statement could turn the session's read-only setting off |

To try it on your machine, start MySQL 8.4 in a container that listens on 127.0.0.1 only, then seed the shop and its two accounts, `nf_reader` and `nf_rw`, with fixed test passwords:

```bash
podman run -d --name normalform-mysql -e MYSQL_ROOT_PASSWORD=nf-admin-dev -p 127.0.0.1:53306:3306 docker.io/library/mysql:8.4
```

```bash
node scripts/mysql-db.mjs shop
```

The second command prints the row counts of the four tables. Use `docker` in place of `podman` if that is what you have, and set `NF_MYSQL_CONTAINER` when the container has another name.

## Next steps

- [Reference](../reference.md#fields) lists the fields of a `type: toolbox` source.
- [Security](../security.md#toolbox-sources) lists what a Toolbox source protects and what it does not.
- [Use an MCP Toolbox tools.yaml](../toolbox.md) explains the other way to use a Toolbox file, where `nf` reads its `postgres-sql` tools itself and signs on with its own adapter.
