# Design: the source model

This note describes the source model, a per-source graph of how a database's data is organized. `nf` builds it mechanically from the database's catalog and from the SQL that agents run through `nf`, and an agent reads it only when it chooses to. It was written on 7 December 2026, on the branch `freehand`, as a prototype.

## Background

An agent that meets a database cold spends its first statements finding tables, guessing join keys and recovering from wrong column names, and the next session repeats the same mistakes because nothing kept what the first one learned. The Freehand rewrite removed field notes and the guide, so `nf` no longer has any memory of a source.

The source model gives that memory back without prescribing a workflow. `nf sql` still runs exactly one statement and prints exactly what it printed before, so the model never changes what a query returns. What changes is that each statement leaves a record behind, and `nf` folds those records into a graph that improves with use.

## Scope

The model holds only what `nf` can establish mechanically. Business rules, the meaning of a status code, and which of two joins answers a given question depend on what the data is for, so a person supplies them, and the model leaves them out.

| The model holds | It comes from |
|---|---|
| Tables, columns, types, nullability, primary keys and unique columns | The catalog |
| Declared foreign keys | The catalog |
| Row counts, null fractions, distinct counts, ranges and top values | A profile of the data |
| Joins that statements used, and how often | The query log and `EXPLAIN` |
| Joins nobody has used yet but that the names, types and values suggest | Inference, then verification |
| Cardinality and match fractions of every undeclared join | A verification query |
| Wrong table and column names, and the real name nearest to each | Errors in the query log |

## How it is built

`nf` keeps two files for each source in `.nf/<source>/`, beside the `nf.yaml` that defines the source:

| File | What it holds |
|---|---|
| `log.ndjson` | One line per statement that `nf sql` or the TypeScript client ran: the time, the SQL text, whether it succeeded, the SQLSTATE and message of a failure, the column names, the row count and the milliseconds. It never holds a row value or a parameter value, and it keeps an error's message only for SQLSTATE class 42, because a data error such as `invalid input syntax for type integer: "x"` can quote a parameter |
| `model.db` | The graph, as a SQLite file written with Node's built-in `node:sqlite` |

The log is the raw evidence, and the graph is derived from it and from the catalog, so `nf learn` can always rebuild the graph from scratch. Writing a log line is one `appendFileSync` call with no database round trip, and `nf` ignores any failure to write it, so the log cannot break or slow a query. The `.nf` folder writes a `.gitignore` containing `*` when `nf` first creates it, so a project needs no entry of its own.

The folder sits beside `nf.yaml`, rather than in the home folder, because the config is what defines the source: two projects can each name a source `shop` and point it at different databases. The command and the client find the same `nf.yaml`, so they share one log and one model.

### The seed: `nf learn`

`nf learn <source>` reads the catalog and profiles the data, then replays the whole log, verifies every undeclared join and runs inference. It opens its own connection, which is read-only even on a source with `readOnly: false`, and which the query log does not record. On PostgreSQL that connection also sets a 15-second statement timeout.

| Driver | Catalog | Profile |
|---|---|---|
| `postgres` | `pg_class`, `pg_attribute`, `pg_index` and `pg_constraint`, limited to tables the user may read | One aggregate per table for every column's nulls, distinct count and range, and a `GROUP BY` for each column with 20 or fewer distinct values. A table over 64 MB is read through `TABLESAMPLE SYSTEM`, and its counts are marked as estimates |
| `db2i` | `QSYS2.SYSTABLES`, `SYSCOLUMNS`, `SYSCST`, `SYSKEYCST`, `SYSREFCST` and `SYSTABLESTAT`, for the libraries in `options.libraries` | The same queries; a table over a million rows is skipped |
| `command` | None | `nf learn` refuses with an error, because `nf` cannot read the catalog of an arbitrary command-line client |

### Learning from the log

`nf about` and `nf path` first read the log records written since the model was last updated, so `nf sql` stays a single statement. A failed statement needs only the graph, while a successful one on PostgreSQL needs the database for an `EXPLAIN`. When the database cannot be reached, `nf` prints the model as it stands and notes how many records are waiting.

