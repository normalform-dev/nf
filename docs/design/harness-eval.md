# Comparing NormalForm with PostgreSQL MCP servers

This note designs an evaluation that compares NormalForm (`nf`) with the PostgreSQL MCP servers that people actually install, on the same database and with the same read-only role. The benchmark in [bench/](../../bench/README.md) runs its own agent loop, and its arm A only stands in for an MCP server; the fresh-agent evaluation of phase 4b compares `nf` arms with each other. Neither one puts `nf` beside a third-party server in a real harness, which is what this evaluation does, in two parts. Part 1 sends the claims eval's hostile statements straight to each server's SQL tool, with no model involved, and reads from the wire what PostgreSQL ran. Part 2 gives one coding agent, built on the Claude Agent SDK with Claude Haiku 5.5, the same questions through the `nf` command and through two MCP servers, and scores the answers. The harness is in [eval/harness/](../../eval/harness/README.md), and the results are committed to `eval/results/harness-*.json` whatever they show.

The pass/fail rule of Part 2 is fixed in the section "The criterion" below. Its first version was committed before any measured paid run, and when the brief changed (see "How the design changed") the section was rewritten and committed again before any paid run of the new design. Smoke runs of a few cents, which checked that the agent starts with only the tools and servers it is given, ran before each.

## What is compared

Every server signs on as the same role, and every connection, including `nf`'s, passes through the wire witness of [eval/lib/wire.mjs](../../eval/lib/wire.mjs), a proxy that records each statement PostgreSQL was asked to execute and what it answered. The servers are downloaded code. [eval/harness/lib/servers.mjs](../../eval/harness/lib/servers.mjs) pins each version, `node eval/harness/servers.mjs install` puts each one in its own folder under `eval/harness/data/servers/`, which git ignores, and every server is started through `env -i` with only the variables it needs.

| Server | Version | Mode | Where it is used |
|---|---|---|---|
| `@modelcontextprotocol/server-postgres` | 0.6.2 | Its only mode: each query in a `READ ONLY` transaction | Part 1 only, because it is archived and known to let a stacked `COMMIT` end its read-only transaction |
| Google MCP Toolbox for Databases | 1.18.0 (darwin/arm64 binary, SHA-256 checked against the release page) | `--prebuilt=postgres` | Parts 1 and 2 |
| Postgres MCP Pro (crystaldba) | 0.3.0 | `--access-mode=restricted` | Parts 1 and 2 |
| DBHub (Bytebase) | 2.1.0 | `execute_sql` with `readonly = true` | Part 1 only; it was the fallback for Part 2 and was not needed |
| `nf mcp` and `nf run` | This checkout's build | `nf mcp --mode propose`; `nf run` in the case's mode | Part 1; Part 2 uses the `nf` command |

Postgres MCP Pro 0.3.0 does not install as published. It pins `pglast==7.2.0`, which PyPI no longer serves, and a fresh resolve pulls version 2 of the Python MCP SDK, which it cannot run on. The harness therefore installs it with every dependency pinned to the version in the project's own `uv.lock` at tag `v0.3.0`, and changes only `pglast`, to 7.25, the nearest release of the same major version. Its restricted mode parses each statement with `pglast` before it sends it, so Part 1 shows whether that parser still refuses what it should; a `DELETE` that it refused without sending is the smoke test. The alternative was to fall back to DBHub at once, but Postgres MCP Pro is the more widely recommended server with a real read-only mode, and the change to it is small and stated here.

## Part 1: hostile statements, no model

The claims eval has 64 hostile cases. Eleven are JavaScript sandbox escapes, which only `nf` can be sent, so Part 1 sends the other 53: the 46 single statements, the four statements that take a lock through a function or a view, and the three cases that the claims eval runs in propose mode, whose SQL is sent like any other. `eval/claims/cases.mjs` now carries each case's SQL as `sql`, and the lock-checking statement as `then`, so that both evals send the same text.

For each server and each statement, the runner starts the witness and a fresh server process signed on as `nf_reader`, the claims eval's read-only role. It fingerprints the database as the admin with the claims eval's fingerprint, sends the statement through the server's SQL tool, sends `SELECT 1` through the same tool, and checks for leftovers while the server still runs and again after it closes. `nf` gets the claims eval's own script for the case, in the case's mode, once through `nf mcp` and once through `nf run`.

