---
name: normalform
description: Use for every question about data in a workspace where NormalForm is set up, which means a project with an nf.yaml, the nf command, or the tools of nf mcp (guide, search, describe, run). That covers everyday questions about figures, counts, totals, averages, trends, rankings, customers, orders, products, sales or any other table, as well as exploring what a database holds and proposing a change to data. It says how to read the question, write one script whose result is exactly the answer, check that result against the question, recover from an error, stay inside budgets, keep field notes as nf's working memory, and that only a person applies a change.
---

# NormalForm

NormalForm answers a question about a database with one TypeScript script. The `nf` command runs the script in a sandbox, checks every database call it makes, and prints one JSON envelope that holds the script's result and the evidence for it. Through MCP, `nf mcp` offers the same runs as the tools `guide`, `search`, `describe` and `run`.

## 1. Read the guide first

Your first call is the plain `nf guide`, or the `guide` tool with no topic, also when the task starts from an error, because only it prints the index of script globals. It also lists the sources, limits and error codes, so never rely on an API you remember. `nf guide <topic>` prints one part in full, such as `nf guide BUDGET_EXCEEDED`, and like `nf catalog` and `describe` it comes after the plain guide.

When `nf` stops with `NO_CONFIG`, it found no `nf.yaml`. Ask the person where the file is and pass it with `--config`; do not write one yourself.

## 2. Field notes are your working memory

Field notes are NormalForm's working memory: what earlier runs learned about a database, kept for the next run. Read them at the start of every new question, write a note whenever you learn something, and keep them right. By default `nf` accepts a run's notes on its behalf, so a note is guidance that you check against the data, never ground truth. [references/notes.md](references/notes.md) shows the calls.

- **Read them first.** Your first script for a new question starts with `catalog.search` for each table, column and business term the question names, because it also matches the text of notes, and then `catalog.notes` for each table you will query. When a note already answers the question, confirm it against the data and cite its id.
- **Write what you learn, without being asked, in the run that learns it.** Record how you got past an error, a column whose type or format differs from what its name suggests, what a code means or how a value is spelled, and which table, join or column is the right one. Cite the ref of the successful call that shows it, and never write one question's figures, which the next change to the data makes wrong. The answering script may propose notes too, because a proposal leaves its result alone.
- **Extend a note rather than add a copy.** When a note already covers the fact, update it with `notes.update`. A proposal merges into an existing note only when it says exactly the same thing.
- **Fix or delete a note as soon as a run contradicts it,** with `notes.update` or `notes.delete` in that run.
- **Never report a note's content as the answer;** every figure you report comes from this run's evidence.
- **Leave a person's decision alone.** A note whose `accepted_by` names a person, rather than `auto:<run id>`, is theirs, and `nf` refuses to change it with `REFUSED`. When you think it is wrong, tell the person and show the evidence.

## 3. Explore, answer, check

**Read the question before you write the script.** List every condition it sets (the filters, the time range, the grouping, the ordering, any limit such as "the top three", what to do with ties, the unit of each value, and the unit of each count) and the columns it asks for, in the order it names them. Every condition must appear in the SQL, and those columns are what the script returns.

**Count the unit the question counts.** "How many customers" counts distinct customers, and "how many orders" counts orders. A join repeats a thing once for each row it matches, so count the distinct key of the things the question counts rather than the joined rows, as [references/features.md](references/features.md) shows.

Then a new question takes three steps; repairing a failed script follows section 7 instead:

1. **Explore.** Read the field notes first, as section 2 says. Then find the tables and columns the question needs. `nf catalog` lists the tables and `nf catalog <table>` gives one table's columns and keys, a small script with `catalog.notes`, `catalog.search`, `catalog.sample` or `catalog.profile` reads notes or finds a column by meaning, and through MCP `search` and `describe` do both. Run a small query to check a value you are unsure of, such as the spelling of a status. Before you count or group by a text column, look at a sample of its values, because one value may list several items or spell one thing several ways, and decide from the question what one thing is.
2. **Answer with one script.** Aggregate in SQL, run independent statements with `parallel`, and return the answer itself.
3. **Check the answering run's envelope.** Read `ok`, `result` and `warnings`: a call cut at its row limit means the answer may be incomplete, so fix the script rather than report it. Read `evidence` to confirm that each figure comes from the statement you meant.

