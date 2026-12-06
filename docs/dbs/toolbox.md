# MCP Toolbox sources

`nf` can read a database through [MCP Toolbox for Databases](https://mcp-toolbox.dev), so the `tools.yaml` your team already keeps stays the one place that defines the connection. A script reads the source with `sql` and `catalog`, and calls the file's tools as `tools.<name>({ ... })`.

| | |
|---|---|
| Source type | `type: toolbox` |
| Engines | PostgreSQL and [MySQL](#mysql) |
| Level | 2: reads, describes and explains. There is no writer, so `propose` and `apply` are refused |
| Status | Experimental. See [Databases](../README.md#databases) for the native adapters |

## How it works

For each `type: toolbox` source, `nf` starts the Toolbox sidecar, a small Go program that opens the source with Toolbox's own code and answers `nf` over MCP on standard input and output. `nf` starts and stops it with the run.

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

## What you need

- `nf` built in a clone of this repository, as the [quickstart](../quickstart.md#build-nf) describes.
- Go 1.27.4 or newer. Go 1.21 or newer downloads 1.27.4 itself.
- A Toolbox file whose source signs on as a role that only reads, as [PostgreSQL](postgres.md#set-up-the-identity) describes.

## Build the sidecar

```bash
npm run build:toolbox
```

The command writes `.nf/toolbox/nf-toolbox-sidecar`. The first build takes about a minute. Run it again after you pull a new version of `nf`.

## Add the source

The example uses the quickstart's sample shop. Its Toolbox file, [examples/toolbox/tools.yaml](../../examples/toolbox/tools.yaml), defines the source:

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

Toolbox writes a default as `${NAME:default}`, with one colon. `nf.yaml` uses `${NAME:-default}`.

Name the file and its source in `nf.yaml`:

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

| Field | What it does |
|---|---|
| `file` | The Toolbox file, relative to `nf.yaml` |
| `source` | The source in that file. Optional when the file has one |
| `block` | Statements and routines `nf` refuses. Copy the full list from [examples/toolbox/nf.yaml](../../examples/toolbox/nf.yaml), because a Toolbox source has no built-in [guard](../reference.md#the-guard-of-observe-mode) |
| `allowWritableReader` | Accepts a user that may write. See [Security](../security.md#allowwritablereader) |

## Check the connection

```bash
npx nf sources --check --config examples/toolbox/nf.yaml
```

The source shows `"ok": true` and the reading identity. If the sidecar is not built, the check fails with `BAD_CONFIG`.

## Run a script

[examples/toolbox/region-revenue.ts](../../examples/toolbox/region-revenue.ts) calls the file's `region-revenue` tool and checks it with `sql`:

```ts
const [fromTool] = await tools["region-revenue"]({ region: "Central" });
const [fromSql] = await sql`SELECT SUM(l.amount)::float AS revenue FROM ... WHERE r.name = 'Central'`;
```

```bash
npx nf run examples/toolbox/region-revenue.ts --config examples/toolbox/nf.yaml
```

The envelope's `result` is `{ "tool": 2912040.92, "sql": 2912040.92 }`, and its evidence holds the tool call and the statement.

## How a Toolbox source differs

| | `type: postgres` | `type: toolbox` |
|---|---|---|
| Connection defined in | `nf.yaml` | The Toolbox file |
| Writer, `propose` and `apply` | Yes | No |
| Guard of observe mode | Built in | None: use `block:` |
| Functions and views that act outside the transaction | Refused | Not checked |
| `statementTimeoutMs`, `poolSize`, `ssl` | In `nf.yaml` | Toolbox's own settings |
| Toolbox tools | Through the [`toolbox:` import](../toolbox.md), run by `nf` | Run by Toolbox |

A tool from the file runs as Toolbox runs it:

- outside `nf`'s read-only transaction and the block list;
- with untyped columns, so `nf` reads the types off the values;
- not at all on a source with `restricted:` columns, which stops with `BAD_CONFIG`.

A tool that needs an `authService` or an embedding model is left out, and the envelope's `warnings` names it. [Security](../security.md#toolbox-sources) says what this means for a tool such as `postgres-execute-sql`.

## MySQL

A `type: mysql` source works the same way. [examples/toolbox/mysql/](../../examples/toolbox/mysql/) holds a Toolbox file, an `nf.yaml` and the revenue script:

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

Give it an account that holds only `SELECT`, and copy the `block:` list from [examples/toolbox/mysql/nf.yaml](../../examples/toolbox/mysql/nf.yaml), which blocks statements such as `KILL` and `GET_LOCK`.

```bash
npx nf run examples/toolbox/mysql/region-revenue.ts --config examples/toolbox/mysql/nf.yaml
```

The result matches PostgreSQL's. MySQL differs in these ways:

| | PostgreSQL | MySQL |
|---|---|---|
| Parameters | `$1`, `$2` | `?` |
| What refuses a write | A read-only transaction | A read-only session on a connection used for one statement |
| `restricted:` columns | Supported | Refused, because MySQL does not report each column's table |
| `describe` | Prepares the statement | Runs it with `LIMIT 0`, stopped after 5 seconds |
| `multiStatements: true` in `queryParams` | Not applicable | Refused |

To try it locally, start MySQL 8.4 and seed the shop with the accounts `nf_reader` and `nf_rw`:

```bash
podman run -d --name normalform-mysql -e MYSQL_ROOT_PASSWORD=nf-admin-dev -p 127.0.0.1:53306:3306 docker.io/library/mysql:8.4
```

```bash
node scripts/mysql-db.mjs shop
```

Use `docker` if you don't have Podman, and set `NF_MYSQL_CONTAINER` if the container has another name.

## Next steps

- [Reference](../reference.md#fields) lists the fields of a `type: toolbox` source.
- [Security](../security.md#toolbox-sources) lists what a Toolbox source protects.
- [Use an MCP Toolbox tools.yaml](../toolbox.md) runs a file's tools on a native `postgres` source.
