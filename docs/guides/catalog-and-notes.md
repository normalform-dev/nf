# Explore the catalog and leave field notes

This page shows how a script finds out what a database holds and how it writes down what it learned for the next agent. You will search, sample and profile the shop's tables, write a field note about the values of `orders.status`, read it back in a later run, fix it when it is out of date, and see what a person can still decide. It assumes that you have built `nf` and seeded the shop as the [quickstart](../quickstart.md) shows.

## What the catalog and field notes are

The `catalog` global describes the run's default source. Besides the structure calls (`catalog.tables`, `catalog.columns` and `catalog.keys`), it has three calls about content. `catalog.search(text)` finds tables, columns and accepted notes whose name or text contains a word, `catalog.sample(table, n)` returns a few rows, and `catalog.profile(table)` measures every column of a table.

A field note records one fact about a table or column, such as what a status code means, together with the evidence refs of the statements that support it. Notes are the agent's working memory about a database: scripts write, update and delete them, and later runs read the accepted ones through `catalog.notes`, `catalog.search` and the comments that `nf types` writes. By default `nf` accepts each note on behalf of the run that wrote it, and a person can still accept a note as their own, reject it, or ask for every note to wait for review.

## Look at a table

[examples/scripts/explore.ts](../../examples/scripts/explore.ts) finds the tables about orders, samples three order lines and profiles each column:

```ts
// Question: What is in the order_lines table, and which of its columns hold money?
// Uses: catalog.search, catalog.sample, catalog.profile
export const meta = {
  name: "explore",
  description: "Find the tables about orders, look at a few order lines, and profile each column",
} satisfies ScriptMeta;

export default async function () {
  const hits = await catalog.search("order");
  const sample = await catalog.sample("order_lines", 3);
  const profile = await catalog.profile("order_lines");
  // A compact summary: the agent reads this, not every row of the profile.
  return {
    tables: [...new Set(hits.filter((h) => h.kind === "table").map((h) => h.table))].sort(),
    sampleColumns: sample.columns.map((c) => c.name),
    columns: profile.map((p) => ({
      column: p.column, type: p.type, nulls: p.nullShare, distinct: p.distinct, min: p.min, max: p.max,
    })),
    money: profile.filter((p) => p.type === "decimal").map((p) => p.column),
  };
}
```

Run it:

```bash
npx nf run examples/scripts/explore.ts --config examples/nf.yaml
```

The progress lines show that the profile sent one statement per column, each with its own evidence ref, and that the profile itself is one more entry:

```text
  q1 · shop · catalog.search("order") · 4 rows · 41 ms
  q2 · shop · catalog.sample("order_lines", 3) · 3 rows · 5 ms
  q7 · shop · catalog.profile order_lines.quantity · 5 rows · 20 ms
  ...
  q8 · shop · catalog.profile order_lines.amount · 5 rows · 51 ms
  q6 · shop · catalog.profile order_lines.sku · 5 rows · 57 ms
  q3 · shop · catalog.profile("order_lines") · 5 columns
```

The result is a compact summary. The listing below keeps one of the five columns:

```json
  "result": {
    "tables": [
      "order_lines",
      "orders"
    ],
    "sampleColumns": [
      "id",
      "order_id",
      "sku",
      "quantity",
      "amount"
    ],
    "columns": [
      ...
      {
        "column": "amount",
        "type": "decimal",
        "nulls": 0,
        "distinct": 34973,
        "min": "1.00",
        "max": "499.99"
      }
    ],
    "money": [
      "amount"
    ]
  },
```

A sample is an ordinary `sql` call, so the budgets and restricted columns apply to it. The run above spent 7 statements: one for the search, one for the sample and one for each of the five columns.

## Write a note

Each row of a profile carries `ref`, the evidence ref of the statement that measured that column, so a script can cite it. [examples/scripts/propose-note.ts](../../examples/scripts/propose-note.ts) profiles `orders` and writes a note about the values of `status`:

```ts
// Question: What values does orders.status hold, written down as a field note for the next agent?
// Uses: catalog.profile, notes, notes.propose
export const meta = {
  name: "propose-note",
  description: "Profile a column and write a field note whose evidence is the profile's own statement",
} satisfies ScriptMeta;

export default async function () {
  const profile = await catalog.profile("orders");
  const status = profile.find((p) => p.column === "status")!;
  // Name the values, not their counts: a count is one day's figure, and wrong after the next order.
  const values = status.top.map((t) => String(t.value)).sort();
  const text = `orders.status is one of ${values.join(", ")}.`;
  // Accepted by auto:<run id>, unless nf.yaml sets notes.accept: manual.
  const { id } = await notes.propose({ table: "orders", column: "status", text, evidence: [status.ref] });
  return { id, evidence: status.ref };
}
```

Run it:

```bash
npx nf run examples/scripts/propose-note.ts --config examples/nf.yaml
```

The last progress line names the note, and the envelope's `notes` lists its id:

```text
  ...
  q5 · shop · catalog.profile orders.status · 3 rows · 19 ms
  q1 · shop · catalog.profile("orders") · 4 columns
  note note_c56435d1307e2688 · orders.status · proposed
```

When the run returns, `nf` writes the note to `examples/.nf/notes/shop/note_c56435d1307e2688.json`, because the notes folder is `.nf/notes/` beside `nf.yaml` unless `--notes-dir`, `NF_NOTES_DIR` or the `notes` field of `nf.yaml` names another. The shop's source does not set `notes.accept`, so it takes the default, `auto`: `nf` writes the note as accepted, with `accepted_by` set to `auto:` and the run's id, and the next run sees it at once. A run that fails writes no notes. In your own project, commit `.nf/notes/`, so that a person can review what runs wrote, as they review code: the `.nf/.gitignore` that `nf` writes ignores everything in `.nf/`, such as the runs, types, conformance reports and token key, except the notes and saved scripts. A script may write notes in `observe` mode, because notes go to the notes folder and never to the database.

