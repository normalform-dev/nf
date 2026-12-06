# Answer a question

This page takes one question about the sample shop from start to finish: who was the largest customer of each region in 2025, and what did they spend? You will find the tables that hold the answer, write a script, check its arguments and run it. Two optional steps then check its field names with TypeScript and keep it to run again. It assumes that you have built `nf` and seeded the shop as the [quickstart](../quickstart.md) shows.

## How a run answers a question

Every run on this page is in `observe` mode, the default, so it can only read. A question usually takes three `nf` commands: `nf guide` once to learn what a script can call, one run to explore the tables, and one run to answer, which prints one envelope with the answer and the statements behind it.

## Find the tables

The question joins customers to their regions and to what they ordered, so first find out how those tables connect. [examples/scripts/relations.ts](../../examples/scripts/relations.ts) reads the primary and foreign keys of the four tables through the `catalog` global:

```ts
// Question: How does an order line lead to its customer's region, column by column?
// Uses: catalog.columns, catalog.keys
export const meta = {
  name: "relations",
  description: "The primary and foreign keys of the shop's tables, and how many of their columns may not be null",
} satisfies ScriptMeta;

export default async function () {
  const primaryKeys: Record<string, string[]> = {};
  const links: string[] = [];
  let notNullColumns = 0;
  for (const table of ["order_lines", "orders", "customers", "regions"]) {
    for (const k of await catalog.keys(table)) {
      if (k.kind === "primary") primaryKeys[table] = k.columns;
      if (k.kind === "foreign" && k.references) links.push(`${table}.${k.columns.join(",")} -> ${k.references.table}.${k.references.columns.join(",")}`);
    }
    notNullColumns += (await catalog.columns(table)).filter((c) => !c.nullable).length;
  }
  return { primaryKeys, links: links.sort(), notNullColumns };
}
```

Run it:

```bash
npx nf run examples/scripts/relations.ts --config examples/nf.yaml
```

The envelope's `result` holds the path from an order line to a region, in `links`. The listing below leaves out the other tables' primary keys:

```json
  "result": {
    "primaryKeys": {
      "order_lines": [
        "id"
      ],
      ...
    },
    "links": [
      "customers.region_id -> regions.id",
      "order_lines.order_id -> orders.id",
      "orders.customer_id -> customers.id"
    ],
    "notNullColumns": 15
  },
```

When you do not know the table names yet, `catalog.search("order")` finds the tables and columns whose name contains a word, and `catalog.sample` and `catalog.profile` show a table's rows and the spread of its values. [examples/scripts/explore.ts](../../examples/scripts/explore.ts) uses all three.

## Write the script

[examples/scripts/top-per-group.ts](../../examples/scripts/top-per-group.ts) answers the question:

```ts
// Question: Who was the largest customer of each region in one year, and what did they spend?
// Uses: sql, sql.decimal, sql.id, meta.args
export const meta = {
  name: "top-per-group",
  description: "The customer with the most revenue in each region, ranked in SQL with a window function",
  args: { type: "object", required: ["year"], properties: { year: { type: "integer" } } },
} satisfies ScriptMeta;

export default async function (args: { year: number }) {
  // Rank inside the database and return one row per region, rather than pull every customer into the script.
  return await sql`
    SELECT region, customer_id, ${sql.decimal(sql.id("revenue"), 2)} AS revenue FROM (
      SELECT r.name AS region, c.id AS customer_id, SUM(l.amount) AS revenue,
             ROW_NUMBER() OVER (PARTITION BY r.name ORDER BY SUM(l.amount) DESC, c.id) AS rank
      FROM order_lines l
      JOIN orders o ON o.id = l.order_id
      JOIN customers c ON c.id = o.customer_id
      JOIN regions r ON r.id = c.region_id
      WHERE o.order_date >= ${`${args.year}-01-01`} AND o.order_date < ${`${args.year + 1}-01-01`}
      GROUP BY r.name, c.id
    ) ranked
    WHERE rank = 1 ORDER BY region`;
}
```

Every script has the same two parts. `meta` gives the script a `name` and a `description`, and its `args` is a JSON Schema that the run checks the arguments against. The default function receives those arguments and returns the answer.

Inside the `sql` tag, each value in `${...}` is sent to the database as a parameter, never pasted into the SQL text, so the year cannot change the statement. A fragment such as `sql.decimal` or `sql.id` is the exception: it becomes SQL in the source's own dialect, and `nf guide` shows what each one becomes. The script ranks the customers in the database and returns one row per region, because pulling every customer into the script would spend the row budget for no gain.

## Check the arguments

`nf check` reads a script's `meta` and checks the arguments against it without connecting to any database. Pass the year as a string by mistake:

