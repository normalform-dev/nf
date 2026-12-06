# Keeping field notes

Field notes are the agent's working memory about a database: each note records something a run learned about one table or column, such as what a status code means or how to filter on it, together with the refs of the calls that showed it. A script writes, updates and deletes notes, and later runs read them with `catalog.notes` and `catalog.search`. By default `nf` accepts each note on the run's behalf when the run returns, with `accepted_by` set to `auto:<run id>`, so nobody has checked it. Treat every note as guidance that you check against the data, never as the answer to a question.

## Read the notes first

Before you explore a table, read its notes in the same script that starts the exploration:

```ts
const about = await catalog.notes("orders");
```

Each row has the note's `id`, `table`, `column` (`null` for a note about the whole table), `text`, `accepted_by` and `accepted_at`. A note whose `accepted_by` starts with `auto:` was written by a run; any other value names a person who accepted it. `catalog.notes` never returns a note that is proposed, rejected or stale.

When you repair a script that failed, there is no exploration to start, so read the notes with `nf notes list --status accepted` on the command line, or with the `search` or `describe` tool through MCP, rather than in a script of their own, because that script would be a run before the fix. Keep `--status accepted`, because without it `nf notes list` also prints notes that are proposed, rejected or stale, which no run is given; it lists every table's notes, so read those whose `subject` names the table the error names.

## Write a note

Write a note when a run learned something that the next run would otherwise have to find again. Cite the refs of this run's calls that showed it, on the same source:

```ts
const kinds = await sql`SELECT status, COUNT(*) AS n FROM orders GROUP BY status`;
await notes.propose({ table: "orders", column: "status", text: "status is open, shipped or returned, in lower case", evidence: [kinds.ref] });
```

Write what the data looks like and how to query it, not figures such as counts or totals, which are wrong after the next write to the table. Proposing a note that says the same as an existing one confirms it instead of adding a copy. A proposal or an update reads the table's columns, which counts one statement; a delete counts none.

## Fix or delete a note

When a run contradicts a note, fix it in the same run. Rewrite it with `notes.update(id, { text, evidence })`, which keeps its id, or remove it with `notes.delete(id)` when it no longer holds at all:

```ts
await notes.update(note.id, { text: "status is open, shipped, returned or cancelled", evidence: [kinds.ref] });
```

`nf guide example update-note` prints a tested script that checks the notes about a column against a fresh profile, updates the one that is out of date and deletes its copies.

`nf` changes the notes folder only when the run returns, so a run that fails changes nothing.

## Notes a person decided about

A note that a person accepted, whose `accepted_by` does not start with `auto:`, is theirs: `notes.update` and `notes.delete` on it end the run with `REFUSED`. Leave it as it is, put what you learned in the result, and tell the person that the note looks wrong. A note that a person rejected is never served, and no run writes the same text about the same column again.

## When a source checks notes by hand

A source with `notes.accept: manual` in `nf.yaml` writes each note as `proposed`, and no run sees it until a person runs `nf notes accept`. Under that setting, tell the person which notes your run proposed, from the envelope's `notes` list.