Every ref in `evidence` must name a call of the same run, on the same source as the note, that finished before the note was written. A ref that breaks this rule ends the run with `BAD_ARGS`, even when the script catches the exception, with a message such as `notes.propose: q9 is not an evidence entry of this run`.

## Read the notes in a later run

[examples/scripts/read-notes.ts](../../examples/scripts/read-notes.ts) reads the accepted notes about `orders` and searches for the word "returned":

```ts
// Question: What have earlier runs and people written down about the orders table, and where does "returned" appear?
// Uses: catalog.notes, catalog.search
export const meta = {
  name: "read-notes",
  description: "Read the accepted field notes about a table, and search names and notes for a word",
} satisfies ScriptMeta;

export default async function () {
  const about = await catalog.notes("orders");
  const hits = await catalog.search("returned");
  return {
    notes: about.map((n) => ({ column: n.column, text: n.text, acceptedBy: n.accepted_by })),
    search: hits.map((h) => ({ kind: h.kind, table: h.table, column: h.column })),
  };
}
```

Run it with the same command as the other examples, changing only the file name. The note appears in both lists, and the search finds it although no table or column is named "returned":

```json
  "result": {
    "notes": [
      {
        "column": "status",
        "text": "orders.status is one of open, returned, shipped.",
        "acceptedBy": "auto:run_84102f7d0573"
      }
    ],
    "search": [
      {
        "kind": "note",
        "table": "orders",
        "column": "status"
      }
    ]
  },
```

An agent reads the notes about a table before it explores the table, and treats them as guidance that it checks against the data, never as the answer to a question. The note names the values of `status` and leaves out their counts, because a count is true for one day's data and wrong after the next order: a useful note says what the data looks like and how to query it, not the figures of one question.

## Fix or delete a note

When a run finds that a note no longer matches the data, it rewrites it with `notes.update`, and when the note no longer holds at all, it removes it with `notes.delete`. [examples/scripts/update-note.ts](../../examples/scripts/update-note.ts) checks the notes about `orders.status` against a fresh profile, rewrites the first one that does not say what the profile now shows, adding how to filter on the values, and deletes its copies:

```ts
  for (const n of about) {
    // A note that a person accepted is theirs: a run that updates or deletes it ends with REFUSED.
    if (!n.accepted_by.startsWith("auto:") || n.text === text) kept.push(n.id);
    else if (!updated.length) {
      await notes.update(n.id, { text, evidence: [status.ref] });
      updated.push(n.id);
    } else {
      await notes.delete(n.id);
      deleted.push(n.id);
    }
  }
```

An update keeps the note's id and writes the new text and evidence, with the updating run as the note's `run` and a new `accepted_at`, so a note always names the last run that confirmed it and says how recently that was. Proposing a note that says the same as an existing one confirms it the same way, instead of adding a copy. A delete removes the note's file when the run returns. If you commit the notes folder, git keeps the history of every change.

## A person's part

The notes are files, so a person can read them, edit their `text` or delete them like any file. `npx nf notes list --config examples/nf.yaml` lists every note with its status and `accepted_by`, which tells the notes that `nf` accepted on a run's behalf (`auto:<run id>`) from those that a person accepted:

```json
{
  "notes": [
    {
      "id": "note_c56435d1307e2688",
      "source": "shop",
      "subject": {
        "schema": "public",
        "table": "orders",
        "column": "status"
      },
      "text": "orders.status is one of open, returned, shipped.",
      "evidence": [
        "q5"
      ],
      "status": "accepted",
      "run": "run_84102f7d0573",
      "accepted_by": "auto:run_84102f7d0573",
      ...
    }
  ],
  "invalid": [],
  "unchecked": []
}
```

To check a note's evidence, read the run's envelope with `npx nf runs show <run id> --config examples/nf.yaml` and find the entry whose ref the note cites. Two commands record a person's decision, and no run changes it afterwards:

- `npx nf notes accept note_c56435d1307e2688 --by dana --config examples/nf.yaml` makes the note dana's. Later runs still read it, but a run that tries to update or delete it ends with `REFUSED`, so only a person changes it from then on.
- `npx nf notes reject <id> --config examples/nf.yaml` sets the note's status to `rejected`. No run sees it, changes it, deletes it or writes the same text about the same column again.

A team that wants a person to check every note before any run sees it sets `notes.accept: manual` on the source in `nf.yaml`. A run then writes each note with the status `proposed`, and it reaches later runs only after `nf notes accept`:

```yaml
sources:
  shop:
    type: postgres
    # ...
    notes:
      accept: manual
```

## When a note goes stale

When a table's columns change, its notes go stale, and a stale note is never served until a run confirms it again with `notes.update`, or proposes the same text again, which checks it against the columns as they are now. A stale note that a person accepted is the exception: no run changes it, so a run that proposes its text again writes a note of its own beside it, and the person's note stays stale until a person rejects it or deletes its file. `npx nf notes check --config examples/nf.yaml` marks every stale note. [Staleness](../reference.md#staleness) in the reference says which changes make which notes stale.

## Next steps

- [examples/scripts/archive-note.ts](../../examples/scripts/archive-note.ts) writes a note on a second source with `source("archive").notes.propose`, as [Use several sources](multiple-sources.md) sets up.
- `npx nf guide catalog --config examples/nf.yaml` prints every catalog call in full.
- [Field notes](../reference.md#field-notes) in the reference covers the note files, `notes.accept`, and every rule of `notes.propose`, `notes.update` and `notes.delete`.
