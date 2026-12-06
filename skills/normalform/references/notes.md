# Keeping field notes

Field notes are NormalForm's working memory about a database. Each note records something a run learned about one table or column, such as what a status code means or how to filter on it, together with the refs of the calls that showed it. A script writes, updates and deletes notes, and later runs read them with `catalog.notes` and `catalog.search`.

By default `nf` accepts each note on the run's behalf when the run returns, with `accepted_by` set to `auto:<run id>`, so nobody has checked it. Treat every note as guidance that you check against the data, never as the answer to a question.

## Read the notes first

Start the first script for a new question by reading the notes, before any other call. Search by the terms the question uses, then read the notes of each table you will query:

```ts
const found = await catalog.search("status"); // rows whose kind is "note" are notes
const about = await catalog.notes("orders");
```

Do both, because a note is filed under one table and column but often explains a neighbouring one, such as a note on a price column that says how a total column is computed. `catalog.search` matches the text of notes, and `catalog.notes` returns every note of a table, so each finds such a note where a lookup of one column would miss it.

Each `catalog.notes` row has the note's `id`, `table`, `column` (`null` for a note about the whole table), `text`, `accepted_by` and `accepted_at`. A note whose `accepted_by` starts with `auto:` was written by a run; any other value names a person who accepted it. `catalog.notes` never returns a note that is proposed, rejected or stale.

When a note answers the question, confirm it rather than rediscover it: the answering script checks the note's claim against the data, and your reply cites the note's id. When the check contradicts the note, fix it as [Fix or delete a note](#fix-or-delete-a-note) says.

When you repair a script that failed, there is no exploration to start, so read the notes with `nf notes list --status accepted` on the command line, or with the `search` or `describe` tool through MCP. Don't run a script of their own, because that script would be a run before the fix. Keep `--status accepted`, because without it the list also holds notes that are proposed, rejected or stale, which no run is given. The list covers every table, so read the notes whose `subject` names the table the error names.

## What to write

Write a note whenever a run learns something that the next run would otherwise have to find again. Don't wait to be asked. Good notes record:

| What you learned | Example note |
|---|---|
| How you got past an error | "Dividing two decimal columns needs a CAST to DECIMAL(12,2) first, or the statement fails with a precision error" |
| A column whose type or format is not what its name suggests | "order_date is text in YYYYMMDD form, not a date; compare it as text or convert it first" |
| What a code means, or how a value is spelled | "status is open, shipped or returned, in lower case" |
| Which table, join or column is the right one | "Join order_lines to orders on order_id; line_id is not the order's key" |

Never write the figures of one question, such as a count or a total, because they are wrong after the next change to the data. Attach a lesson about the SQL dialect to the table whose column needed it, so that a run on that table finds it.

## Write a note

Propose the note in the script whose successful call shows the fact, and cite that call's ref on the same source. A failed call supports nothing.

```ts
const kinds = await sql`SELECT status, COUNT(*) AS n FROM orders GROUP BY status`;
await notes.propose({ table: "orders", column: "status", text: "status is open, shipped or returned, in lower case", evidence: [kinds.ref] });
```

`notes.propose` leaves the script's result alone, so the answering script may propose notes too. A proposal or an update reads the table's columns, which counts as one statement; a delete counts none.

## Extend a note rather than add a copy

Before you propose a note, compare it with the notes you already read for that table, whatever column each is filed under. When one states the same fact, update it with what you learned. `nf` merges a proposal into an existing note only when the text is the same, so a reworded fact, or one filed under another column, becomes a second note.

## Fix or delete a note

When a run contradicts a note, fix it in the same run. `notes.update(id, { text, evidence })` rewrites it and keeps its id, and `notes.delete(id)` removes a note that no longer holds at all:

```ts
await notes.update(note.id, { text: "status is open, shipped, returned or cancelled", evidence: [kinds.ref] });
```

`nf guide example update-note` prints a tested script that checks the notes about a column against a fresh profile, updates the one that is out of date and deletes its copies.

`nf` changes the notes folder only when the run returns, so a run that fails changes nothing.

## Notes a person decided about

A note that a person accepted, whose `accepted_by` does not start with `auto:`, is theirs. `notes.update` and `notes.delete` on it end the run with `REFUSED`. Leave the note as it is, put what you learned in the result, and tell the person that the note looks wrong. A note that a person rejected is never served, and no run writes the same text about the same column again.

## When a source checks notes by hand

A source with `notes.accept: manual` in `nf.yaml` writes each note as `proposed`, and no run sees it until a person runs `nf notes accept`. Under that setting, tell the person which notes your run proposed, from the envelope's `notes` list.
