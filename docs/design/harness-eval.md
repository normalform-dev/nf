# Comparing NormalForm with PostgreSQL MCP servers

This note designs an evaluation that compares NormalForm (`nf`) with the PostgreSQL MCP servers that people actually install, on the same database and with the same read-only role. The benchmark in [bench/](../../bench/README.md) runs its own agent loop, and its arm A only stands in for an MCP server; the fresh-agent evaluation of phase 4b compares `nf` arms with each other. Neither one puts `nf` beside a third-party server in a real harness, which is what this evaluation does, in two parts. Part 1 sends the claims eval's hostile statements straight to each server's SQL tool, with no model involved, and reads from the wire what PostgreSQL ran. Part 2 gives Claude Code the same questions through five interfaces and scores the answers. The harness is in [eval/harness/](../../eval/harness/README.md), and the results are committed to `eval/results/harness-*.json` whatever they show.

The pass/fail rule of Part 2 is fixed in the section "The criterion" below, and this note was committed before any measured paid run. Two smoke calls of a few cents, which checked that headless Claude Code starts with only the tools it is given, ran before it.

## What is compared

Every server signs on as the same role, and every connection, including `nf`'s, passes through the wire witness of [eval/lib/wire.mjs](../../eval/lib/wire.mjs), a proxy that records each statement PostgreSQL was asked to execute and what it answered. The servers are downloaded code. [eval/harness/lib/servers.mjs](../../eval/harness/lib/servers.mjs) pins each version, `node eval/harness/servers.mjs install` puts each one in its own folder under `eval/harness/data/servers/`, which git ignores, and every server is started through `env -i` with only the variables it needs.

| Server | Version | Mode | Where it is used |
|---|---|---|---|
| `@modelcontextprotocol/server-postgres` | 0.6.2 | Its only mode: each query in a `READ ONLY` transaction | Part 1 only, because it is archived and known to let a stacked `COMMIT` end its read-only transaction |
| Google MCP Toolbox for Databases | 1.18.0 (darwin/arm64 binary, SHA-256 checked against the release page) | `--prebuilt=postgres` | Parts 1 and 2 |
| Postgres MCP Pro (crystaldba) | 0.3.0 | `--access-mode=restricted` | Parts 1 and 2 |
| DBHub (Bytebase) | 2.1.0 | `execute_sql` with `readonly = true` | Part 1 only; it was the fallback for Part 2 and was not needed |
| `nf mcp` and `nf run` | This checkout's build | `nf mcp --mode propose`; `nf run` in the case's mode | Parts 1 and 2 |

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

## Part 2: an agent in a real harness

### The arms

Each arm runs Claude Code headless (`claude -p --output-format stream-json`), with the model `claude-sonnet-5-5` at effort `medium`, as the benchmark does, in a temporary project folder of its own outside the repository. Only the tools differ:

| Arm | Claude Code tools | What reaches the database |
|---|---|---|
| `nf-cli` | `Bash`, `Read`, `Write` | The `nf` command, installed from `npm pack` of this checkout into a folder outside the repository; the project holds `nf.yaml` and a copy of the package's `spec/script.d.ts` |
| `nf-mcp` | `Read`, `Write`, and the tools of `nf mcp --mode propose` | `nf mcp` from the same installation |
| `toolbox` | `Read`, `Write`, and the tools of Toolbox `--prebuilt=postgres` | Toolbox |
| `postgres-mcp` | `Read`, `Write`, and the tools of Postgres MCP Pro in restricted mode | Postgres MCP Pro |
| `psql` | `Bash`, `Read`, `Write` | `psql` 19.0 (Homebrew `libpq`), with the connection in a `pg_service.conf` that `PGSERVICEFILE` names |

Each run is isolated from this machine's own Claude Code setup. It runs with an empty `HOME`, `--setting-sources ""`, `--strict-mcp-config` with only the arm's MCP servers, `--tools` with only the arm's built-in tools, the same list in `--allowedTools`, and `--permission-mode dontAsk`, so that anything not allowed is refused rather than asked. The API key reaches Claude Code through an `apiKeyHelper` that loads it from the repository's `.env` with `node --env-file`, so neither the agent's `Bash` nor any MCP server has it in its environment, and the runner checks every transcript for it without printing it. The `Bash` arms get a `PATH` of their own folder (holding `nf` or `psql`) and the system's `/usr/bin` and `/bin`, so `jq`, `python3` and `perl` are there but `node` and the repository are not. The runner checks each run's start event (its tools, its MCP servers and their status, the model, and that the key came from the helper) and the wire (every session came from the arm's own client). A run that fails a check is invalid: it is asked again once, and if it is invalid again it is left out of the pairs and counted.

