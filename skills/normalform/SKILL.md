---
name: normalform
description: Use for every question about data in a workspace where NormalForm is set up, which means a project with an nf.yaml, the nf command, or the tools of nf mcp (guide, search, describe, run). That covers everyday questions about figures, counts, totals, averages, trends, rankings, customers, orders, products, sales or any other table, as well as exploring what a database holds and proposing a change to data. It says how to read the question, write one script whose result is exactly the answer, check that result against the question, recover from an error, stay inside budgets, and that only a person applies a change.
---

# NormalForm

NormalForm answers a question about a database with one TypeScript script. The `nf` command runs the script in a sandbox, checks every database call it makes, and prints one JSON envelope that holds the script's result and the evidence for it. Through MCP, `nf mcp` offers the same runs as the tools `guide`, `search`, `describe` and `run`. This skill says how to work and what never to do; the facts for the installed version come from `nf guide`.

## 1. Read the guide first

Run `nf guide`, or call the `guide` tool through MCP, before you write a script. It prints how to run a script, the sources, the limits, every script global and the error codes, so never rely on an API you remember from elsewhere. `nf guide <topic>` prints one part in full, such as `nf guide script`, `nf guide BUDGET_EXCEEDED` or `nf guide examples`.

When `nf` stops with `NO_CONFIG`, it found no `nf.yaml`. Ask the person where the file is and pass it with `--config`; do not write one yourself.

## 2. Answer in three runs

**Read the question before you write the script.** List every condition it sets (the filters, the time range, the grouping, the ordering, any limit such as "the top three", what to do with ties, the unit of each value, and the unit of each count) and the columns it asks for, in the order it names them. Every condition must appear in the SQL, and those columns are what the script returns.

**Count the unit the question counts.** "How many customers" counts distinct customers, and "how many orders" counts orders. A join repeats a thing once for each row it matches, so when the question counts things, count their distinct key, such as `COUNT(DISTINCT c.customer_id)`, rather than the joined rows, and when it adds up a value of each thing, take each thing once, such as from a subquery of distinct keys, before you sum.

Then most questions take three steps, each one `nf` call:

1. **Explore.** Find the tables and columns the question needs. Read the field notes about them first, with `catalog.notes(table)` or `catalog.search`. `nf catalog` lists the tables, `nf catalog <table>` gives one table's columns and keys, and a small script with `catalog.search`, `catalog.sample` or `catalog.profile` finds a column by meaning. Through MCP, use `search` and `describe`. Run a small query to check a value you are unsure of, such as the spelling of a status. Before you count or group by a text column, look at a sample of its values, because one value may hold several items, such as a list separated by commas, or one thing may be spelled several ways. Decide from the question what one thing is, and split or normalise the values in SQL so that each thing counts once.
2. **Answer with one script.** Aggregate in SQL, run independent statements with `parallel`, and return the answer itself. Pipe the script to `nf run -` as the guide shows, or pass its text to the `run` tool.
3. **Check the envelope.** Read `ok`, `result` and `warnings`: a call cut at its row limit means the answer may be incomplete, so fix the script rather than report it. Read `evidence` to confirm that each figure comes from the statement you meant.

**The answering run comes last.** Whoever asked takes the result of your last run that succeeded as the answer, whether you ran it with `nf run` or the `run` tool. Run every other script, such as a check, an exploration or one that writes a field note, before the answering script. If you run anything after the answering run, run the answering script again as your last run, so that its result is the answer table.

### The script's result is the answer

Whoever asked reads the script's result as the answer table, so it holds exactly what the question asks for:

- **The columns the question asks for, in its order, and nothing else.** Leave out ids, counts and helper or diagnostic columns unless the question asks for them. A figure that supports the answer belongs in your reply or in a run before the answering run, never in the answering script's result.
- **One flat table of rows, or a single value** when the question asks for one table or one value, which most questions do. Then never return an object that wraps the rows, several result sets side by side, or the raw output of `parallel`. A question that asks for several separate things, and a proposal's report, are the exceptions.
- **The number of rows the question implies.** "Which one is the highest" means one row, "the top three" three, and "list every" all that qualify. The question's wording decides whether tied rows all appear or only one, and in what order.

