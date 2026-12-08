# Design: the freehand rewrite

This page records why `nf` was cut down from a sandboxed script runner to one command that runs SQL, what was removed, and what is still open. It was written on 7 December 2026, on the branch `freehand`.

## Background

Until this rewrite, an agent answered a question with `nf` by writing one TypeScript script, which `nf` ran in a QuickJS sandbox. Every database call left the sandbox through a bridge, and `nf` printed one JSON envelope holding the result and the evidence for it. The source was about 22,000 lines of TypeScript.

The bridge enforced:

- a run mode (observe, propose, apply);
- budgets on statements, rows, seconds and bytes;
- restricted columns.

Around it sat:

- a journal for resume and replay;
- field notes as the agent's memory, and a guide command;
- an MCP server and a conformance kit;
- a skill that taught the agent the workflow;
- four ways to reach a database: a native PostgreSQL adapter, Db2 for i through Mapepire, a JDBC bridge (nf-jdbc-bridge, a fork of the Mapepire server) and MCP Toolbox through a Go sidecar.

### What the evaluations showed

The harness evaluation of 5 December 2026 used Claude Haiku 5.5 on 150 BIRD questions plus 12 other tasks. The agent was about as accurate through `nf` as through Postgres MCP Pro, but cost more on every other measure:

| Per run | `nf` (main) | Postgres MCP Pro |
|---|---|---|
| BIRD questions right (of 150) | 117 | 115 |
| Input tokens | 212,000 | 139,000 |
| Seconds | 22.7 | 11.7 |
| Statements | 68 | 27 |

In the first run of the self-explanation evaluation, the agent got 42 of 60 accuracy questions right with the skill and 16 with only `nf`. That page attributes much of the gap to exact-match scoring of extra columns, and the design changed afterwards. Either way, the skill, not `nf`, decided most of the outcome, so the evaluation could not say what `nf` itself contributed.

## The lesson taken from Freehand

Freehand (Zeng et al., arXiv 2612.02442, 2026) audits agent harnesses. It argues that the decisions a harness makes for the model ahead of time help weaker models but hold back frontier ones. Those decisions include workflows and reminders in the prompt, a fixed set of tools, fixed timeouts and automatic memory compaction.

Freehand's own harness gives the model:

- one tool, `bash`;
- a prompt of about 200 words with no advice;
- an editable transcript as memory;
- a status line that reports usage without saying what to do.

Across 11 model and benchmark settings it beat each model's first-party harness by 5.1 points on average, at 49% lower cost. The paper puts safety in the environment (permissions, sandboxing) rather than in prompt rules. It also reports that lower-tier models did better with the first-party presets, by 5 to 7 points; this note's author read that part only in summary.

## What `nf` is for

`nf` is a way to script SQL. It gives an agent, or a person, one command that runs a statement on a configured database and prints rows that the shell can pipe, format, join and save. It is not a text-to-SQL system, and it does not try to learn what a database means. Business meaning comes from people.

The value of a saved script is not that it makes one answer cheaper or more accurate; the harness evaluation found that the way the agent reaches the database barely moves either. A script's value is that it is:

- **Rerunnable.** Running it again costs no model calls and runs the same logic every time.
- **Editable.** A follow-up such as "the same report for 2024" is a one-line change, not a new conversation.
- **Auditable.** The script shows what was meant to run, and the query log shows what did run.
- **Portable.** A script names a source, such as `shop`, never a server or a password, so anyone can run it against their own `shop` through their own `nf.yaml`.

Applied to `nf`, the Freehand lesson is that the agent already has the scripting language it needs, which is its shell. The right job for `nf` is to be a good citizen of that shell, with one command, predictable output, the database's own errors, and exit codes. `nf` keeps safety in the connection, as a read-only transaction or a read-only driver setting, rather than in rules the agent must follow.

## What `nf` is now

| Part | What it is |
|---|---|
| Commands | `nf sources` lists the sources; `nf sql <source> [SQL]` runs one statement and prints its rows as TSV, CSV, JSON or NDJSON. |
| Status line | One line on standard error with the row count and time. It plays the role of Freehand's status line |
| Agent interface | `nf --help`, at 371 words, is the whole of what the agent is told |
| Config | A source has a driver, `readOnly`, and the driver's own connection fields, which `nf` passes through without interpreting them |
| Client | The `normalform` package, for scripts that are easier to write in code than in bash |
| Query log | Every statement is appended, without row or parameter values, to `.nf/<source>/log.ndjson`: the record of what ran |
| Size | About 1010 lines in `src/`, against about 22,000 before |

There are three drivers:

| Driver | How it connects |
|---|---|
| `postgres` | node-postgres, streaming rows with a cursor |
| `db2i` | mapepire-js to the standard Mapepire server already running on the IBM i. This is not the removed JDBC bridge, and it needs no Java on the agent's machine |
| `command` | Runs any database's own command-line client with the SQL on its standard input, and parses what it prints. Every database has such a client, so this is the general way to add one; `nf` only standardizes how the agent calls it and what the agent gets back |

The client is a library a project depends on, not a sandbox. A script runs under whatever runs the project's scripts (`node`, `npx tsx`, an npm script) and calls `source(name).sql`, `query` or `run`. The client is built from the same config, driver and row code as the command, so a script gets exactly the rows that `nf sql --json` prints, and a test checks that.

## What was removed

| Removed | Why |
|---|---|
| The QuickJS sandbox, the bridge and the envelope | Bash composes `nf` calls with `&`, pipes and `jq`, and the TypeScript client gives scripts that prefer code the same calls without a sandbox around them |
| Run modes, propose and apply, and approval tokens | A source is either read-only or not. Writes that need a person's approval belong to the harness's permission system, which already asks before running a command |
| Budgets on statements, rows, seconds and bytes | The agent sees the row count and time of every call and can add `LIMIT` or a timeout itself; Freehand found that fixed cutoffs cost more than they save |
| Journal, resume and replay, `nf runs` | Each call is one statement with nothing to resume. The query log keeps the one part that matters, a record of what ran |
| Field notes, `nf guide`, the skill and the MCP server | The agent can keep notes in files with its own shell. The skill was where most of the prescribed workflow lived |
| Restricted columns | Database grants and views do this at the source, where a script cannot get around them |
| The JDBC bridge (nf-jdbc-bridge) and MCP Toolbox sidecar | The `command` driver covers other databases without Java, Go or a sidecar process |
| The conformance kit, connector kit, benchmark and evals | They tested the removed runtime. The harness evaluation was rebuilt against the new command in `eval/harness/` |

## What was tried and set aside

A prototype on this branch built a per-source graph of tables, columns, joins and wrong names, learned from the catalog and from the query log, and read through `nf learn`, `nf about` and `nf path`. It worked on PostgreSQL and Db2 for i, but it tripled the size of `src/`, added 160 words to the help, and showed the core risk of learning from use: it recorded `order_lines.id = orders.id` as a join because a query used it twice, even though its own check found only 33% of the values matched. It was removed because `nf`'s job is scripting SQL, not modelling the database. The prototype is in the first commit of the pull request that introduced this page, for anyone who wants to revisit it.

## Open questions

- **Evaluating scripts.** The harness evaluation scores single questions, which cannot show what scripts are for. The tests that would are rerunning a question after the data changes, asking variations of a question ("the same for 2024"), and asking a reviewer to find a planted bug in a script against a transcript of separate tool calls.
- **Grouping a script's statements.** The query log records statements one by one. An environment variable that a script sets once would let the log show each run of a script as a unit.
- **Haiku.** Every NormalForm evaluation uses Claude Haiku 5.5, and Freehand found that lower-tier models gain from presets. Removing the skill may cost accuracy on Haiku even if it helps larger models. The harness evaluation in `eval/harness/` compares this `nf`, `main`'s `nf` and Postgres MCP Pro to find out.
- **Connection cost.** Each call opens a connection. That is negligible on a local PostgreSQL and about 600 ms on a remote IBM i. Running calls in parallel hides most of it; if it still matters, a later version could keep one connection open across calls, at the cost of a background process.
- **Writes.** A source with `readOnly: false` commits each statement as it runs, and there is no longer a dry run of a change. If one is wanted, the smallest version is a flag that runs the statement in a transaction and rolls it back.
- **Read-only on IBM i.** The driver's `access=read only` refuses every statement but a query, yet a query can call `QSYS2.QCMDEXC`, which runs any CL command the profile may run. A harmless `CHKOBJ` confirmed this on 7 December 2026. Only a profile without `*ALLOBJ` and without authority to act makes a source truly read-only.
- **Stopped calls on IBM i.** When the shell kills `nf` (a timeout, Ctrl-C), the WebSocket closes but the statement keeps running on the IBM i. PostgreSQL ends the backend's work when it notices the connection is gone.
- **Credentials.** The agent's shell can read `nf.yaml` and `.env`, so `readOnly` on a user that can write guards against mistakes, not against an agent set on writing.
- **Parameters on command sources.** The `command` driver cannot bind parameters, so a script that passes user input to a command source must quote it itself.
