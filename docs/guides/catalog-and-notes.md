# Explore the catalog and leave field notes

This page shows how a script finds out what a database holds and how it writes down what it learned for the next agent. You will search, sample and profile the shop's tables, propose a field note about the values of `orders.status`, accept it as a person would, and read it back in a later run. It assumes that you have built `nf` and seeded the shop as the [quickstart](../quickstart.md) shows.

## What the catalog and field notes are

The `catalog` global describes the run's default source. Besides the structure calls (`catalog.tables`, `catalog.columns` and `catalog.keys`), it has three calls about content. `catalog.search(text)` finds tables, columns and accepted notes whose name or text contains a word, `catalog.sample(table, n)` returns a few rows, and `catalog.profile(table)` measures every column of a table.

A field note records one fact about a table or column, such as what a status code means, together with the evidence refs of the statements that support it. A script can only propose a note. A person then accepts or rejects it with `nf notes`, and later runs see only accepted notes, through `catalog.notes`, `catalog.search` and the comments that `nf types` writes.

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

## Propose a note

Each row of a profile carries `ref`, the evidence ref of the statement that measured that column, so a script can cite it. [examples/scripts/propose-note.ts](../../examples/scripts/propose-note.ts) profiles `orders` and proposes a note about the values of `status`:

```ts
// Question: What values does orders.status hold, written down as a field note for the next agent?
// Uses: catalog.profile, notes, notes.propose
export const meta = {
  name: "propose-note",
  description: "Profile a column and propose a field note whose evidence is the profile's own statement",
} satisfies ScriptMeta;

export default async function () {
  const profile = await catalog.profile("orders");
  const status = profile.find((p) => p.column === "status")!;
  const values = status.top.map((t) => `${t.value} (${t.count})`).join(", ");
  const text = `orders.status holds ${status.distinct} values: ${values}.`;
  // The note is proposed, not accepted: a person accepts it with nf notes accept before any run sees it.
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
  note note_e41ee648253252dc · orders.status · proposed
```

`nf` writes the note to `examples/.nf/notes/shop/note_e41ee648253252dc.json`, because the notes folder is `.nf/notes/` beside `nf.yaml` unless `--notes-dir`, `NF_NOTES_DIR` or the `notes` field of `nf.yaml` names another. In your own project, commit `.nf/notes/`, so that notes are reviewed like code: the `.nf/.gitignore` that `nf` writes ignores everything in `.nf/`, such as the runs, types, conformance reports and token key, except the notes and saved scripts. The run can propose notes in `observe` mode, because a proposed note changes nothing until a person accepts it.

Every ref in `evidence` must name a call of the same run, on the same source as the note, that finished before the proposal. A ref that breaks this rule ends the run with `BAD_ARGS`, even when the script catches the exception, with a message such as `notes.propose: q9 is not an evidence entry of this run`.

## Accept or reject the note

List the notes that wait for a decision:

```bash
npx nf notes list --status proposed --config examples/nf.yaml
```

Each note shows its subject, its text, its evidence and the run that proposed it:

```json
{
  "notes": [
    {
      "id": "note_e41ee648253252dc",
      "source": "shop",
      "subject": {
        "schema": "public",
        "table": "orders",
        "column": "status"
      },
      "text": "orders.status holds 3 values: shipped (11894), returned (4084), open (4022).",
      "evidence": [
        "q5"
      ],
      "status": "proposed",
      "run": "run_84102f7d0573",
      ...
    }
  ],
  "invalid": [],
  "unchecked": []
}
```

To check the evidence, read the proposing run's envelope with `npx nf runs show <run id> --config examples/nf.yaml` and find the entry whose ref the note cites. When the note is right, accept it under your name:

```bash
npx nf notes accept note_e41ee648253252dc --by dana --config examples/nf.yaml
```

The command prints the note with `"status": "accepted"`, `"accepted_by": "dana"` and the time. When the note is wrong, `npx nf notes reject <id> --config examples/nf.yaml` sets its status to `rejected`, and no run ever sees it.

## Read accepted notes

[examples/scripts/read-notes.ts](../../examples/scripts/read-notes.ts) reads the accepted notes about `orders` and searches for the word "returned":

```ts
// Question: What have people accepted as true about the orders table, and where does "returned" appear?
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

Run it with the same command as the other examples, changing only the file name. Before the note was accepted, both lists were empty. Now the note appears in both, and the search finds it although no table or column is named "returned":

```json
  "result": {
    "notes": [
      {
        "column": "status",
        "text": "orders.status holds 3 values: shipped (11894), returned (4084), open (4022).",
        "acceptedBy": "dana"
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

## When a note already exists or goes stale

A note's id is a digest of its source, subject, text and columns, so running `propose-note.ts` again proposes nothing new. The envelope lists the same id and carries the warning `field note note_e41ee648253252dc already exists with status accepted; it was left as it is`.

When a table's columns change, its notes go stale, and a stale note is never served and cannot be accepted. `npx nf notes check --config examples/nf.yaml` marks every stale note, and a run must then propose the fact again. [Staleness](../reference.md#staleness) in the reference says which changes make which notes stale.

## Next steps

- [examples/scripts/archive-note.ts](../../examples/scripts/archive-note.ts) proposes a note on a second source with `source("archive").notes.propose`, as [Use several sources](multiple-sources.md) sets up.
- `npx nf guide catalog --config examples/nf.yaml` prints every catalog call in full.
- [Field notes](../reference.md#field-notes) in the reference covers the note files and every rule of `notes.propose`.
