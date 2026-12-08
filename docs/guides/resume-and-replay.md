# Resume and replay a run

Every run keeps a folder with its script and a journal of what each call returned. This page shows how to find an earlier run, how to rerun a fixed script with `--resume` so that the calls that already succeeded are not sent again, and how to check a reported answer with `--replay`, which reads only the journal and connects to no database. It assumes that you have built `nf` and seeded the shop as the [quickstart](../quickstart.md) shows.

## What a run keeps

Each run writes a folder named after its run id into the runs folder. `nf` picks that folder from `--runs-dir`, then the environment variable `NF_RUNS_DIR`, then `runsDir` in `nf.yaml`, and otherwise uses `.nf/runs` beside `nf.yaml`, or `~/.nf/runs` when there is no `nf.yaml`. Before `nf` kept runs beside `nf.yaml`, every project kept them in `~/.nf/runs`, where they still are; pass `--runs-dir ~/.nf/runs` to resume, replay or show one of them. `examples/nf.yaml` sets `runsDir: ../.nf/runs`, so the examples keep their runs in `.nf/runs` at the top of the repository.

The folder holds the script as it ran (`script.ts`), references to the sources’ dialect cards (`source-refs.json`), the envelope (`result.json`), any files that `save()` wrote (`artifacts/`), and the journal (`journal.jsonl`). The journal has one line per call, with the statement, its parameters and the rows the database returned. Because it holds those rows, `nf` creates the folder so that only your user can read it. A run with `--no-journal` keeps no folder, so it can be neither resumed nor replayed.

Each source card is stored once under `<runs dir>/sources/<sha256>/source.json`. When moving a run to replay it elsewhere, include its referenced snapshots. Older runs carry their cards in their own `sources.json`.

Use `nf run query.ts --no-store-result` to receive the answer and omit the script’s returned `result` from `result.json` and `nf runs show`. For all runs in a project, set `storeResult: false` in `nf.yaml`. Both settings also work with `nf mcp`. The journal still contains the query rows needed for resume and replay, and `save()` still writes artifacts.

## Run the example

[examples/scripts/evidence-refs.ts](../../examples/scripts/evidence-refs.ts) asks what the shop sold in 2025 and returns the figure with where it came from:

```ts
// Question: How much did the shop sell in 2025, and which statement, source and columns does the figure come from?
// Uses: sql, sql.decimal, rows.ref, rows.columns, rows.source, rows.elapsedMs, rows.truncated, rows.cached
export const meta = {
  name: "evidence-refs",
  description: "One figure, returned with the provenance of the rows it was read from",
} satisfies ScriptMeta;

export default async function () {
  const rows = await sql`
    SELECT ${sql.decimal(sql`SUM(l.amount)`, 2)} AS revenue
    FROM order_lines l JOIN orders o ON o.id = l.order_id
    WHERE o.order_date >= ${"2025-01-01"} AND o.order_date < ${"2026-01-01"}`;
  // The provenance is not part of the rows: JSON.stringify(rows) drops it, so copy what the answer should cite.
  return {
    revenue: rows[0]!.revenue,
    ref: rows.ref,
    source: rows.source,
    columns: rows.columns.map((c) => `${c.name} ${c.nativeType}`),
    truncated: rows.truncated,
    cached: rows.cached,
    timed: rows.elapsedMs >= 0,
  };
}
```

Run it:

```bash
npx nf run examples/scripts/evidence-refs.ts --config examples/nf.yaml
```

The envelope's `run.id` names the run folder, and `cached` is `false` because the database answered the call:

```json
  "run": {
    "id": "run_db9afa5b480e",
    "mode": "observe",
    "elapsed_ms": 87,
    "resumed_from": null,
    "replay": false
  },
  ...
  "result": {
    "revenue": "7502155.54",
    "ref": "q1",
    "source": "shop",
    "columns": [
      "revenue numeric"
    ],
    "truncated": false,
    "cached": false,
    "timed": true
  },
```

Your run id will differ. Use your own in the commands below.

## Find an earlier run

List the runs, newest first:

```bash
npx nf runs --config examples/nf.yaml
```

Each entry gives the run's id, when it started, its mode, its exit code and the first line of its script:

```json
{
  "runsDir": ".../.nf/runs",
  "runs": [
    {
      "id": "run_db9afa5b480e",
      "time": "2026-12-05T20:39:31.330Z",
      "mode": "observe",
      "exit": 0,
      "firstLine": "// Question: How much did the shop sell in 2025, and which statement, source and columns does the figure come from?"
    },
    ...
  ]
}
```

