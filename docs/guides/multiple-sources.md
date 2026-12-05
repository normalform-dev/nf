# Use several sources

This page answers one question that needs two databases: which 2025 orders does the shop have that its archive lacks, and what do they come to? By the end you will have a second source in `nf.yaml`, a script that loads rows from both sources into the run's workspace and joins them there, and a result that holds three totals rather than thousands of rows. It assumes that you have built `nf` and seeded the shop as the [quickstart](../quickstart.md) shows.

## How a run reads several sources

A source is a database that `nf.yaml` names, with the identity that reads it. A run uses one source unless you list several with `--source`, and the first source in that list is the one that the `sql` and `catalog` globals talk to. The script reaches the others with `source("name")`, which returns an object with its own `sql`, `catalog` and `notes`. A script that reads more than one source must say so with `sources: "many"` in its `meta`.

One statement cannot join tables that live in two databases, so every run also has a workspace, `local`, which is an in-memory SQL database of its own that `nf` deletes when the run ends. A script loads rows into it with `local.table(name, query)` and queries them with `local.sql`. When the query passed to `local.table` is not awaited, `nf` copies its rows from the source straight into the workspace, so the rows never pass through the script, and the script returns only what it computes from them.

## Add the second source

The examples use a source named `archive`, a copy of the shop that lacks the orders placed after 2025-12-24 and hides customer names. [Run an example](../../examples/scripts/README.md#run-an-example) in the examples README shows how to create its database, `shop_archive`, and how to copy `examples/nf.yaml` to `examples/archive.yaml`. The copy gets this second entry under `sources:`:

```yaml
  archive:
    type: postgres
    host: 127.0.0.1
    port: 54329
    database: shop_archive
    user: nf_reader
    password: ${NF_READER_PASSWORD:-nf-reader-dev}
    restricted: [public.customers.name]
    statementTimeoutMs: 2000
```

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

Leave out `--source shop,archive` and the run uses only the first source in the file. The script then fails at `source("archive")` with `SCRIPT_ERROR` and exit 1, and the message names the sources that the run does have:

```text
RangeError: source archive is not configured for this run. Configured: shop
```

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

## Use the workspace for results over the row limit

The workspace also helps with one source. Each awaited `sql` call returns at most 1000 rows unless it sets `.opts({ limit })`, while a load into the workspace has no row limit of its own. [examples/scripts/above-median.ts](../../examples/scripts/above-median.ts) loads every customer's 2025 spend, which is 1,983 rows, and compares each customer with the region's median in the workspace:

```bash
npx nf run examples/scripts/above-median.ts --config examples/nf.yaml
```

The load holds all 1,983 rows, and the result holds five rows, one per region:

```text
  q1 · shop · SELECT r.name AS region, c.id AS customer, {decimal SUM(l.am · 1983 rows · 34 ms
  q2 · local.table spend from q1 · 1983 rows
  q3 · local · WITH m AS (SELECT region, MEDIAN(spent) AS median FROM spend · 5 rows · 20 ms
```

Every row that a load copies still counts against the run's `rows` budget, which is 100,000 by default, so the workspace lifts the per-call limit but not the budget. With `--budget rows=10000`, the two-sources run above stops at its second load with `BUDGET_EXCEEDED` and exit 6, and the message says `the row budget of 10000 is spent: q3 had more rows than the 540 left`. [Budgets](budgets.md) explains what to do then.

## Next steps

- `npx nf guide local --config examples/nf.yaml` prints every workspace call in full.
- [examples/scripts/sku-targets.ts](../../examples/scripts/sku-targets.ts) loads a list that the caller passes as arguments and joins it with the shop's sales.
- The [Workspace](../reference.md#workspace) section of the reference lists the column types a load creates and what `local.sql` refuses.
