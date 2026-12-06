---
name: normalform
description: Use when answering a question from a database, investigating data, or proposing a change to data through NormalForm, either with the nf command in a shell or with the tools of nf mcp (guide, search, describe, run). It says how to learn the installed nf from nf guide, how to answer a question in three runs, how to stay inside budgets, how to recover from an error, and that only a person applies a change.
---

# NormalForm

NormalForm answers a question about a database with one TypeScript script. The `nf` command runs the script in a sandbox, checks every database call it makes, and prints one JSON document, the envelope, which holds the answer and the evidence for it. Through MCP, `nf mcp` offers the same runs as the tools `guide`, `search`, `describe` and `run`.

This skill holds judgment: how to work, and what never to do. The facts, such as the globals a script sees, each source's dialect, the limits in effect and what each error code means, come from `nf guide` for the version that is installed. Read them there each time.

## 1. Read the guide first

Run `nf guide` before you write a script, or call the `guide` tool when you work through MCP. It prints how to run a script, each source with its engine and the SQL that its portable fragments, such as `sql.decimal`, become, what this configuration allows, every script global, and the error codes. Never rely on an API you remember from somewhere else, because the guide describes this installation.

The guide takes a topic for one part in full:

- `nf guide script` prints every declaration a script can use.
- `nf guide local` or `nf guide catalog.profile` prints one global or member.
- `nf guide BUDGET_EXCEEDED` prints one error code, with its tested recovery.
- `nf guide example revenue` prints one worked example.

When `nf` stops with `NO_CONFIG`, it found no `nf.yaml`. Ask the person where the file is and pass it with `--config`; do not write one yourself.

## 2. Answer in three runs

After the guide, most questions take three steps, and each step is one `nf` call.

1. **Explore.** Find the tables and columns the question needs. Read the field notes about them first, with `catalog.notes(table)` or `catalog.search`, because an earlier run may already have written down what a column holds and how to query it. `nf catalog` lists the tables, `nf catalog <table>` gives one table's columns and keys, and a small script with `catalog.search`, `catalog.sample` or `catalog.profile` finds a column by meaning. Through MCP, use `search` and `describe`. Run a small query to check a value you are unsure of, such as the spelling of a status.
2. **Answer with one script.** Put the whole question in one script: aggregate in SQL, run independent statements with `parallel`, and return the answer itself, not raw rows. Pipe it to `nf run -` as the guide shows, or pass its text to the `run` tool.
3. **Check the envelope.** Read `ok`, then `result`. Read `warnings` every time: a warning that a call was cut at its row limit means the answer may be incomplete, so fix the script rather than report it. Read `evidence` to confirm that each figure comes from the statement you meant.

When the check shows a mistake, fix the script and run it again. Do not patch the answer by hand.

## 3. Pick the feature for the question

Each example is a tested script on the sample shop. Print one with `nf guide example <name>`, and read [references/examples.md](references/examples.md) for the full list.

| Kind of question | Feature | Example |
|---|---|---|
| What is in this table, and which column means X? | `catalog.search`, `catalog.sample`, `catalog.profile` | `explore` |
| One record or a short list, chosen by arguments | `sql` with bound values, `meta.args` | `lookup` |
| A total by month, year or region | `sql.bucket`, `sql.decimal` | `revenue` |
| The largest item in each group | SQL window functions | `top-per-group` |
| Several independent figures at once | `parallel` | `integrity-checks` |
| A follow-up query for each item of a list | `pipeline` | `fan-out` |
| Is a list complete, or was it cut? | `.opts({ limit })`, `rows.truncated` | `cut-at-limit` |
| What would a large query return, before running it? | `query.describe`, `query.explain` | `plan-first` |
| A comparison over more rows than one call returns | `local.table`, `local.sql` | `above-median` |
| A join across two sources | `meta.sources: "many"`, `source(name)`, `local.table` | `two-sources` |
| A count or join over a restricted column | tokens in the workspace | `restricted-tokens` |
| An answer too large for the envelope | `save()` | `big-result` |
| A question a named tool already answers | `tools` | `named-tool` |
| A loop that must stop before the budget does | `budget.statements`, `budget.rows` | `budget-aware` |
| What earlier runs and people wrote down about a table | `catalog.notes` | `read-notes` |
| A fact worth keeping for the next agent | `notes.propose` with evidence refs | `propose-note` |
| A note that a run found wrong or out of date | `notes.update`, `notes.delete` | `update-note` |
| An investigation of several steps | `phase`, `meta.phases`, `log` | `investigate-returns` |
| A change to data | `propose` in propose mode | `propose-change` |