For each distinct successful statement, `nf` runs `EXPLAIN (FORMAT JSON, VERBOSE)`, adding `GENERIC_PLAN` on PostgreSQL 16 and later when the statement has `$n` parameters. `VERBOSE` qualifies every column in a join condition with its alias, and the plan's scan nodes map each alias to its schema and table, so `o.customer_id = c.id` resolves to `orders.customer_id = customers.id` without parsing the SQL. `nf` takes equalities between columns of two different scans from the hash, merge, join-filter, index and filter conditions. A join that matches a declared foreign key adds a use count to the `references` edge, and any other join becomes a `joins` edge.

For each failed statement whose SQLSTATE names a wrong name, `nf` adds a `misname` node:

| SQLSTATE | PostgreSQL message | Db2 for i message |
|---|---|---|
| 42703 | `column o.customer does not exist` | `Column or global variable X not found` (SQL0206) or `Column X not in table T` (SQL0205) |
| 42P01 | `relation "ordrs" does not exist` | |
| 42704 | | `X in L type *FILE not found` (SQL0204) |
| 42702 | `column reference "id" is ambiguous` | `Name X is ambiguous` (SQL0203) |

The message gives the alias, not the table, so `nf` scans the statement's text for the tables after `FROM` and `JOIN` and the alias each one takes. It then searches those tables' columns for the nearest name by edit distance, counting a name that contains the wrong one, such as `customer_id` for `customer`, as close. An ambiguous column resolves to every named table that has it. When the catalog later has the wrong name, because the schema changed, `nf learn` drops the misname.

### Verification

How often a join is used says nothing about whether it is right, so every undeclared join is checked with one query. That query counts, for each side, the non-null rows, the distinct values, and the distinct values that also appear on the other side.

| Result | Meaning |
|---|---|
| Cardinality `1:1`, `N:1`, `1:N` or `N:M` | A side is `1` when its values are unique. `N:1` means many rows on the left for each row on the right |
| `src_match`, `dst_match` | The fraction of each side's distinct values that exist on the other side |

The edge stores the query as `check`, so anyone can run it again on the source and see whether the fact is stale. A declared foreign key needs no data check, because the database enforces it, so its cardinality comes from the catalog.

Inference proposes joins that nobody has used yet. A column becomes a candidate when it points at a unique column of another table with the same type category, either by having the same name (other than `id`) or by naming the table, as `customer_id` names `customers.id`. A candidate becomes an inferred `joins` edge when at least 90% of its distinct values exist on the other side. Two non-unique columns with the same name and type become a `same_domain` edge when at least half of one side's values exist on the other. `nf` stops after 100 checks.

## The graph

The graph has two tables, `nodes(id, kind, name, props)` and `edges(src, dst, kind, props)`, with `props` as JSON. The `name` of a node is what an agent would write in SQL; the schema is left off for PostgreSQL's `public` and for a db2i source with a single library.

| Node kind | `props` |
|---|---|
| `table` | `schema`, `table`, `type` (`table` or `view`), `pk`, `rows`, `estimated` |
| `column` | `tableId`, `table`, `column`, `type`, `nullable`, `position`, `pk`, `unique`, `nulls`, `distinct`, `min`, `max` |
| `value` | `value`, `count`, `fraction`, for the top values of a column with 20 or fewer distinct values |
| `misname` | `kind` (`table`, `column` or `ambiguous`), `table`, `sqlstate`, `count`, `first`, `last` |

| Edge kind | From and to | `props` |
|---|---|---|
| `has_column` | table to column | |
| `has_value` | column to value | |
| `references` | column to column | `declared` (`constraint`, and `columns` for a key of several columns), `cardinality`, `observed` |
| `joins` | column to column | `observed` (`count`, `last`) or `inferred` (`reason`), `verified` (`src_match`, `dst_match`, `at`, or `error`), `cardinality`, `check` |
| `same_domain` | column to column | `verified`, `cardinality`, `check` |
| `resolves_to` | misname to table or column | |

