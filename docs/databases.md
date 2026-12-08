# Databases

Each database `nf` can reach is a **source** in `nf.yaml`. This page shows how to configure a source for each of the three drivers. Every field is listed in the [reference](reference.md#config).

| Driver | Use it for | Parameters (`-p`) | Read-only enforced by |
|---|---|---|---|
| `postgres` | PostgreSQL and databases that speak its protocol | Yes, `$1`, `$2` | A read-only transaction |
| `db2i` | Db2 for i, through the Mapepire server on the IBM i | Yes, `?` | The driver's read-only access |
| `command` | Any database with a command-line client (SQLite, DuckDB, MySQL and others) | No | The client's own flag or the database user |

## PostgreSQL

Give the connection as a URL:

```yaml
sources:
  shop:
    driver: postgres
    url: postgres://reader:${PGPASSWORD}@db.example.com:5432/shop
```

You can also give the fields separately (`host`, `port`, `user`, `password`, `database`). `nf` passes them, and anything under `options`, straight to node-postgres:

```yaml
sources:
  shop:
    driver: postgres
    host: db.example.com
    user: reader
    password: ${PGPASSWORD}
    database: shop
    options:
      application_name: nf
      statement_timeout: 30000
```

A query returns JSON like this:

```console
$ nf sql shop --json "SELECT id, status, order_date FROM orders ORDER BY id LIMIT 2"
[
{"id":1,"status":"shipped","order_date":"2024-09-01"},
{"id":2,"status":"open","order_date":"2025-02-17"}
]
-- 2 rows (14 ms)
```

## Db2 for i

The `db2i` driver connects over TLS to the [Mapepire](https://mapepire-ibmi.github.io/) server, which must already be running on the IBM i (port 8076 by default). You need no Java on your own machine. Like every source, it is read-only unless you set `readOnly: false`.

```yaml
sources:
  ibmi:
    driver: db2i
    host: ibmi.example.com
    user: ${DB2I_USER}
    password: ${DB2I_PASS}
    options:
      libraries: [SAMPLE]
      naming: sql
```

Everything under `options` goes to the JDBC connection as properties. In this example, `libraries` sets the library list that unqualified table names resolve against, and `naming: sql` lets you write `SAMPLE.EMPLOYEE` rather than `SAMPLE/EMPLOYEE`. If Node.js doesn't trust the server's certificate, set `ca` to the path of its CA certificate.

> **Note:** each call opens a new connection, which takes about 600 ms to a remote IBM i. Run independent calls in parallel (see [Scripts](scripts.md)) to hide most of it.

## Any other database

The `command` driver runs the database's own client, writes the SQL to its standard input, and reads what it prints. Set `output` to the format the client prints: `json` (the default), `ndjson`, `csv` or `tsv`.

```yaml
sources:
  lite:
    driver: command
    command: [sqlite3, -readonly, -json, ./shop.db]
  duck:
    driver: command
    command: [duckdb, -readonly, -json, ./shop.duckdb]
  my:
    driver: command
    command: [mysql, -h, db.example.com, -u, reader, --batch, shop]
    output: tsv
```

`nf` prints the rows in its own formats, whatever the client printed:

```console
$ nf sql lite --json "SELECT name FROM regions ORDER BY name LIMIT 2"
[
{"name":"Central"},
{"name":"East"}
]
-- 2 rows (9 ms)
```

A command source has two limits:

- It **cannot bind parameters**, so a script must put values in the SQL itself and quote them.
- It **cannot set `readOnly`**. Put the client's read-only flag in `command`, or connect as a user that can only read. See [Security](security.md).

## Secrets

Any value can use `${NAME}` or `${NAME:-default}`. `nf` takes the value from the environment, or from a `.env` file beside `nf.yaml` when the environment doesn't set it. Keep passwords in `.env` and leave `.env` out of version control.

## Check it works

List the sources, then run a query against each one:

```console
$ nf sources
name   driver    access
shop   postgres  read-only
ibmi   db2i      read-only
lite   command   set by the command
$ nf sql ibmi --json "VALUES 1"
[
{"00001":1}
]
-- 1 row (612 ms)
```

A line that shows `error` in the `driver` column names what is wrong with that source.

## Next steps

- [Scripts](scripts.md): combine calls into bash or TypeScript scripts.
- [Security](security.md): what read-only protects on each driver.
