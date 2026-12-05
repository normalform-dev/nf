# Read the envelope

Every run prints one JSON document on stdout, the envelope, which holds the answer and the evidence behind it. This page reads the envelope of the revenue run from the [quickstart](../quickstart.md) part by part, and then the envelope of the same script when its run fails.

## Read it in this order

Read the envelope's top-level fields in this order:

| Field | What it tells you |
|---|---|
| `ok` | Whether the script returned a result. When it is `false`, read `error` instead of `result` |
| `result` | What the script returned |
| `warnings` | Anything that limits the result, such as a list that was cut short. Read it even when `ok` is `true` |
| `evidence` | Every call the script made, with its statement, parameters and row count |
| `sources` | Which databases the run used, and which identity it signed on as |
| `changes`, `artifacts` | The changes the script proposed and the files it saved |
| `budget` | How much of each limit the run spent |
| `script`, `run` | Which script ran, and the run's id and mode |

The [reference](../reference.md#the-envelope) describes every field.

The examples below come from this run:

```bash
npx nf run examples/scripts/revenue.ts --config examples/nf.yaml --args '{"year":2025}'
```

## ok and the exit code

`ok` is `true` when the script returned, and the run then exits with code 0. A failed run sets `ok` to `false` and exits with a code from 1 to 7 that gives the kind of failure, such as 2 for bad arguments or configuration and 6 for a spent budget. The [exit codes](../reference.md#exit-codes) table lists them all.

## result

`result` holds exactly what the script returned. The revenue script returns the year, each region's total, the months and the five largest customers, and also cites where its figures came from:

```json
  "result": {
    "year": 2025,
    "byRegion": {
      "Central": "1463915.10",
      ...
    },
    ...
    "evidence": {
      "byMonth": "q1",
      "top5": "q2"
    }
  },
```

The script built `result.evidence` itself from `byMonth.ref` and `top.ref`, because each set of rows knows the ref of the call that read it. `q1` and `q2` point into the envelope's `evidence` list.

## evidence

`evidence` lists every call the script made, in the order the calls started, each under its ref. This is `q2`, the statement behind `top5`:

```json
    {
      "ref": "q2",
      "phase": "Aggregate",
      "label": "top 5 customers",
      "kind": "sql",
      "source": "shop",
      "statement": "SELECT c.id, c.name, CAST(SUM(l.amount) AS DECIMAL(38, 2)) AS revenue\n      FROM order_lines l\n      JOIN orders o ON o.id = l.order_id\n      JOIN customers c ON c.id = o.customer_id\n      WHERE o.order_date >= $1 AND o.order_date < $2\n      GROUP BY c.id, c.name ORDER BY SUM(l.amount) DESC, c.id LIMIT 5",
      "portable": "SELECT c.id, c.name, {decimal SUM(l.amount) 2} AS revenue\n      FROM order_lines l\n      JOIN orders o ON o.id = l.order_id\n      JOIN customers c ON c.id = o.customer_id\n      WHERE o.order_date >= ? AND o.order_date < ?\n      GROUP BY c.id, c.name ORDER BY SUM(l.amount) DESC, c.id {limit 5}",
      "params": [
        "2025-01-01",
        "2026-01-01"
      ],
      "rows": 5,
      "truncated": false,
      "elapsed_ms": 34,
      "cached": false,
      "ran_at": "2026-12-05T20:35:33.568Z"
    }
```

`statement` is the SQL that PostgreSQL received, with the portable fragments already turned into its dialect, and `portable` is the same statement as the script wrote it. `params` holds the values that the script passed in `${...}`, which reached the database as parameters. `label` and `phase` come from the script's `.opts({ label })` and `phase()` calls. `truncated` is `true` when the statement had more rows than its limit. `cached` is `true` when a resumed run answered the call from an earlier run's journal instead of sending it.

The progress lines on stderr summarize the same entries:

```text
▸ Aggregate
  q2 · shop · top 5 customers · 5 rows · 34 ms
  q1 · shop · revenue by region and month · 60 rows · 62 ms
```

## warnings

The revenue run has none. A warning is a plain sentence about something that limits the result, and two kinds come up often. When the statement of a `sql` call that set no limit of its own has more than 1000 rows, the script receives the first 1000, and `nf` warns with a sentence of this form:

```text
q1 (SELECT id FROM orders) returned 1000 rows and was cut at the default limit of 1000, so a result built from it may be incomplete. Aggregate in SQL, set .opts({ limit }), or load the query with local.table, which is not cut.
```

When a call fails on the database, the warning names its ref, its label and its error code, followed by what to do next, even when the script caught the error and returned. The reference lists [every warning](../reference.md#the-envelope).

## sources

`sources` names the databases the run used and what kept it from writing:

```json
  "sources": [
    {
      "name": "shop",
      "engine": "postgresql",
      "version": "17.12 (Debian 17.12-1.pgdg13+1)",
      "level": 3,
      "contract": "1.1",
      "identity": {
        "user": "nf_reader",
        "can_write": false
      },
      "read_only": [
        "identity",
        "transaction"
      ]
    }
  ],
```

The run read as `nf_reader`, and `read_only` names both things that kept it from writing: an identity with no write privilege, and a read-only transaction around each statement. `level` is the source's [level](../quickstart.md#check-the-source), and `contract` is the version of the interface that its adapter implements. A run that proposes or applies a change also names the writer identity here, in `writer`.

## changes and artifacts

Both lists are empty for the revenue run. `changes` gets an entry for each change a script proposes, as [Change data](change-data.md) shows, and `artifacts` lists the files a script wrote with `save()`.

## budget

`budget` gives each limit of the run and how much of it the run spent:

```json
  "budget": {
    "statements": {
      "total": 200,
      "spent": 2
    },
    "rows": {
      "total": 100000,
      "spent": 65
    },
    "seconds": {
      "total": 120,
      "spent": 0.184
    },
    "result_bytes": {
      "total": 1000000,
      "spent": 4787
    },
    "artifact_bytes": {
      "total": 100000000,
      "spent": 0
    }
  }
```

The run sent 2 statements and read 65 rows: 60 rows of region and month, and 5 customers. A run that reaches a limit stops with `BUDGET_EXCEEDED` or `TIME_EXCEEDED`, and the fix is a script that does more of its work in SQL, not a larger budget.

## When a run fails

Run the same script with the year as a string instead of a number:

```bash
npx nf run examples/scripts/revenue.ts --config examples/nf.yaml --args '{"year":"2025"}'
```

The run exits with code 2 before it sends anything, and the envelope holds an `error` in place of a `result`:

```json
{
  "ok": false,
  ...
  "error": {
    "code": "BAD_ARGS",
    "message": "args do not match meta.args: /year must be integer",
    "next": "Pass arguments that match meta.args, or fix the call's options or parameters as the message says.",
    "see": "nf guide BAD_ARGS"
  },
  "evidence": [],
  ...
```

`code` names what went wrong, `message` explains it, `next` says what to do, and `see` names the command that explains the code in full:

```bash
npx nf guide BAD_ARGS
```

It prints the code's meaning and who fixes it, followed by a failing script and its fix for each tested cause:

```text
## BAD_ARGS

Exit 2. Owner: script. Inside `parallel` and `pipeline`, the call returns null instead of ending the run.

The arguments do not match meta.args or a saved script's @param lines, or a call's options or parameters are not ones it takes.

Next: Pass arguments that match meta.args, or fix the call's options or parameters as the message says.

### unknown-table-in-sample
...
```

An error from the database carries more: `ref` names the failed call in `evidence`, and for a misspelled name `candidates` lists the real names the statement may have meant.

## Next steps

- [Change data](change-data.md) reads the `changes` entry of a proposed change.
- [Answer a question](answer-a-question.md) writes a script of your own.
- [Error codes](../reference.md#error-codes) lists every code, what causes it and what to do next.
