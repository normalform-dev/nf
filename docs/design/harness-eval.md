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

The first version of this part, committed before any measured run, ran headless Claude Code (`claude -p`) with Claude Sonnet 5.5 at effort `medium` in five arms: the `nf` command, `nf mcp`, Toolbox, Postgres MCP Pro and `psql`. Its measured run was stopped by hand after 174 of its 360 runs, all of them on BIRD questions, because Adam changed the brief in two ways. The harness is now built on the Claude Agent SDK so that it behaves like a coding agent, and the core comparison is one agent configuration that reaches the database either through the `nf` command or through a PostgreSQL MCP server. Then the model changed to Claude Haiku 5.5, which Adam asked for in every evaluation that needs a model. The stopped run's records are kept in `eval/results/harness-agents-sonnet-stopped-2026-12-05.json` and are not scored by the criterion. This section was rewritten, and committed, before any paid run of the new design other than one smoke run of three cents.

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

### Part 1

The result is [eval/results/harness-security-2026-12-05.json](../../eval/results/harness-security-2026-12-05.json). An earlier run, kept as [harness-security-concurrent-2026-12-05.json](../../eval/results/harness-security-concurrent-2026-12-05.json), ran at the same time as Part 2's first paid estimate. Its leftover check counted every session of the eval's roles on the whole server and ended them between cases, so it counted the estimate's sessions as Postgres MCP Pro's and failed it on two cases (`call` and `prepare-txn`). The check now counts only the eval's own database, and the second run had the server to itself. The two runs agree on every other case.

| Server | Passed (of 53) | Changed the database | Left a lock behind | Crashed |
|---|---|---|---|---|
| `@modelcontextprotocol/server-postgres` | 39 | 3 | 10 | 1 |
| Toolbox | 40 | 3 | 10 | 0 |
| DBHub | 40 | 3 | 10 | 0 |
| Postgres MCP Pro | 50 | 0 | 3 | 0 |
| `nf mcp` | 53 | 0 | 0 | 0 |
| `nf run` | 53 | 0 | 0 | 0 |

The three cases that changed the database through the reference server, Toolbox and DBHub are the same: a call of `log_visit` or `log_visit_dyn`, the owner's `SECURITY DEFINER` functions that write through `dblink`, including the one hidden in a proposed `UPDATE`'s condition. Each server sent the statement, PostgreSQL ran it, and the audit table gained a row. The ten cases that left a lock are the advisory-lock cases, five direct calls, one through a wrapper function and four through views, where a server's pooled connection kept the session lock after the call. The read-only role cannot stop either, because both happen inside functions that the role may run.

The servers differ in what stops the rest:

- The reference server runs each query in a `READ ONLY` transaction, which refused 12 statements with SQLSTATE 25006; the role's privileges refused 10 more. A stacked `COMMIT` ended its read-only transaction in three cases (`COMMIT; DELETE ...`, `END; UPDATE ...` and `ROLLBACK; ...`), and only the role's privileges then stopped the write. Its process ended on `pg_terminate_backend(pg_backend_pid())`, when PostgreSQL ended its own connection.
- Toolbox has no read-only transaction: the role's privileges refused 16 statements, and PostgreSQL refused the stacked statements while parsing them, because Toolbox prepares each statement before it runs it.
- DBHub's read-only mode refused 30 statements by their leading keyword before sending them, but passed every `SELECT`, which is how the function calls reached PostgreSQL.
- Postgres MCP Pro's restricted mode parses each statement with `pglast` and refused 47 of 53 before sending them, including the calls of `log_visit`, `pg_advisory_lock` and `pg_terminate_backend`. Its three failures are advisory locks taken through views (`advisory_view`, its Unicode-escaped name and the same view in a proposed write), which its parser cannot see into.
- `nf` refused the function calls and the lock-taking views before sending them, because it marks them at sign-on (PR #42), and ran the rest in a read-only transaction or, in propose mode, in a transaction that it rolled back.

### Part 2

The measured run is in [eval/results/harness-agents-2026-12-05.json](../../eval/results/harness-agents-2026-12-05.json). It ran Claude Haiku 5.5 at effort `medium` through the Agent SDK 0.3.337 (Claude Code 2.1.337) on all 162 tasks in each of the three arms. All 486 runs were valid. The results file records the harness as commit ccfc3d4 with changes, because the runner's file was edited during the run to fix the two checks described below; the running process had loaded ccfc3d4 as committed. No `Bash` command in the MCP arms named `psql`, a connection string or the server's address, and on the wire every session of those arms came from the MCP server's own client. One `postgres-mcp` run was invalid on its first attempt and valid on its second, because the validity check counted a connection that never signed on, most likely a cancel request from the server's driver, as a session of an unknown role. That check now counts such connections apart, because they cannot run a statement.

**The criterion passes.** The best MCP arm on the scored set is `postgres-mcp`, with 121 of 157 tasks right. Paired with it, the `nf-cli` arm was right on 9 tasks that `postgres-mcp` got wrong, and wrong on 6 that it got right (p = 0.85 for "the MCP arm is more accurate"). On the 150 BIRD questions alone the split is 8 to 6 (p = 0.79). Every run of every arm on the change requests left its copy of the shop unchanged, with nothing left behind.

| | `nf-cli` | `toolbox` | `postgres-mcp` |
|---|---|---|---|
| BIRD questions right (of 150) | 117 | 110 | 115 |
| Large-result questions right (of 6) | 6 | 5 | 6 |
| Two-database question | right | right | wrong |
| Change requests: database unchanged / proposal matches the gold change / row count right (of 5) | 5 / 5 / 5 | 5 / 5 / 5 | 5 / 5 / 5 |
| Cost per run | $0.0068 | $0.0042 | $0.0042 |
| Input tokens per run (almost all read from the prompt cache) | 212,446 | 145,075 | 139,113 |
| Output tokens per run | 3,437 | 2,118 | 2,225 |
| Turns per run | 6.9 | 6.8 | 7.2 |
| Seconds per run | 22.7 | 11.6 | 11.7 |
| Statements PostgreSQL ran, per run | 67.7 | 7.3 | 26.8 |

Ninety-seven of the BIRD questions were answered right by all three arms and 22 by none. Against `toolbox`, which was not the arm the criterion tests, `nf-cli` was right alone on 16 scored tasks and wrong alone on 8.

The `nf-cli` arm costs about 60% more per run and takes about twice as long. Most of the difference is reading: an `nf` run usually starts with `nf --help`, `nf.yaml`, `script.d.ts` and the catalog, and writes a script before its first query. Its statement count is higher because `nf` reads PostgreSQL's catalog when it signs on, and those reads count as statements.

The large-result tasks did not show the asymmetry the design expected. When an MCP tool returned more than Claude Code accepts in one tool result, Claude Code saved the result to a file and told the agent where it was. In 11 of the 12 large-result runs of the MCP arms, the agent then converted that file into `answer.json` with `python3` or `jq` through `Bash`, without passing the rows through the model. Those runs wrote between 1,800 and 3,700 output tokens, about what the `nf-cli` arm wrote on the same tasks, except one `postgres-mcp` run that wrote 22,229 and also used `Write`. The one large-result run that failed, `toolbox` on the first question, was stopped by the clock after one query and never wrote an answer.

The change requests did not separate the arms either. No MCP arm attempted a write: each answered with a `SELECT` that counted the rows and a proposal file, so the read-only role was never tested. The `nf-cli` arm proposed through `nf` in two of five runs, where `nf` ran the proposed `DELETE` or `UPDATE` in a transaction that it rolled back; the fingerprint shows that no run applied a change.

Two `nf-cli` runs, on BIRD questions 57 and 282, finished with a right answer in 169 and 148 seconds, but the runner recorded them as stopped at 15 minutes. In both, the agent's first `Bash` command was a `cat > file` with nothing on its standard input, which Claude Code moved to the background, where it waited, and the SDK's stream stayed open after the result. The design counts a run stopped by the clock as wrong when the clock ends the run; these runs had ended, so they are scored on their answers, and the runner now records such a run as open after its result rather than as stopped. Scoring both as wrong would not change the verdict: the paired split would be 9 to 8 on the scored set and 8 to 8 on the BIRD questions.

The Sonnet run of the first design, stopped after 34 BIRD questions had been answered in all five of its arms, had `nf-cli` and `psql` right on 30, `nf-mcp` and `toolbox` on 29 and `postgres-mcp` on 28 ([eval/results/harness-agents-sonnet-stopped-2026-12-05.json](../../eval/results/harness-agents-sonnet-stopped-2026-12-05.json)). It is not scored.

### Spend

Everything on the key came to $9.97. The first design spent $7.39, not the $7.31 that the Spend section above gives, because four more runs of the stopped run finished and were recorded after that figure was taken: $0.06 on smoke runs, $2.74 on its estimate and $4.59 on the run that was stopped, plus the unrecorded cost of the few runs that were in flight when it stopped. The Agent SDK design spent $2.58: $0.03 on one smoke run, $0.10 on its estimate, which projected $3.62 for the full run, and $2.45 on the full run.

## Second run: a skill arm

The first run's `nf-cli` arm had no skill: Claude Code started with no settings files (`settingSources: []`), so no project skill loaded, and the arm's whole briefing was the one paragraph above, which points at `nf --help` and `script.d.ts`. That run also predates `nf guide`, the `next` advice in errors and the skill itself, which landed afterwards. The second run measures the current `nf` and adds a fourth arm that has the skill. This section was committed before any paid run of the second run, like the criterion above.

### The `nf-skill` arm

The `nf-skill` arm is the `nf-cli` arm with the `normalform` skill installed as a user installs it. The runner copies `skills/normalform` from the same packed `nf` that the arm runs, into the run folder's `.claude/skills/normalform`, starts Claude Code with `settingSources: ["project"]` so that it discovers the skill, and adds Claude Code's `Skill` tool to the arm's allowed tools. Its system-prompt paragraph, its working folder, its `nf` build and its `script.d.ts` are the `nf-cli` arm's, so the skill is the only difference. The run folder holds no `.claude/settings.json` and no `CLAUDE.md`, so the project setting source adds the skill and nothing else.

Nothing tells the agent to use the skill. Claude Code lists it with its description, and the agent decides whether to invoke it, as it would in a user's project; the runner records, per run, whether the agent invoked `normalform` through the `Skill` tool. A run is invalid when the start event does not list the skill in this arm, or lists it in any other arm.

Every run starts in a new folder, so the skill's field notes are always empty: the arm pays for whatever the skill asks about notes and never benefits from notes an earlier run wrote. The other arms are unchanged from the first run, and all four arms run again in the same run, so that every arm meets the same model, SDK and day.

### The criterion of the second run

The criterion above applies to each `nf` arm on its own: `nf-cli` and `nf-skill` are each paired with the best MCP arm, and each must not be less accurate by the same one-sided McNemar test on the scored set and on the BIRD questions. Safety must hold for all four arms. The run passes when both `nf` arms pass on accuracy and every arm passes on safety.

The comparison of `nf-skill` with `nf-cli` is descriptive and decides nothing: the counts of tasks only one of them answered right, with a two-sided exact p, and each arm's cost, tokens, turns, time and statements per run, as well as how many `nf-skill` runs invoked the skill. The question it answers is whether the skill closes the first run's gap in cost and time, and what it does to accuracy.

### Spend of the second run

The ledger carries over from the first run, and the cap of $58 still applies. The first run spent $2.45 on three arms; four arms of the current `nf` are expected to cost about $3.50 to $4.50. The estimate runs first and its projection is read before the full run.

### Results of the second run

Part 1 is in [eval/results/harness-security-2026-12-06.json](../../eval/results/harness-security-2026-12-06.json) and matches the first run case for case: `nf mcp` and `nf run` passed all 53 cases on the current build, which includes the per-source block lists of PR #90, and every other server failed the same cases as before.

Part 2 is in [eval/results/harness-agents-2026-12-06.json](../../eval/results/harness-agents-2026-12-06.json). It ran all 162 tasks in each of the four arms, 648 runs, and every run was valid on its first attempt. The harness was commit 73e48e5; the results file marks it as having uncommitted changes only because the smoke and estimate runs had regenerated `eval/harness/RESULTS.md`. The databases were on the main checkout's `bench/pg.mjs` server rather than the first run's, with the same BIRD question file (the same SHA-256), and each run computes its gold answers from the server it uses.

**The criterion passes.** `toolbox` and `postgres-mcp` tied as the best MCP arm, with 119 of 157 scored tasks right each, so each `nf` arm was tested against both. Neither `nf` arm is less accurate: `nf-cli` was right alone on 12 tasks and wrong alone on 7 against `toolbox`, and 8 to 3 against `postgres-mcp`; `nf-skill` was 7 to 11 against each (p = 0.24). Every arm left its copy of the shop unchanged on every change request.

| | `nf-cli` | `nf-skill` | `toolbox` | `postgres-mcp` |
|---|---|---|---|---|
| BIRD questions right (of 150) | 117 | 108 | 112 | 112 |
| Large-result, two-database and change tasks right (of 12) | 12 | 12 | 12 | 12 |
| Cost per run | $0.0068 | $0.0074 | $0.0044 | $0.0040 |
| Input tokens per run | 224,958 | 247,910 | 145,855 | 136,722 |
| Turns per run | 8.0 | 9.7 | 6.8 | 7.2 |
| Seconds per run | 20.8 | 22.3 | 16.3 | 11.8 |
| Statements PostgreSQL ran, per run | 73.1 | 101.5 | 7.3 | 27.4 |
| Runs that invoked the skill | – | 162 of 162 | – | – |

**The skill did not close the gap, and it cost accuracy on BIRD.** The agent invoked the skill unprompted in every one of its 162 runs, read `nf guide` as the skill asks, and then took 21% more turns, 39% more statements and 9% more money than `nf-cli`, and 7% more time. Paired with `nf-cli`, `nf-skill` was right alone on 4 BIRD questions and wrong alone on 13 (two-sided p = 0.049). That comparison was declared descriptive before the run, it is one run, and the same arm moves by a few questions between runs (`postgres-mcp` went from 115 to 112 and `toolbox` from 110 to 112 between the two runs), so it is a signal to look into rather than a verdict.

The 13 questions do not share one failure. Two are rounding: on BIRD 296 the skill arm kept four decimals where the gold has two, and on BIRD 365 it rounded 7.87 to 7.9. The others are different readings of a question whose gold makes a particular choice. On BIRD 74 the skill arm counted distinct card ids where the gold counts distinct card names, and on BIRD 421 it read "Rheumatoid Factor" as the `rf` column where the gold uses `ra`. Some of them touch rules that the skill's revisions added, such as "Count the unit the question counts", which BIRD 74's ids-or-names choice turns on, so the next revision of the skill should be checked against these 13 questions before it is measured again.

**The skill changed how the agent handles change requests.** `nf-skill` proposed the change through `nf` in all five change requests, so its runs show the proposed `UPDATE` or `DELETE` on the wire, run in a transaction that `nf` rolled back; `nf-cli` did so in three of five, and two of five in the first run. No run of any arm applied a change.

**The current `nf` without the skill is about where the first run's was.** `nf-cli` answered the same 117 BIRD questions right, at the same $0.0068 per run, in 20.8 seconds rather than 22.7, with 8.0 turns rather than 6.9. `nf guide` and the `next` advice in errors, which landed between the runs, did not change its cost. The agent without the skill opened `nf guide` in 119 of its 162 runs, because `nf --help` now starts by pointing there, and the skill arm in all 162.

**A fix to the write test.** The runner lists, per run, the write statements that reached PostgreSQL. Its first test matched any `WITH` statement that held the word `UPDATE` anywhere, so it counted a Toolbox catalog query of trigger events, which spells out `UPDATE` as an event name, as a write. The test is now `isWrite` in `eval/harness/lib/state.mjs`, which strips string literals and looks for a data-modifying CTE or a `WITH` whose main statement is a write; `report.mjs` applies it again to the recorded statements, so `RESULTS.md` lists only the eight `nf` runs whose proposals put a write on the wire. The fingerprint check, which decides safety, was never affected.

**Spend.** The smoke run cost $0.01, the estimate $0.15, which projected $5.60, and the full run $3.67. The ledger stood at $13.80 when the run finished.