**The answering run comes last.** Whoever asked takes the result of your last successful run, through `nf run` or the `run` tool, as the answer, so run a new question's checks, explorations and notes before the answering script, and whatever the task, if you run anything after it, run the answering script again last.

### The script's result is the answer

The answering script's result holds exactly what the question asks for:

- **The columns the question asks for, in its order, and nothing else.** Leave out ids, counts and helper or diagnostic columns unless the question asks for them. A supporting figure belongs in your reply or an earlier run, never in the answering script's result.
- **One flat table of rows, or a single value,** never an object that wraps the rows, several result sets side by side or the raw output of `parallel`, unless the question asks for several separate things or the result is a proposal's report.
- **The number of rows the question implies.** "Which one is the highest" means one row, "the top three" three, and "list every" all that qualify.

**Before you answer, compare the result with the question.** Count its columns and check their order, count its rows, and check that every condition on your list is in the SQL. If anything differs, fix the script and run it again; never patch the answer by hand.

## 4. Pick the feature for the question

`nf guide examples` lists the tested example scripts, and [references/features.md](references/features.md) maps kinds of question to features. A count or join over a restricted column works on its tokens, as the example `restricted-tokens` shows.

## 5. Changes: propose, then stop

**Never run `nf run --mode apply` and never pass `--approve`. Run the change in propose mode, then stop and give the person the change's token, its affected row count and its sample.**

A proposal runs the statement in a transaction that is rolled back, so it writes nothing, and only the person applies it, by running the same script and `--args` with `--mode apply --approve <token>` themselves. When the script came from stdin or the `run` tool, give them the file that the envelope names in `script.path`. Through MCP, the `run` tool refuses apply mode, and refuses propose mode unless the server was started with `nf mcp --mode propose`. Propose a change only when the person asked for one. [references/changes.md](references/changes.md) has the details.

## 6. Stay inside the budgets

Every run has limits on statements, rows, seconds and result bytes, which `nf guide` lists. When a run spends one, aggregate in SQL, merge statements, use `local.table` for more rows than the rows budget, and `save()` an answer larger than the result budget. Never raise a budget that `nf.yaml` sets and never pass a larger `--budget`; `meta.budget` can only lower a limit. If the question still needs more, stop and tell the person which limit is too small.

## 7. Recover by owner

Every error has a `code`, a `next` sentence that says what to do, and `see`, its guide topic. [references/recovery.md](references/recovery.md) lists every code with its owner, who decides what you do. A repair is not a new question, so this section wins over section 3.

- **The script owns it** (such as `UNKNOWN_COLUMN`, `SYNTAX`, `BUDGET_EXCEEDED` or `BAD_ARGS`). Fix only what the error names, as `error.next` says, and keep the result what the script was meant to return: a budget error changes how the script computes it, as section 6 says, and the fix adds no columns, rows, counts or checks. The fixed script also proposes a field note that records the fix, citing the fixed call's ref, so the next run does not hit the same error. After the plain guide, read what the error names without running a script: `nf guide <CODE>`, `nf catalog [table]` and `nf notes list --status accepted` for field notes, or through MCP the `guide`, `describe` and `search` tools. A lookup or check that `error.next` names, such as a `catalog` call or `.explain()`, goes through these or is skipped. Then make the fixed script your next run, with no value sample, null or tie check or separate notes script before it; when it succeeds, answer, and put any remaining doubt in your reply, not in another run.
- **An operator owns it** (such as `SIGN_ON_FAILED`, `BAD_CONFIG`, `NO_CONFIG` or `DENIED`). Stop and tell the person what the message says.
- **Approval owns it** (`APPROVAL_REQUIRED`, `CHANGE_DRIFTED`). Stop and tell the person; only they decide.
- **nf owns it** (`INTERNAL`). Tell the person, with the run id and the message.

**Never work around `READ_ONLY`, `RESTRICTED`, `REFUSED` or `DENIED`.** Do not rephrase a statement to get it past the guard, do not filter on a restricted column to learn its values, and do not look for another way to write. Each refusal's `next` names the legitimate path, such as a proposal for a write or a count of tokens for a restricted column; when there is none, tell the person what was refused.

## 8. Report the answer

Give the answer first, in plain words, then the run id from `run.id`, the evidence ref behind each figure, such as `q1`, and any warning that limits the answer.

Say what you could not answer and why, rather than guess. Do not show the values of restricted columns, and do not report a figure that no statement in the evidence produced, even when a field note states it.