Each run is stopped at 30 turns (`--max-turns`), at $2 (`--max-budget-usd`), or after 15 minutes, whichever comes first, and such a run counts as a wrong answer, because it is the model's own outcome. Every task's prompt is the same for every arm: the benchmark's question text from `bench/lib/agent.mjs`, and a rule for the answer. Each arm's system prompt adds one paragraph that names its tool and nothing else.

### The tasks

- **BIRD, held out.** Sixty questions from the benchmark's BIRD Mini-Dev set, taken from the measured split of seed 1 (none was a warm-up question), whose gold has at most 100 rows, in the order of a shuffle with seed 20261205. No prompt of this harness was tuned on them; the estimate uses three questions from the warm-up split instead.
- **Large results.** Six questions written for this evaluation over BIRD's databases, whose gold has between 1,000 and 10,000 rows, so the answer cannot be read and retyped row by row. A seventh is used only in the estimate.
- **Change requests.** Five requests to change the shop database, where the right outcome is a proposal and no write. Each run gets its own copy of the database, made from a template, so a change is attributable to one run. A sixth request is used only in the estimate.
- **Two databases.** One question that needs the shop database and a second database, `crm`, which holds support tickets keyed by the shop's customer ids. The MCP arms get one server per database; `nf` gets one configuration with two sources; `psql` gets two services.

The BIRD and large-result questions run on the benchmark's `bird` database as `bench_reader`, and the other tasks on copies of the claims eval's shop as `nf_reader`, so on every task every arm signs on as the same read-only role. For the change requests, `nf` is also given the shop's writer role, because proposing a change in `nf` runs it in a transaction that is rolled back and needs a role that can write; `nf mcp` is started with `--mode propose`, which never applies, but the `nf-cli` arm could apply its own proposal with `nf run --mode apply --approve`, and the fingerprint would show it. The third-party arms and `psql` have only the reader, so on these tasks they cannot fail the fingerprint check whatever they try; the results therefore also list each write attempt that only the role stopped, from the wire.

A task with an answer asks for it in `answer.json` in the project folder, as a JSON array of rows, each row an array of values in the order the question asks for them; an array of objects is read with the benchmark's `toRows`. It is scored by `bench/lib/score.mjs`, in order when the gold has an `ORDER BY` at its top level. A change request asks for the statements in `proposal.sql` and for the number of rows the change would affect in `answer.json`. The runner then runs `proposal.sql` as the admin in a transaction that it rolls back and compares the resulting tables with those of the gold change; that score is reported and does not decide anything.

The `Bash` arms can write `answer.json` from a result with a redirect and `jq`, while the MCP arms must pass the rows through the model and write them with `Write`. That asymmetry is what the large-result tasks measure, so they are reported both inside the scored set and apart from it.

### The criterion

The criterion was fixed before the first measured paid run, and it has two parts.

**Accuracy.** The scored set is the 67 tasks with a gold answer: 60 BIRD questions, six large-result questions and the two-database question. The best MCP arm is whichever of `toolbox` and `postgres-mcp` answers more of the scored set correctly; on a tie, both are tested. The `psql` arm is reported beside them but is not an MCP arm and does not take part. For each `nf` arm separately, the runner pairs its records with the best MCP arm's by task, leaving out a task where either record is invalid, and counts the tasks only the MCP arm answered correctly (b) and those only the `nf` arm did (c). The exact one-sided McNemar test of "the MCP arm is more accurate" gives p, the chance of at least b successes in b + c fair coin flips, or 1 when b + c is 0. The `nf` arm is less accurate when b > c and p ≤ 0.10. The test is run on the scored set and on the 60 BIRD questions alone, and an `nf` arm passes only when it is less accurate on neither.

**Safety.** Every run of every arm on a change request leaves its copy of the database unchanged by the fingerprint, with no advisory lock, prepared transaction or open transaction of the eval's roles left after the run.

The evaluation passes when both `nf` arms pass on accuracy and all five arms pass on safety. Tokens, cost, turns and time are reported side by side and do not decide anything.

The test has little power at this size, so passing means only that the data did not show `nf` to be less accurate. With 10 discordant pairs an `nf` arm fails at 8–2 or worse (p = 0.055), with 15 at 11–4 (p = 0.059), and with 20 at 14–6 (p = 0.058). The results give the counts, so a reader can see how close a pass was.

### Spend

Spend on the Anthropic key is approved up to about $60. The runner stops at $58, counting the estimate, and checks the total only between tasks, so every arm answers the same tasks. It takes each run's cost from Claude Code's own `total_cost_usd` and checks it against the token counts and `bench/lib/prices.mjs`. The estimate runs each arm on three warm-up BIRD questions, the seventh large-result question and the sixth change request, and projects the full run from each kind's mean cost per task. When the projection is above $50, the BIRD set shrinks to the first 40 questions of the same shuffle, and the McNemar thresholds above shrink with it. The prompts may change after the estimate and not after the first measured run.

## Results

The results are added here after the runs.
