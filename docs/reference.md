# Reference

## Commands

| Command | What it does |
|---|---|
| `nf sources` | Lists each source with its driver and access (`read-only`, `read-write`, or `set by the command`) |
| `nf sql <source> [SQL]` | Runs one statement and prints its rows. The SQL comes from the argument, from `-f <file>`, or from standard input |
| `nf sql <source>.model [SQL]` | Runs SQLite SQL, read-only, on the source model of `<source>` |
| `nf learn <source>` | Builds the source model from the catalog, a profile of the data and the query log. Works on `postgres` and `db2i` sources |
| `nf about <source> [table]` | Prints the source model: every table with its rows and joins, or one table's columns, profile, joins and wrong names |
| `nf path <source> <from> <to>` | Prints the shortest known chain of joins between two tables, with each hop's cardinality |
| `nf --help` | Prints the help, which is all an agent needs to use `nf` |
| `nf --version` | Prints the version |

## Flags

| Flag | Meaning |
|---|---|
| `-p`, `--param <value>` | Binds a parameter, in order. Repeat it for each one. The marker is `$1`, `$2` on `postgres` and `?` on `db2i`; `command` sources refuse parameters |
| `--json` | Prints a JSON array of row objects. With `nf about` and `nf path`, prints the model's facts as JSON |
| `--ndjson` | Prints one JSON object per line |
| `--csv` | Prints CSV with a header line |
| `-f`, `--file <path>` | Reads the SQL from a file |
| `--config <path>` | Uses this `nf.yaml` instead of searching for one |

With no format flag, `nf` prints TSV. Give at most one format flag.

## Output

`nf` writes the rows to standard output and one status line to standard error:

```console
$ nf sql shop --ndjson "SELECT id, status FROM orders ORDER BY id LIMIT 2"
{"id":1,"status":"shipped"}
{"id":2,"status":"open"}
-- 2 rows (14 ms)
```

| Format | Header | NULL | Notes |
|---|---|---|---|
| TSV (default) | First line | `\N` | Tab, newline and backslash are escaped as `\t`, `\n`, `\\` |
| CSV | First line | Empty field | Quoted as needed |
| JSON | None | `null` | One array; each row is an object keyed by column name |
| NDJSON | None | `null` | One object per line |

When two columns share a name, the JSON key of the second is suffixed (`id`, `id_2`). A write prints `-- N rows affected (M ms)` instead of a row count.

## Exit codes

| Code | Meaning | Standard error shows |
|---|---|---|
| 0 | The statement ran | The status line |
| 1 | The database refused or failed the statement | `nf: error: <message> [SQLSTATE <code>]` |
| 2 | Usage or configuration error | `nf: <message>` |

For example, a write on a read-only source:

```console
$ nf sql shop "UPDATE orders SET status = 'x' WHERE id = 1"
nf: error: cannot execute UPDATE in a read-only transaction [SQLSTATE 25006]
$ echo $?
1
```

## Source model

`nf` keeps two files per source in `.nf/<source>/`, beside the `nf.yaml` that defines the source. The `.nf` folder holds a `.gitignore` that ignores it.

| File | Written by | What it holds |
|---|---|---|
| `log.ndjson` | Every `nf sql` call and every client call | One JSON object per statement: `t`, `sql`, `ok`, `sqlstate`, `error`, `columns`, `rows`, `ms`. Never a row value or a parameter value; `error` is kept only for SQLSTATE class 42 |
| `model.db` | `nf learn`, and `nf about` and `nf path` as they read new log records | A SQLite graph of tables, columns, top values, joins and wrong names |

The graph has two tables, `nodes(id, kind, name, props)` and `edges(src, dst, kind, props)`, where `props` is JSON, and these views:

| View | Columns |
|---|---|
| `tables` | `table_name`, `type`, `row_count`, `estimated`, `pk` |
| `columns` | `table_name`, `column_name`, `type`, `nullable`, `pk`, `is_unique`, `null_fraction`, `distinct_count`, `min_value`, `max_value` |
| `joins` | `from_table`, `from_column`, `to_table`, `to_column`, `kind`, `cardinality`, `declared`, `used`, `last_used`, `inferred`, `from_match`, `to_match`, `verified_at`, `check_sql` |
| `misnames` | `wrong_name`, `kind`, `times`, `last_seen`, `sqlstate`, `nearest` |
| `top_values` | `table_name`, `column_name`, `value`, `count`, `fraction` |