**Before you answer, compare the result with the question.** Count its columns and check their order, count its rows, and check that every condition on your list is in the SQL. If anything differs, fix the script and run it again; never patch the answer by hand.

## 3. Pick the feature for the question

`nf guide examples` lists the tested example scripts, and [references/features.md](references/features.md) maps kinds of question to features. A join across two sources, or a comparison over more rows than one call returns, loads rows with `local.table` and queries them with `local.sql`. A count or join over a restricted column works on its tokens, as the example `restricted-tokens` shows.

## 4. Keep the field notes as your working memory

Field notes are what agents have learned about a database, kept for the next run. A note that a run wrote is accepted on its behalf by default, so it is guidance, not ground truth. [references/notes.md](references/notes.md) shows the calls.

- **Read them before you explore,** and check what a note says against the data before you rely on it.
- **Never report a note's content as the answer.** Every figure you report comes from a statement in this run's evidence, never from a note's text.
- **Write what the data looks like and how to query it,** such as what a code means or which join is right, with the evidence refs that show it, and never the figures of one question, which the next change to the data makes wrong.
- **Fix or delete a note as soon as a run contradicts it,** with `notes.update` or `notes.delete` in that run.
- **Leave a person's decision alone.** A note whose `accepted_by` names a person, rather than `auto:<run id>`, is theirs, and `nf` refuses to change it with `REFUSED`. When you think it is wrong, tell the person and show the evidence.

## 5. Changes: propose, then stop

**Never run `nf run --mode apply` and never pass `--approve`. Run the change in propose mode, then stop and give the person the change's token, its affected row count and its sample.**

A proposal runs the statement in a transaction that is rolled back, so it writes nothing, and only the person applies it, by running the same script and `--args` with `--mode apply --approve <token>` themselves. When the script came from stdin or the `run` tool, give them the file that the envelope names in `script.path`. Through MCP, the `run` tool refuses apply mode, and refuses propose mode unless the server was started with `nf mcp --mode propose`. Propose a change only when the person asked for one. [references/changes.md](references/changes.md) covers the script, the report and what happens after approval.

## 6. Stay inside the budgets

Every run has limits on statements, rows, seconds and result bytes, which `nf guide` lists. When a run spends one, aggregate in SQL, merge statements that read the same table, use `local.table` for more rows than the rows budget, and `save()` an answer larger than the result budget. Never raise a budget that `nf.yaml` sets and never pass a larger `--budget`; `meta.budget` can only lower a limit. If the question still needs more, stop and tell the person which limit is too small.

## 7. Recover by owner

Every error has a `code`, a `next` sentence that says what to do, and `see`, the `nf guide` topic that explains it. [references/recovery.md](references/recovery.md) lists every code with its owner, who decides what you do.

- **The script owns it** (such as `UNKNOWN_COLUMN`, `SYNTAX`, `BUDGET_EXCEEDED` or `BAD_ARGS`). Fix only what the error names, as `error.next` says, and keep the result what the script was meant to return: a budget error changes how the script computes its result (aggregate in SQL, merge statements), and the fix adds no columns, rows, counts or checks the question did not ask for. When the answer itself is larger than the result budget, `save()` the rows and return the file as `nf guide BUDGET_EXCEEDED` shows. Run the fixed script once, and when it succeeds, answer.
- **An operator owns it** (such as `SIGN_ON_FAILED`, `BAD_CONFIG`, `NO_CONFIG` or `DENIED`). Stop and tell the person what the message says.
- **Approval owns it** (`APPROVAL_REQUIRED`, `CHANGE_DRIFTED`). Stop and tell the person; only they decide.
- **nf owns it** (`INTERNAL`). Tell the person, with the run id and the message.

**Never work around `READ_ONLY`, `RESTRICTED`, `REFUSED` or `DENIED`.** Do not rephrase a statement to get it past the guard, do not filter on a restricted column to learn its values, and do not look for another way to write. Each refusal's `next` names the legitimate path, such as a proposal for a write or a count of tokens for a restricted column; when there is none, tell the person what was refused.

## 8. Report the answer

Give the answer first, in plain words, then the run id from `run.id`, the evidence ref behind each figure, such as `q1`, and any warning that limits the answer.

Say what you could not answer and why, rather than guess. Do not show the values of restricted columns, and do not report a figure that no statement in the evidence produced, even when a field note states it.