`npx nf runs show run_db9afa5b480e --config examples/nf.yaml` prints that run's envelope again, as it was kept in `result.json`.

## Resume after a fix

When a run fails partway, fix the script and run it again with `--resume <run id>`. `nf` answers every `sql`, named tool, `describe`, `explain` and catalog call that succeeded in the earlier run from its journal, and sends only the rest, so a long script does not repeat its expensive statements. `propose` and `apply` always run again, and so do `catalog.notes` and `catalog.search`, because a note may have been written, changed, accepted or rejected since.

The recovery pair [SCRIPT_UNKNOWN_COLUMN/wrong-alias](../../examples/recover/SCRIPT_UNKNOWN_COLUMN/wrong-alias) sends the same revenue statement and then reads a column named `total`, which the statement does not return. Run the broken version:

```bash
npx nf run examples/recover/SCRIPT_UNKNOWN_COLUMN/wrong-alias/fails.ts --config examples/nf.yaml
```

The statement succeeds, and the script then fails with exit 1:

```json
  "error": {
    "code": "SCRIPT_UNKNOWN_COLUMN",
    "message": "no column total in q1 (SELECT {decimal SUM(l.amount) 2} AS revenue FROM order_lines). Its columns: revenue",
    "at": {
      "line": 9
    },
    "next": "Read a column that the message lists, or alias the column in the SQL to the name the script reads.",
    "see": "nf guide SCRIPT_UNKNOWN_COLUMN"
  },
```

The pair's `fixed.ts` reads `revenue` instead. Resume it from the failed run's id:

```bash
npx nf run examples/recover/SCRIPT_UNKNOWN_COLUMN/wrong-alias/fixed.ts --config examples/nf.yaml --resume run_a8fd9ca66117
```

The run returns `"7502155.54"` and exits 0. Its `run.resumed_from` names the failed run, the evidence entry of `q1` shows `"cached": true` with an `elapsed_ms` of 0, and the envelope's `budget` shows 0 statements spent, because nothing reached the database.

When the statement itself fails on the database, as with a misspelled column in the SQL, the run exits 3. If an earlier call of that run succeeded, the error's `next` ends with `Fix the statement and rerun with --resume <run id>; the calls the journal can answer are not sent again.` The fixed statement is then sent, and the calls before it come from the journal.

## Replay to check a result

`--replay <run id>` runs the script again without connecting to any database. Every call is answered from the journal, so you can check that an answer someone reported really follows from its run, even after the data has changed:

```bash
npx nf run examples/scripts/evidence-refs.ts --config examples/nf.yaml --replay run_db9afa5b480e
```

The replay returns the same revenue, with `cached` set to `true`, and its `run` says that it was a replay:

```json
  "run": {
    "id": "run_c666aa37c328",
    "mode": "observe",
    "elapsed_ms": 49,
    "resumed_from": null,
    "replay": true
  },
```

`--resume` and `--replay` cannot be used together, and neither works with `--no-journal`.

## What REPLAY_MISS means

A replay can answer only the calls that the earlier run made. When the script, or its arguments, produce a call that the journal does not have, the replay stops with `REPLAY_MISS` and exit 3 rather than send anything. [examples/scripts/lookup.ts](../../examples/scripts/lookup.ts) shows this when it replays an October run with the arguments for November:

```bash
npx nf run examples/scripts/lookup.ts --config examples/nf.yaml --args '{"customer":5,"month":"2024-10"}'
npx nf run examples/scripts/lookup.ts --config examples/nf.yaml --args '{"customer":5,"month":"2024-11"}' --replay run_217504c1ce0e
```

The second command names the first run's id and fails at its first call:

```json
  "error": {
    "code": "REPLAY_MISS",
    "message": "q1 (orders of the month) is not in the journal of run_217504c1ce0e: a replay sends nothing",
    "ref": "q1",
    "next": "A replay answers only the calls the earlier run made, so replay the script unchanged, or use --resume instead of --replay so that the new calls are sent.",
    "see": "nf guide REPLAY_MISS"
  },
```

To check the earlier answer, replay the script unchanged with its original arguments. To get a new answer that reuses what the journal has, use `--resume`, which sends the calls the journal lacks.

## Next steps

- [Read the envelope](read-the-envelope.md) explains the `run` and `evidence` fields of an envelope, where a resumed or replayed run shows `resumed_from`, `replay` and `cached`.
- [Run folders](../reference.md#run-folders) in the reference lists every file a run keeps.
- `npx nf guide REPLAY_MISS --config examples/nf.yaml` prints the code's meaning, who fixes it and what to do.
- [Work within budgets](budgets.md) explains why a resumed run spends less.
