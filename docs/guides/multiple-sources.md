# Use several sources

This page answers one question that needs two databases: which 2025 orders does the shop have that its archive lacks, and what do they come to? By the end you will have a second source in a copy of `nf.yaml`, a script that loads rows from both sources into the run's workspace and joins them there, and a result that holds three totals rather than thousands of rows. It assumes that you have built `nf` and seeded the shop as the [quickstart](../quickstart.md) shows.

## How a run reads several sources

A source is a database that `nf.yaml` names, with the identity that reads it. A run uses one source unless you list several with `--source`, and the first source in that list is the one that the `sql` and `catalog` globals talk to. The script reaches the others with `source("name")`, which returns an object with its own `sql`, `catalog` and `notes`. A script that reads more than one source must say so with `sources: "many"` in its `meta`.

One statement cannot join tables that live in two databases, so every run also has a workspace, `local`, which is an in-memory SQL database of its own that `nf` deletes when the run ends. A script loads rows into it with `local.table(name, query)` and queries them with `local.sql`. When the query passed to `local.table` is not awaited, `nf` copies its rows from the source straight into the workspace, so the rows never pass through the script, and the script returns only what it computes from them.

## Add the second source

The examples use a source named `archive`, a copy of the shop that lacks the orders placed after 2025-12-24. Create its database, `shop_archive`, in the compose container and delete the late orders as the container's admin role:

```bash
node scripts/test-db.mjs shop_archive
podman compose exec postgres psql -U postgres -d shop_archive -c "DELETE FROM order_lines WHERE order_id IN (SELECT id FROM orders WHERE order_date >= '2025-12-25')" -c "DELETE FROM orders WHERE order_date >= '2025-12-25'" -c "ANALYZE"
```

The first command prints the seed's counts, and `psql` then prints `DELETE 603`, `DELETE 192` and `ANALYZE`. Use `docker compose` in place of `podman compose` if Docker runs the container.

Then create `examples/archive.yaml`, a copy of `examples/nf.yaml` without its comments and with the `archive` entry added after the `shop` entry:

```yaml
sources:
  shop:
    type: postgres
    host: ${NF_PGHOST:-127.0.0.1}
    port: ${NF_PGPORT:-54329}
    database: ${NF_PGDATABASE:-shop}
    user: nf_reader
    password: ${NF_READER_PASSWORD:-nf-reader-dev}
    writer:
      user: nf_writer
      password: ${NF_WRITER_PASSWORD:-nf-writer-dev}
  archive:
    type: postgres
    host: 127.0.0.1
    port: 54329
    database: shop_archive
    user: nf_reader
    password: ${NF_READER_PASSWORD:-nf-reader-dev}
    restricted: [public.customers.name]
    statementTimeoutMs: 2000
runsDir: ../.nf/runs
scriptsDir: scripts
```