Five views flatten the graph for the common questions: `tables`, `columns`, `joins` (every `references`, `joins` and `same_domain` edge with its table and column names), `misnames` and `top_values`. The model is a source of its own, named `<source>.model`, so an agent queries it with the command it already has. For example, this lists every join that was used but never declared:

```console
$ nf sql shop.model "SELECT from_table, from_column, to_table, to_column, cardinality, used FROM joins WHERE NOT declared"
from_table	from_column	to_table	to_column	cardinality	used
order_lines	id	orders	id	1:1	2
-- 1 row (1 ms)
```

`nf` opens the file read-only for these queries, so a write fails with SQLite's own error.

## Reading it

`nf about <source>` lists the tables with their row counts and the tables each joins to, then every join with its cardinality and provenance, then every wrong name. `nf about <source> <table>` prints one table's columns with their profile, its joins and the wrong names that point at it. On the sample shop, after a few statements, the summary reads:

```text
shop: 4 tables, learned 2026-12-08 04:58 UTC
table        rows   joins to
customers    2000   regions, orders
order_lines  60000  orders
orders       20000  order_lines, customers
regions      5      customers
joins:
  customers.region_id = regions.id  N:1  declared
  order_lines.order_id = orders.id  N:1  declared
  orders.customer_id = customers.id  N:1  declared, used 1x
  order_lines.id = orders.id  1:1  used 2x, verified: 33% of left and 100% of right values match
wrong names:
  orders.customer does not exist; orders.customer_id does (1x)
```

`nf path <source> <from> <to>` finds the shortest chain of joins between two tables by breadth-first search over `references` and `joins` edges. Among paths of the same length it prefers one through declared joins, then one through declared and used joins, over one through inferred joins. Where two tables on the path have several joins, it lists the ones it did not take. Each hop shows its cardinality in the direction travelled, with a warning where one row can match many, because that is where a sum or a count silently multiplies:

```text
regions -> order_lines: 3 hops
  regions.id = customers.region_id  1:N  declared
    fans out: one regions row can match many customers rows
  customers.id = orders.customer_id  1:N  declared, used 1x
    fans out: one customers row can match many orders rows
  orders.id = order_lines.order_id  1:N  declared
    fans out: one orders row can match many order_lines rows
FROM regions JOIN customers ON regions.id = customers.region_id JOIN orders ON customers.id = orders.customer_id JOIN order_lines ON orders.id = order_lines.order_id
```

Both commands take `--json`.

## Open questions

- **SQL text can hold values.** The log never stores parameter values or rows, but a statement that writes a literal, such as `WHERE email = 'a@b.c'`, puts that literal in the log. Masking literals would need a lexer per dialect.
- **Plans are not the SQL.** The planner can remove a join it does not need, and it can derive `a.x = c.z` from `a.x = b.y AND b.y = c.z`, so the use counts describe the plan rather than the text. A join on an expression, such as `lower(a.x) = b.y`, is not recorded at all.
- **Joins on Db2 for i.** The model learns wrong names from Db2 errors but not joins from Db2 statements, because Db2 for i has no `EXPLAIN` that returns a plan as a result set. Its joins come from declared keys and inference only.
- **Staleness.** Each verified edge has its check SQL and the time it ran, but nothing re-runs the checks except `nf learn`. A rule for when a fact is too old is not decided.
- **Cost on large sources.** Verification and inference each count distinct values on both sides of a join, under a 15-second timeout on PostgreSQL and none on Db2 for i. `nf learn` replays and re-`EXPLAIN`s the whole log, so its time grows with the log.
- **Joins on several columns.** A declared key of several columns is joined on all of them by `nf path`, but an undeclared join on two columns becomes two separate `joins` edges, each verified alone, so a path through one of them prints only half of the `ON` clause.
- **Type mismatches.** Errors such as `operator does not exist: integer = text` are in the log but not in the graph, because the message does not say which column was meant.
- **Whether agents read it.** The help says the model exists; no evaluation has yet measured whether an agent that reads `nf about` makes fewer wrong-name errors or wrong joins.
