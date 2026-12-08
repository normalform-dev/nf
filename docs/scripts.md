# Scripts

A question that takes several queries can be saved as a script, so you or an agent can run it again with new inputs. This page builds one report two ways: as a bash script, and as a TypeScript script that uses the `normalform` client.

Both scripts answer the same question for the sample shop: for each region in a given year, what was the revenue, and what share of orders were returned? Both run two queries at once and join the results by region.

## A bash script

Each `nf sql` call is a shell command, so a bash script can use the shell for everything around the SQL:

| To | Use |
|---|---|
| Run calls at the same time | `&` and `wait` |
| Work with the rows | `--json` piped to `jq` |
| Take inputs | Script arguments, passed to the SQL with `-p` |
| Stop on a failed query | `set -e`, since `nf` exits 1 when the database refuses a statement |

The script, [`examples/scripts/region-report.sh`](../examples/scripts/region-report.sh), saves each query's JSON to a file, waits for both, then joins them with `jq`:

```bash
#!/usr/bin/env bash
set -euo pipefail
year=${1:?usage: region-report.sh <year>}
from="$year-01-01" to="$((year + 1))-01-01"
tmp=$(mktemp -d) && trap 'rm -rf "$tmp"' EXIT

nf sql shop --json -p "$from" -p "$to" '
  SELECT r.name AS region, SUM(l.amount)::numeric(14,2) AS revenue
  FROM order_lines l JOIN orders o ON o.id = l.order_id
  JOIN customers c ON c.id = o.customer_id JOIN regions r ON r.id = c.region_id
  WHERE o.order_date >= $1::date AND o.order_date < $2::date
  GROUP BY r.name' >"$tmp/revenue.json" &

nf sql shop --json -p "$from" -p "$to" '
  SELECT r.name AS region, COUNT(*) FILTER (WHERE o.status = $$returned$$) AS returned, COUNT(*) AS orders
  FROM orders o JOIN customers c ON c.id = o.customer_id JOIN regions r ON r.id = c.region_id
  WHERE o.order_date >= $1::date AND o.order_date < $2::date
  GROUP BY r.name' >"$tmp/returns.json" &

wait

jq -s '
  (.[1] | INDEX(.region)) as $ret
  | .[0] | sort_by(.region)
  | map({region, revenue, returnedPct: ((100 * $ret[.region].returned / $ret[.region].orders) | round)})
' "$tmp/revenue.json" "$tmp/returns.json"
```

The SQL is in single quotes so the shell leaves `$1` alone, which is why the string `returned` is written with PostgreSQL's dollar quotes, `$$returned$$`, instead of `'returned'`. Save a script like this anywhere, make it executable with `chmod +x`, and run it with a year:

```console
$ examples/scripts/region-report.sh 2025
[
  {
    "region": "Central",
    "revenue": "1463915.10",
    "returnedPct": 21
  },
  ...
]
```

`revenue` is a string because PostgreSQL `numeric` values stay exact; `returned` and `orders` are counts, so they arrive as numbers and `jq` can divide them. [Value types](reference.md#value-types) lists the rules.

### Across two databases

One script can query different sources at once, because each call names its own. Note the parameter marker: `$1` on PostgreSQL, `?` on Db2 for i:

```bash
nf sql shop --json -p 2025 'SELECT COUNT(*) AS orders FROM orders WHERE EXTRACT(YEAR FROM order_date) = $1' >"$tmp/pg.json" &
nf sql ibmi --json -p A00 'SELECT COUNT(*) AS staff FROM EMPLOYEE WHERE WORKDEPT = ?' >"$tmp/ibmi.json" &
wait
jq -s 'add' "$tmp/pg.json" "$tmp/ibmi.json"
```

The result is `{"orders": ..., "STAFF": 5}`, because Db2 for i returns unquoted column names in upper case. Running the calls in parallel matters most on IBM i, where each call spends about 600 ms opening its connection.

## A TypeScript script

Use the client when the logic is easier to write in code than in `jq`. Add it to your project first. It isn't on npm yet, so install it from your clone:

```bash
npm install /path/to/nf
```

The client reads the same `nf.yaml` and returns the same rows that `nf sql --json` prints. Each `${value}` in a `sql` template is sent as a bound parameter, never pasted into the SQL. The TypeScript version of the report, [`examples/scripts/region-report.ts`](../examples/scripts/region-report.ts), looks like this:

```ts
import { source } from "normalform";

const year = Number(process.argv[2]);
const from = `${year}-01-01`;
const to = `${year + 1}-01-01`;
const shop = source("shop");

const [revenue, returns] = await Promise.all([
  shop.sql<{ region: string; revenue: string }>`
    SELECT r.name AS region, SUM(l.amount)::numeric(14,2) AS revenue
    FROM order_lines l JOIN orders o ON o.id = l.order_id
    JOIN customers c ON c.id = o.customer_id JOIN regions r ON r.id = c.region_id
    WHERE o.order_date >= ${from}::date AND o.order_date < ${to}::date
    GROUP BY r.name ORDER BY r.name`,
  shop.sql<{ region: string; returned: number; orders: number }>`
    SELECT r.name AS region, COUNT(*) FILTER (WHERE o.status = 'returned') AS returned, COUNT(*) AS orders
    FROM orders o JOIN customers c ON c.id = o.customer_id JOIN regions r ON r.id = c.region_id
    WHERE o.order_date >= ${from}::date AND o.order_date < ${to}::date
    GROUP BY r.name`,
]);

const byRegion = new Map(returns.map((r) => [r.region, r]));
const report = revenue.map(({ region, revenue }) => {
  const r = byRegion.get(region);
  return { region, revenue, returnedPct: r ? Math.round((100 * r.returned) / r.orders) : null };
});
console.log(JSON.stringify(report, null, 2));
```

Run it with Node.js, `npx tsx`, or an npm script. It prints the same JSON as the bash script:

```bash
node examples/scripts/region-report.ts 2025
```

> **Note:** the row type you give `sql<T>` is not checked against what the database returns. Declare a `numeric` column as `string`, not `number`.

## Which to choose

| Choose | When |
|---|---|
| Bash | The work is mostly queries, joins in `jq`, and calls to other command-line tools |
| TypeScript | The script has real logic, needs types, or already lives in a Node.js project |

## Next steps

- [Reference](reference.md): every flag and client call.
- [Databases](databases.md): the parameter marker for each driver (`$1` or `?`).