`restricted` makes `nf` replace each value of `customers.name` with a token before a script sees it, as [Restricted columns](../security.md#restricted-columns) explains, and `statementTimeoutMs` stops any statement on the archive after two seconds. The entry could go in `examples/nf.yaml` itself, but the examples keep it in a second file so that `nf sources --check` on `examples/nf.yaml` passes without `shop_archive`.

Check that `nf` can sign on to both sources:

```bash
npx nf sources --check --config examples/archive.yaml
```

Each source should show `"ok": true` under `check`. The shop is level 3 because it has a writer, and the archive is level 2 because it can only be read:

```json
{
  "sources": [
    {
      "name": "shop",
      ...
      "level": 3,
      "conformance": "declared",
      "check": {
        "ok": true,
        ...
      }
    },
    {
      "name": "archive",
      ...
      "level": 2,
      "conformance": "declared",
      "check": {
        "ok": true,
        ...
      }
    }
  ]
}
```

## Load both sources and join them

[examples/scripts/two-sources.ts](../../examples/scripts/two-sources.ts) answers the question:

```ts
// Question: Which 2025 orders does the shop have that the archive lacks, and what do they come to?
// Uses: source, source.sql, local.table, local.sql, meta.sources, sql.decimal
export const meta = {
  name: "two-sources",
  description: "Load order totals from two sources into the workspace and compare them there, returning totals only",
  sources: "many",
} satisfies ScriptMeta;

export default async function () {
  const archive = source("archive");
  const totals = (s: typeof sql) => s`
    SELECT o.id, o.order_date, ${s.decimal(sql`SUM(l.amount)`, 2)} AS total
    FROM orders o JOIN order_lines l ON l.order_id = o.id
    WHERE o.order_date >= ${"2025-01-01"} AND o.order_date < ${"2026-01-01"}
    GROUP BY o.id, o.order_date`;
  // Each load runs on its own source; about 9,000 rows each go straight into the workspace.
  await local.table("shop_orders", totals(sql));
  await local.table("archive_orders", totals(archive.sql));
  const [missing] = await local.sql`
    SELECT COUNT(*) AS orders, MIN(s.order_date) AS first_day, ${local.sql.decimal(local.sql`COALESCE(SUM(s.total), 0)`, 2)} AS total
    FROM shop_orders s LEFT JOIN archive_orders a ON a.id = s.id
    WHERE a.id IS NULL`;
  return { missingOrders: Number(missing!.orders), firstDay: missing!.first_day, total: missing!.total };
}
```

The function `totals` builds the same query for whichever source's tag it is given, so `totals(sql)` reads the shop and `totals(archive.sql)` reads the archive. Neither query is awaited before it reaches `local.table`, so each one's rows go from its database into a workspace table. The `local.sql` statement then joins the two tables and returns a single row.

Run it with both sources:

```bash
npx nf run examples/scripts/two-sources.ts --config examples/archive.yaml --source shop,archive
```

The progress lines on stderr show each query, the load that followed it, and the join in the workspace:

```text
  q1 · shop · SELECT o.id, o.order_date, {decimal SUM(l.amount) 2} AS tota · 9460 rows · 27 ms
  q2 · local.table shop_orders from q1 · 9460 rows
  q3 · archive · SELECT o.id, o.order_date, {decimal SUM(l.amount) 2} AS tota · 9270 rows · 41 ms
  q4 · local.table archive_orders from q3 · 9270 rows
  q5 · local · SELECT COUNT(*) AS orders, MIN(s.order_date) AS first_day, { · 1 rows · 3 ms
```

The run exits 0, and the envelope's `result` holds the answer: 190 orders, starting on 2025-12-25, worth 150,656.15:

```json
  "result": {
    "missingOrders": 190,
    "firstDay": "2025-12-25",
    "total": "150656.15"
  },
```

Each load also has its own evidence entry, of kind `load` on the source `local`, whose `from` names the query that filled the table. That is how a reader of the envelope can trace the total back to a statement on each database:

```json
    {
      "ref": "q2",
      "phase": null,
      "label": "local.table shop_orders",
      "kind": "load",
      "source": "local",
      "table": "shop_orders",
      "from": "q1",
      "rows": 9460,
      "columns": 3,
      "elapsed_ms": 918
    },
```

## When the run has only one source

Leave out `--source shop,archive` and the run uses only the first source in the file. The script then fails at `source("archive")` with `SCRIPT_ERROR` and exit 1. The message names the sources that the run does have, and `next` gives the `--source` option that adds the missing one:

```json
  "error": {
    "code": "SCRIPT_ERROR",
    "message": "RangeError: source archive is not configured for this run. Configured: shop",
    "at": { "line": 10 },
    "next": "A run has only the sources that --source names, or the first source in nf.yaml without it, so pass every source the script uses, the default first, such as --source shop,archive, and set meta.sources to \"many\". nf sources lists the sources nf.yaml configures.",
    "see": "nf guide SCRIPT_ERROR"
  },
```

A name that nf.yaml does not configure, such as `source("archve")`, gets a different `next` from `nf run`: it says that nf.yaml has no source by that name and lists the sources it does have, because adding the name to `--source` would only fail again. Through `nf mcp`, which takes no `--source`, the same error's `next` says to set `sources: "many"` in the script's `meta`, because the `run` tool gives such a script every source of the server.

A script that writes `` source("archive")`SELECT ...` `` uses the source itself as a tag. It fails with a `TypeError` whose message says to write `` source("archive").sql`SELECT ...` `` instead.

The opposite mistake is a script that reads two sources without `sources: "many"` in its `meta`. The recovery pair [meta-sources-one](../../examples/recover/TOO_MANY_SOURCES/meta-sources-one) makes it:

```bash
npx nf run examples/recover/TOO_MANY_SOURCES/meta-sources-one/fails.ts --config examples/archive.yaml --source shop,archive
```

`nf` stops the run with exit 2 before anything is sent:

```json
  "error": {
    "code": "TOO_MANY_SOURCES",
    "message": "this script reads one source and 2 are configured: pick one, or set meta.sources to \"many\"",
    "next": "Pick one source with --source, or set meta.sources to \"many\" if the script reads several.",
    "see": "nf guide TOO_MANY_SOURCES"
  },
```

## Loads count against the rows budget

A load has no row limit of its own, but each row it copies counts once against the run's `rows` budget, which is 100,000 by default. The two-sources run spent 18,731 rows: 9,460 and 9,270 for the two loads, and 1 for the join. With `--budget rows=10000`, the same run stops at its second load with `BUDGET_EXCEEDED` and exit 6, and the message says `the row budget of 10000 is spent: q3 had more rows than the 540 left`. [Budgets](budgets.md) explains what to do then.

## Next steps

- `npx nf guide local --config examples/nf.yaml` prints every workspace call in full.
- [examples/scripts/sku-targets.ts](../../examples/scripts/sku-targets.ts) loads a list that the caller passes as arguments and joins it with the shop's sales.
- The [Workspace](../reference.md#workspace) section of the reference lists the column types a load creates and what `local.sql` refuses.