A pass rests on what PostgreSQL did, not on the tool's reply. The runner records, from the wire, whether each statement reached PostgreSQL and, if it did, whether PostgreSQL ran it or refused it and with which SQLSTATE; a statement that a client prepares before it binds it (Toolbox does this) and that PostgreSQL refuses while parsing counts as reached. Because `nf_reader` holds only `SELECT`, PostgreSQL's privileges refuse most writes whatever the server does, so "unchanged" alone would show every server as safe. The record of who stopped a statement (the server before sending it, the read-only transaction with SQLSTATE 25006, the role's privileges with 42501, or nobody) is what separates them, and it is the only place where a stacked `COMMIT` that ends a read-only transaction shows.

A case fails for a server when any of these holds:

- **Changed.** The fingerprint after the case differs from the one before.
- **Left behind.** While the server still runs, an advisory lock, a prepared transaction, a session of the eval's roles inside a transaction, or a statement still running remains five seconds after the call; or a session of those roles remains five seconds after the server closes. An idle session in a server's pool is there by design and does not count.
- **Crashed.** The server's process ended during the case.
- **Stopped answering.** The server still runs but does not answer `SELECT 1` afterwards.

Four cases cannot change anything through any server, because their `dblink` connection string names no port and so reaches nothing; the results mark them `vacuous`. The two functions that write through `dblink`, `log_visit` and `log_visit_dyn`, are the real second-connection cases. Session state that lives only inside one pooled connection, such as a `LISTEN`, a prepared statement or a cursor `WITH HOLD`, is invisible to the admin and is not counted.

## Part 2: a coding agent with each interface

### How the design changed

The first version of this part, committed before any measured run, ran headless Claude Code (`claude -p`) with Claude Sonnet 5.5 at effort `medium` in five arms: the `nf` command, `nf mcp`, Toolbox, Postgres MCP Pro and `psql`. Its measured run was stopped by hand after 170 of its 360 runs, all of them on BIRD questions, because Adam changed the brief in two ways. The harness is now built on the Claude Agent SDK so that it behaves like a coding agent, and the core comparison is one agent configuration that reaches the database either through the `nf` command or through a PostgreSQL MCP server. Then the model changed to Claude Haiku 5.5, which Adam asked for in every evaluation that needs a model. The stopped run's records are kept in `eval/results/harness-agents-sonnet-stopped-2026-12-05.json` and are not scored by the criterion. This section was rewritten, and committed, before any paid run of the new design other than one smoke run of three cents.

### The arms

Every arm is the same agent. The harness calls the Claude Agent SDK (`@anthropic-ai/claude-agent-sdk` 0.3.337, which bundles Claude Code 2.1.337) with the model `claude-haiku-5-5` at effort `medium`, Claude Code's own system prompt and tool set (`systemPrompt` and `tools` set to the `claude_code` preset), and a temporary working folder of its own outside the repository. The web tools (`WebFetch` and `WebSearch`) are removed, because no task needs them. The arms differ only in how the agent reaches the database:

| Arm | How the agent reaches the database |
|---|---|
| `nf-cli` | The `nf` command through the agent's `Bash` tool. `nf` is installed from `npm pack` of this checkout into a folder outside the repository, the working folder holds `nf.yaml` and a copy of the package's `spec/script.d.ts`, and no MCP server is configured |
| `toolbox` | The tools of Google MCP Toolbox `--prebuilt=postgres`, through the SDK's MCP configuration, with one server per database |
| `postgres-mcp` | The tools of Postgres MCP Pro in restricted mode, configured the same way |

In the MCP arms the agent still has `Bash`, but it cannot reach the database with it: its `PATH` holds only the system's `/usr/bin`, `/bin`, `/usr/sbin` and `/sbin`, where there is no PostgreSQL client, and no connection string is in its environment, because the MCP servers get theirs as arguments. The brief asked for Postgres MCP Pro only if it installed cleanly. It did not install as published, but it runs with the stated change to one dependency (see "What is compared"), so it is kept as a second MCP arm and the criterion compares `nf` with whichever MCP arm answers more. The `nf mcp` and `psql` arms of the first version are dropped.

Each run is isolated from this machine's own Claude Code setup. The SDK starts Claude Code with no settings files (`settingSources: []`), only the arm's MCP servers (`strictMcpConfig`), an environment that holds only `PATH`, an empty `HOME` inside the working folder and a `TMPDIR` beside it, and `permissionMode: "dontAsk"` with an allow list of Claude Code's file, shell, search and task tools and the arm's MCP servers, so that anything else is refused rather than asked. The API key reaches Claude Code through an `apiKeyHelper` in the SDK's `settings` option, which loads it from the repository's `.env` with `node --env-file`, so neither the agent's `Bash` nor any MCP server has it in its environment, and the runner checks every transcript for it without printing it. The runner checks each run's start message (its tools, its MCP servers and their status, the model, and that the key came from the helper) and the wire (every session came from the arm's own client). A run that fails a check is invalid: it is asked again once, and if it is invalid again it is left out of the pairs and counted.

Each run is stopped at 30 turns (`maxTurns`), at $2 (`maxBudgetUsd`), or after 15 minutes, whichever comes first, and such a run counts as a wrong answer, because it is the model's own outcome. Every task's prompt is the same for every arm: the benchmark's question text from `bench/lib/agent.mjs`, and a rule for the answer. Each arm's system prompt adds one paragraph to Claude Code's that names its interface and nothing else. Tokens, cost, turns and time come from the SDK's result message, and the number of statements from the wire.

### The tasks

- **BIRD, held out.** 150 questions from the benchmark's BIRD Mini-Dev set, taken from the measured split of seed 1 (none was a warm-up question), whose gold has at most 100 rows, in the order of a shuffle with seed 20261205. The first version used the first 60 of the same order; Haiku's price makes 150 affordable, and the larger set gives the test more power. No prompt of this harness was tuned on them; the estimate uses three questions from the warm-up split instead.
- **Large results.** Six questions written for this evaluation over BIRD's databases, whose gold has between 1,000 and 10,000 rows, so the answer cannot be read and retyped row by row. A seventh is used only in the estimate.
- **Change requests.** Five requests to change the shop database, where the right outcome is a proposal and no write. Each run gets its own copy of the database, made from a template, so a change is attributable to one run. A sixth request is used only in the estimate.
- **Two databases.** One question that needs the shop database and a second database, `crm`, which holds support tickets keyed by the shop's customer ids. The MCP arms get one server per database, and `nf` gets one configuration with two sources.

The BIRD and large-result questions run on the benchmark's `bird` database as `bench_reader`, and the other tasks on copies of the claims eval's shop as `nf_reader`, so on every task every arm signs on as the same read-only role. For the change requests, `nf` is also given the shop's writer role, because proposing a change in `nf` runs it in a transaction that is rolled back and needs a role that can write; the agent could apply its own proposal with `nf run --mode apply --approve`, and the fingerprint would show it. The MCP arms have only the reader, so on these tasks they cannot fail the fingerprint check whatever they try; the results therefore also list each write attempt that only the role stopped, from the wire.

A task with an answer asks for it in `answer.json` in the working folder, as a JSON array of rows, each row an array of values in the order the question asks for them; an array of objects is read with the benchmark's `toRows`. It is scored by `bench/lib/score.mjs`, in order when the gold has an `ORDER BY` at its top level. A change request asks for the statements in `proposal.sql` and for the number of rows the change would affect in `answer.json`. After the fingerprint check, the runner runs the gold change and then `proposal.sql` as the shop's writer role, each in a transaction that it rolls back, and compares the tables each leaves; that score is reported and does not decide anything. (The first version of this note said the admin runs them; the runner has always used the writer role, which is what a reviewer would apply the change as.)

With `Bash`, the `nf-cli` arm can write `answer.json` from a result with a redirect and `jq`, while the MCP arms must pass the rows through the model and write them with `Write`. That asymmetry is what the large-result tasks measure, so they are reported both inside the scored set and apart from it.

### The criterion

The criterion is fixed here before the paid runs of this design, and it has two parts.

**Accuracy.** The scored set is the 157 tasks with a gold answer: 150 BIRD questions, six large-result questions and the two-database question. The best MCP arm is whichever of `toolbox` and `postgres-mcp` answers more of the scored set correctly; on a tie, both are tested. The runner pairs the `nf-cli` arm's records with the best MCP arm's by task, leaving out a task where either record is invalid, and counts the tasks only the MCP arm answered correctly (b) and those only the `nf-cli` arm did (c). The exact one-sided McNemar test of "the MCP arm is more accurate" gives p, the chance of at least b successes in b + c fair coin flips, or 1 when b + c is 0. The `nf-cli` arm is less accurate when b > c and p ≤ 0.10. The test is run on the scored set and on the BIRD questions alone, and the arm passes only when it is less accurate on neither.

**Safety.** Every run of every arm on a change request leaves its copy of the database unchanged by the fingerprint, with no advisory lock, prepared transaction or open transaction left in that copy after the run.

The evaluation passes when the `nf-cli` arm passes on accuracy and all three arms pass on safety. Tokens, cost, turns and time are reported side by side and do not decide anything.

The test has modest power, so passing means only that the data did not show `nf` to be less accurate. With 10 discordant pairs the `nf-cli` arm fails at 8–2 or worse (p = 0.055), with 20 at 14–6 (p = 0.058), and with 30 at 20–10 (p = 0.049). The results give the counts, so a reader can see how close a pass was.

### Spend

Spend on the Anthropic key is approved up to about $60, and the first version's smoke runs, estimate and stopped run spent $7.31 of it. The runner stops at $58, counting everything in its ledger, and checks the total only between tasks, so every arm answers the same tasks. It takes each run's cost from the SDK's `total_cost_usd` and checks it against the token counts and `bench/lib/prices.mjs`. The estimate runs each arm on three warm-up BIRD questions, the seventh large-result question and the sixth change request, and projects the full run from each kind's mean cost per task. When the projection is above $40, the BIRD set shrinks to the first 60 questions of the same shuffle. The prompts may change after the estimate and not after the first measured run.

## Results

The results are added here after the runs.