```bash
npx nf check examples/scripts/top-per-group.ts --args '{"year":"2025"}'
```

It exits with code 2 and says what to fix:

```json
{
  "ok": false,
  "error": {
    "code": "BAD_ARGS",
    "message": "args do not match meta.args: /year must be integer",
    "next": "Pass arguments that match meta.args, or fix the call's options or parameters as the message says.",
    "see": "nf guide BAD_ARGS"
  }
}
```

With `{"year":2025}` it prints `"ok": true` and the script's `meta`.

## Run it

Run the script for 2025:

```bash
npx nf run examples/scripts/top-per-group.ts --config examples/nf.yaml --args '{"year":2025}'
```

On stderr, `nf` prints one line for the statement. The statement has no label, so `nf` shows the start of its portable form, in which `{decimal ...}` stands for the fragment that `nf` turns into PostgreSQL's SQL:

```text
  q1 · shop · SELECT region, customer_id, {decimal {id ["revenue"]} 2} AS  · 5 rows · 30 ms
```

The envelope's `result` holds the answer, one customer per region. In Central the largest customer was the one with id 1798, who spent 9965.77:

```json
  "result": [
    {
      "region": "Central",
      "customer_id": 1798,
      "revenue": "9965.77"
    },
    {
      "region": "East",
      "customer_id": 137,
      "revenue": "11565.37"
    },
    ...
    {
      "region": "West",
      "customer_id": 903,
      "revenue": "9369.86"
    }
  ],
```

The script returns ids, not names. To name each customer too, add `c.name AS customer` to the inner `SELECT` and `c.name` to its `GROUP BY`, and `customer` to the outer `SELECT`; Central's customer is then `"Customer 1798"`. Revenue arrives as a string such as `"9965.77"`, because a decimal value keeps its exact digits only as text. To report the answer, give the figures together with the run id from the envelope's `run.id`, so that anyone can find the statements behind them. [Read the envelope](read-the-envelope.md) explains the rest of the document.

To run a script without saving it as a file first, pass `-` in place of the path and give the script on stdin, as the first section of `nf guide` shows.

## Check field names with TypeScript

`nf types` writes one TypeScript interface per table from the database's catalog, so that `tsc` can check the fields a script reads. Generate them for the shop:

```bash
npx nf types --config examples/nf.yaml
```

It writes three files into `examples/.nf/types/`, beside `examples/nf.yaml`:

```json
{
  "ok": true,
  "wrote": [
    ".../examples/.nf/types/script.d.ts",
    ".../examples/.nf/types/tables.d.ts",
    ".../examples/.nf/types/tsconfig.json"
  ]
}
```

Each field carries a comment with its type in the database and how its value arrives in a script:

```ts
interface OrdersRow {
  /** integer -> a number, not null, primary key */
  id: number;
  /** integer -> a number, not null */
  customer_id: number;
  /** date -> a string "YYYY-MM-DD", not null */
  order_date: string;
  /** character varying(12) -> a string, not null */
  status: string;
}
```

The generated `tsconfig.json` checks the scripts in the saved scripts folder, which is `.nf/scripts/` beside `nf.yaml` unless `scriptsDir` in `nf.yaml` names another, and which for the example is `examples/scripts/`. Type-check them:

```bash
npx tsc -p examples/.nf/types/tsconfig.json
```

It prints nothing and exits 0 when every script reads only fields that exist. `tsc` cannot see a column name inside the SQL text, so the database checks those: a misspelled column stops the run with `UNKNOWN_COLUMN` and a list of the real names.

## Keep the script

A file in the saved scripts folder, which is `.nf/scripts/` beside `nf.yaml` unless `scriptsDir` names another and for the examples is `examples/scripts/`, is a saved script. `nf scripts` lists them, and `--script` runs one by its file name without `.ts`:

```bash
npx nf run --script top-per-group --config examples/nf.yaml --args '{"year":2025}'
```

To keep a script that one of your own runs used, save it under a new file name, with the run id that the envelope gives in `run.id`:

```bash
npx nf scripts save top-region-customer --from-run <run id> --config examples/nf.yaml
```

It writes `examples/scripts/top-region-customer.ts` with a header from its `meta`, and never replaces a file that exists. `--script top-region-customer` then runs it, and the envelope's `script.name` still gives the name in its `meta`, `top-per-group`. The reference's [Saved scripts](../reference.md#saved-scripts) section describes the header.

## Next steps

- [Read the envelope](read-the-envelope.md) explains every part of what a run prints.
- [Change data](change-data.md) proposes a change and has a person apply it.
- [examples/scripts/README.md](../../examples/scripts/README.md) finds an example for each feature, such as `parallel`, `pipeline` or the workspace.
