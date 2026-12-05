# Work within budgets

Every run has limits on the statements it sends, the rows it reads, the time it takes and the size of its answer. This page explains what each limit counts and where its value comes from, walks through a script that reads its own budget, and shows what a run prints when a limit is reached. It assumes that you have built `nf` and seeded the shop as the [quickstart](../quickstart.md) shows.

## What each budget limits

`nf` checks the budgets at every call. When a call would pass a limit, the run ends with exit code 6, so a script that loops over thousands of statements or pulls a whole table into itself stops early:

| Key | Default | What it counts |
|---|---|---|
| `statements` | 200 | Statements sent to a source or to the workspace, including catalog calls. A call that a resumed run answers from an earlier run's journal costs nothing |
| `rows` | 100000 | Rows that calls return. A load into the workspace counts each row it copies once |
| `seconds` | 120 | Wall-clock time of the run. Reaching it cancels the statements still running |
| `estimatedRows` | None | The largest optimizer estimate a `sql` call may have. A call whose estimate is larger is refused before it runs |
| `resultBytes` | 1000000 | The size of the returned value as JSON |
| `artifactBytes` | 100000000 | Bytes that `save()` writes to files in the run folder |

[Budgets](../reference.md#budgets) in the reference gives the exact cost of each kind of call.

## Where the limits come from

A run starts from the defaults above. `budget` in `nf.yaml` replaces them, and `--budget` sets a limit for one run, but where `nf.yaml` sets the same key the lower value applies. A script's `meta.budget` can then lower any limit, never raise one.

When `nf.yaml` sets no budget, `--budget` can set any value, even one above the default: a run with `--budget rows=200000` against `examples/nf.yaml` gets a rows limit of 200,000. To cap what a run may ask for, set `budget` in `nf.yaml`. With `budget: { statements: 50 }` there, a run with `--budget statements=100` still gets 50.

## Read the budget in a script

A script reads its limits through the global `budget`. `budget.statements` and `budget.rows` each have `total`, the limit, and the functions `spent()` and `remaining()`. `budget.seconds` gives only its `total`, because a script has no clock.

[examples/scripts/budget-aware.ts](../../examples/scripts/budget-aware.ts) sends one statement per month, and its `meta.budget` allows only six statements, so it checks what is left before each one:

```ts
// Question: What was the revenue of each month, for as many months as the statement budget allows?
// Uses: budget, budget.statements, budget.rows, budget.seconds, meta.budget, sql.decimal, log
export const meta = {
  name: "budget-aware",
  description: "One statement per month, stopping cleanly before the statement budget runs out",
  budget: { statements: 6, rows: 1000 },
} satisfies ScriptMeta;

export default async function () {
  const months: { month: string; revenue: string }[] = [];
  for (let m = 1; m <= 12; m++) {
    // Leave the budget unspent rather than let the next call end the run with BUDGET_EXCEEDED.
    if (budget.statements.remaining() === 0) {
      log(`stopping after ${months.length} months: the statement budget is spent`);
      break;
    }
    const from = `2025-${String(m).padStart(2, "0")}-01`;
    const to = m === 12 ? "2026-01-01" : `2025-${String(m + 1).padStart(2, "0")}-01`;
    const [row] = await sql`
      SELECT ${sql.decimal(sql`SUM(l.amount)`, 2)} AS revenue
      FROM order_lines l JOIN orders o ON o.id = l.order_id
      WHERE o.order_date >= ${from} AND o.order_date < ${to}`;
    months.push({ month: from.slice(0, 7), revenue: row!.revenue as string });
  }
  return {
    months,
    complete: months.length === 12,
    statements: { total: budget.statements.total, spent: budget.statements.spent() },
    rows: { total: budget.rows.total, spent: budget.rows.spent() },
    seconds: budget.seconds.total,
  };
}
```

Run it:

```bash
npx nf run examples/scripts/budget-aware.ts --config examples/nf.yaml
```

The run sends six statements, writes the script's `log` line to stderr and exits 0:

```text
  q1 · shop · SELECT {decimal SUM(l.amount) 2} AS revenue FROM order_lines · 1 rows · 14 ms
  ...
  q6 · shop · SELECT {decimal SUM(l.amount) 2} AS revenue FROM order_lines · 1 rows · 5 ms
  stopping after 6 months: the statement budget is spent
```

The result holds January to June, says that the answer is not complete, and reports the meters as the script read them:

```json
  "result": {
    "months": [
      {
        "month": "2025-01",
        "revenue": "599152.78"
      },
      ...
    ],
    "complete": false,
    "statements": {
      "total": 6,
      "spent": 6
    },
    "rows": {
      "total": 1000,
      "spent": 6
    },
    "seconds": 120
  },
```

The script shows the pattern rather than the best query, because one statement grouped by month with `sql.bucket` would answer all twelve months.

## When a budget is spent

A spent limit ends the run with one of three error codes, all with exit code 6. The recovery pairs in `examples/recover/` reproduce each one, and each pair's `fixed.ts` shows the restructured script. **Restructure first**: read fewer rows, send fewer statements, and let the database aggregate. The error's `next` never suggests raising a limit with `--budget`.

`BUDGET_EXCEEDED` means that the statements, rows, result bytes or artifact bytes ran out. [rows-into-script](../../examples/recover/BUDGET_EXCEEDED/rows-into-script) pulls all 60,000 order lines into the script to add them up:

```bash
npx nf run examples/recover/BUDGET_EXCEEDED/rows-into-script/fails.ts --config examples/nf.yaml --budget rows=5000
```

The error names the call and says what to do:

```json
  "error": {
    "code": "BUDGET_EXCEEDED",
    "message": "the row budget of 5000 is spent: q1 had more rows than the 5000 left",
    "ref": "q1",
    "next": "Read fewer rows: aggregate or filter in SQL, or set a smaller .opts({ limit }). If the question still needs more, and the script's own meta.budget set this limit, raise meta.budget; otherwise stop and tell the person which limit is too small and how much the question needs.",
    "see": "nf guide BUDGET_EXCEEDED"
  },
```

Its `fixed.ts` sums the amounts in SQL, reads one row and returns `15023525.64` under the same limit.

`ESTIMATE_EXCEEDED` means that the optimizer expects more rows than the `estimatedRows` limit allows, so the statement never runs. The `fails.ts` of [unaggregated-join](../../examples/recover/ESTIMATE_EXCEEDED/unaggregated-join), run with `--budget estimatedRows=10000`, stops with `the optimizer expects 60000 rows; this run allows 10000 per statement. The statement was not run`.

`TIME_EXCEEDED` means that the run's time ran out. The `fails.ts` of [subquery-per-row](../../examples/recover/TIME_EXCEEDED/subquery-per-row), run with `--budget seconds=1`, stops with `the time budget of 1 s is spent`, and its fix replaces a subquery per customer with one join.

When a restructured script still needs more and its own `meta.budget` set the limit, raise `meta.budget`. Otherwise an agent should stop and tell the person which limit is too small, because the run's limits are the person's decision.

## The warning at 1000 rows

Each awaited `sql` call returns at most 1000 rows unless it sets `.opts({ limit })`. This is not a budget, so the run goes on, but the rows have `truncated` set to `true`. When the call set no limit of its own, the envelope's `warnings` also says so. Awaiting the 1,983-row query of [above-median.ts](../../examples/scripts/above-median.ts) in place of loading it gives this warning:

```text
q1 (SELECT r.name AS region, c.id AS customer, {decimal SUM(l.am) returned 1000 rows and was cut at the default limit of 1000, so a result built from it may be incomplete. Aggregate in SQL, set .opts({ limit }), or load the query with local.table, which is not cut.
```

Treat that warning as a wrong answer. Aggregate in SQL, or load the query into the workspace with `local.table`, as `above-median.ts` does and [Use several sources](multiple-sources.md) explains. When you need only the first rows, set the limit yourself and check `truncated`, as [examples/scripts/cut-at-limit.ts](../../examples/scripts/cut-at-limit.ts) does.

## Next steps

- `npx nf guide budget --config examples/nf.yaml` prints the `budget` global in full.
- [examples/scripts/plan-first.ts](../../examples/scripts/plan-first.ts) compares a query's optimizer estimate with `budget.rows.remaining()` before it runs the query.
- [examples/scripts/big-result.ts](../../examples/scripts/big-result.ts) writes thousands of rows to a file with `save()` when they are too large for `resultBytes`.