A cardinality of `N:1` means many rows of the `from` table for each row of the `to` table. `from_match` and `to_match` are the fractions of each side's distinct values that exist on the other side. [The source model](source-model.md) lists every node and edge kind and how `nf` learns each one.

`nf about` and `nf path` exit with code 2 when the source has no model yet, and `nf learn` exits with code 2 on a `command` source.

## Value types

`--json`, `--ndjson` and the client return the same values.

| Database type | JSON value | Example |
|---|---|---|
| PostgreSQL `integer`, `smallint` | Number | `42` |
| PostgreSQL `bigint` (such as `COUNT(*)`) | Number when it fits exactly, otherwise string | `11598` |
| PostgreSQL `numeric` (such as `SUM` of a numeric column) | String, so it stays exact | `"2912040.92"` |
| PostgreSQL `date`, `time`, `timestamp` | The text PostgreSQL sends | `"2024-09-01"` |
| Db2 for i `DECIMAL`, `BIGINT` | String | `"1463915.10"` |
| `command` sources | What the client printed | |

## Config

`nf` uses the first `nf.yaml` it finds:

1. The path given with `--config`
2. The path in `$NF_CONFIG`
3. `nf.yaml` in the current folder, or in the nearest parent folder that has one
4. `~/.config/nf/nf.yaml`

The file holds one `sources` map. Every source takes these fields:

| Field | Default | Meaning |
|---|---|---|
| `driver` | Required | `postgres`, `db2i` or `command` |
| `readOnly` | `true` | Set `false` to allow writes. Not allowed on `command` sources |
| `options` | None | Passed unchanged to the driver |

Each driver adds its own connection fields:

| Driver | Field | Default | Meaning |
|---|---|---|---|
| `postgres` | `url` | | A `postgres://` connection URL |
| `postgres` | `host`, `port`, `user`, `password`, `database` | | Instead of `url`; any other node-postgres client setting also works |
| `db2i` | `host` | Required | The IBM i running the Mapepire server |
| `db2i` | `port` | `8076` | The Mapepire server's port |
| `db2i` | `user`, `password` | | The IBM i user profile |
| `db2i` | `ca` | | Path to a CA certificate for the server's TLS certificate |
| `db2i` | `options` | | JDBC properties, such as `libraries` and `naming` |
| `command` | `command` | Required | The client and its arguments, as a list |
| `command` | `output` | `json` | What the client prints: `json`, `ndjson`, `csv` or `tsv` |

Any value can use `${NAME}` or `${NAME:-default}`. `nf` reads the value from the environment, then from a `.env` file beside `nf.yaml`. A variable with no value and no default is a configuration error.

## TypeScript client

Import from the `normalform` package:

```ts
import { source, sources, DbError } from "normalform";

const shop = source("shop");
const rows = await shop.sql`SELECT id, status FROM orders WHERE id = ${1}`;
// [{ id: 1, status: "shipped" }]
```

| Export | Returns | Meaning |
|---|---|---|
| `source(name, { config? })` | `Source` | A configured source. `config` is a path to `nf.yaml`; by default the client searches as `nf` does |
| `sources({ config? })` | `{ name, driver, readOnly }[]` | The configured sources. `readOnly` is `null` for a `command` source |
| `DbError` | | Thrown when the database refuses a statement. Has `message` and `sqlstate` |
| `UsageError` | | Thrown for a bad source name or configuration |

A `Source` has three calls. Each opens a connection, runs one statement and closes it, so calls can run in parallel with `Promise.all`.

| Call | Returns | Meaning |
|---|---|---|
| `` sql<T>`...${value}...` `` | `Promise<T[]>` | Runs a template; each `${value}` is a bound parameter |
| `query<T>(text, params?)` | `Promise<T[]>` | Runs SQL with `$1` or `?` markers and their values |
| `run<T>(text, params?)` | `Promise<{ columns, rows, affected }>` | Like `query`, plus the column names and the count of rows a write changed |

`T` is not checked against the result. See [Value types](#value-types) for what each column returns.