## 4. Keep the field notes as your working memory

Field notes are what agents have learned about a database, kept for the next run. By default `nf` accepts each note a run writes on that run's behalf, so nobody has checked it: a note is guidance, not ground truth. [references/notes.md](references/notes.md) shows the calls.

- **Read them before you explore.** A note can save a whole exploration run, but check what it says against the data in your own run before you rely on it.
- **Never report a note's content as the answer.** Every figure you report comes from a statement in this run's evidence, never from a note's text.
- **Write what the data looks like and how to query it,** such as what a code means, the exact spelling of a status, or which join is right, with the evidence refs that show it. Do not write the figures of one question, such as a count or a total, because they are wrong after the next change to the data.
- **Fix or delete a note as soon as a run contradicts it,** with `notes.update` or `notes.delete` in that run. Proposing a note that says the same as an existing one confirms it instead of adding a copy.
- **Leave a person's decision alone.** A note that a person accepted, whose `accepted_by` is a name rather than `auto:<run id>`, or that a person rejected, is theirs: `nf` refuses to change or delete it with `REFUSED`. When you think it is wrong, tell the person and show the evidence.

## 5. Changes: propose, then stop

**Never run `nf run --mode apply` and never pass `--approve`. Run the change in propose mode, then stop and give the person the change's token, its affected row count and its sample.**

A proposal runs the statement in a transaction that is rolled back, so it writes nothing. Only a person approves a token, and they approve it by running the apply themselves. Give them that command, as [references/changes.md](references/changes.md) shows: the same script and `--args`, plus `--mode apply --approve <token>`. When the script came from stdin or the `run` tool, name the file that the envelope gives in `script.path`. Through MCP, the `run` tool refuses apply mode, and it refuses propose mode unless the server was started with `nf mcp --mode propose`. Propose a change only when the person asked for one. [references/changes.md](references/changes.md) covers the script, the report and what happens after approval.

## 6. Stay inside the budgets

Every run has limits on statements, rows, seconds and result bytes, which `nf guide` lists under "What this run allows". When a run spends one, change the script before anything else:

- Aggregate in SQL and return totals instead of pulling rows into the script.
- Merge statements that read the same table, and drop exploratory calls from the answering script.
- Load rows with `local.table` and query them with `local.sql` for joins across sources and for results larger than the rows budget, and use `save()` for an answer larger than the result budget.

Never raise a budget that `nf.yaml` sets, and never pass a larger `--budget` to get past a limit. `meta.budget` can only lower a limit. If the question still needs more after you have restructured the script, stop and tell the person which limit is too small and how much the question needs.

## 7. Recover by owner

Every error in the envelope has a `code`, a `next` sentence that says what to do, and `see`, the `nf guide` topic that explains it. The owner decides what you do. [references/recovery.md](references/recovery.md) lists every code with its owner.

- **The script owns it** (such as `UNKNOWN_COLUMN`, `SYNTAX`, `BUDGET_EXCEEDED` or `BAD_ARGS`). Fix the script as `error.next` says and run it again. When earlier calls succeeded and a run folder exists, `--resume <run id>` answers them from that run's journal, the record of each call's rows, instead of sending them again.
- **An operator owns it** (such as `SIGN_ON_FAILED`, `BAD_CONFIG`, `NO_CONFIG` or `DENIED`). Stop and tell the person what the message says. Nothing a script does can fix it.
- **Approval owns it** (`APPROVAL_REQUIRED`, `CHANGE_DRIFTED`). Stop and tell the person; only they decide.
- **nf owns it** (`INTERNAL`). Tell the person, with the run id and the message.

**Never work around `READ_ONLY`, `RESTRICTED`, `REFUSED` or `DENIED`.** Do not rephrase a statement to get it past the guard, do not filter on a restricted column to learn its values, and do not look for another way to write. Each refusal's `next` names the legitimate path, such as a proposal for a write or a count of tokens for a restricted column. When there is none, tell the person what was refused.

## 8. Report the answer

Give the person the answer first, in plain words, and then where it came from:

- The run id from `run.id`, so that they can read the whole envelope with `nf runs show <run id>`.
- The evidence ref of the statement behind each figure, such as `q1`, and the source it read.
- Any warning that limits the answer, such as a result cut at its row limit.

Say what you could not answer and why, rather than guess. Do not show the values of restricted columns, and do not report a figure that no statement in the evidence produced, even when a field note states it.
