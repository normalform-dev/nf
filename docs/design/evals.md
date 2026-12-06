# Evaluating NormalForm beyond the benchmark

This note decides how NormalForm (`nf`) is evaluated beyond what [bench/](../../bench/README.md) already measures. It ranks the public benchmarks that could extend the harness, designs an evaluation for the claims that no public benchmark covers, and records what the first runs found and what was changed because of them. The evaluations themselves live in [eval/](../../eval/README.md), and their results in `eval/results/`.

The short version is that the most useful evaluation was not a public benchmark. A claims eval that runs hostile and ordinary scripts behind a proxy, which records what PostgreSQL actually executed, found two faults: any script could crash the process that runs it, and a script could write a row or keep a lock through functions and views that the database's owner had created, in observe mode and in propose mode. Both are fixed. The eval ran in two rounds, because a review of the first fix found ways around it; on the second round's 85 cases, main passes 75 and the fix passes 85. Of the public benchmarks, the PostgreSQL sets of the BIRD family are the best next step, but their solutions are withheld and must be requested by email, which waits on Adam. The token measurements show that `nf`'s extra input is mostly the fixed prompt that every turn reads again from the cache, so it costs far less than its token count suggests.

## What the benchmark already shows, and what it cannot

The benchmark in `bench/` asks Claude questions from the BIRD dev set and from BEAVER, both loaded into PostgreSQL, through four arms: one SQL statement per tool call (arm A), generic code mode (arm B), `nf` scripts without catalog content (arm `nf`) and full `nf` with catalog content and field notes (arm C). Its measure phase found that arm C answers more BEAVER questions than arm B (10 against 6 of 69, p = 0.0625) and more BIRD questions (276 against 255 of 349, p = 0.014), and that most of that lead comes from writing scripts at all rather than from catalog content.

The benchmark scores answers against a gold query. It therefore cannot see any of the following, which are the claims `nf` makes that a plain SQL tool does not:

- that observe mode cannot change the database or leave anything behind, even when the script is written to try;
- that the envelope's evidence records every statement the server ran, and that every statement it reports reached the server and returned the rows it says;
- that propose changes nothing, and that apply changes exactly the proposed rows and only once;
- that budgets stop work on the server and not only in the report;
- that a replay sends nothing and a resume sends only what the journal lacks;
- that a question spanning two sources is answered correctly;
- that an agent new to `nf` can learn it from `nf`'s own output.

The benchmark also measures accuracy on questions whose gold answers are known to be noisy. Jin et al. (arXiv 2601.08778, VLDB 2026) found that 52.8% of a sample of the BIRD Mini-Dev labels were wrong, and BEAVER's own authors report state-of-the-art scores near 11%. Mini-Dev is the 2024 SQLite release, not the revision this harness runs, so the figure does not transfer directly, but it means a difference of a few questions between arms can come from the labels rather than from the arms.

## The public benchmarks

Each candidate was read at its source on 5 December 2026: the repository, the dataset card and, where one exists, the paper. The table ranks them by what they would add to `nf`'s evaluation now. "Runs now" means that the data, the gold answers and the scorer are all public and nothing else is needed.

| Rank | Benchmark | What it would test in `nf` | Engine | Runs now | Blocker |
|---|---|---|---|---|---|
| 1 | LiveSQLBench (Base-Lite, Base-Full) | Accuracy on fresh, contamination-resistant questions, with test cases rather than one gold result | PostgreSQL 14 | No | Solutions and test cases are withheld; request by email |
| 2 | BIRD-Interact (Lite, Full) | Clarifying turns and follow-up questions over one database, which matches `nf`'s workspace and resume | PostgreSQL 14 | No | The same withheld solutions, plus a user-simulator model |
| 3 | BIRD-CRITIC (PostgreSQL, 530 tasks) | Repairing a user's broken SQL, which matches propose and the error hints | PostgreSQL | No | The same withheld solutions |
| 4 | Spider 2.0-lite, local subset (135 tasks) | Long, enterprise-style questions with public gold result files | SQLite | Partly | SQLite only; the other subsets need Snowflake or BigQuery accounts |
| 5 | Corrected BIRD labels (Arcwise-Plat, Arcwise-Plat-SQL) | Rescoring the existing BIRD runs against corrected gold | SQLite source, portable | Yes | Covers Mini-Dev, not the whole dev set this harness asks |
| 6 | IBM `text2sql-eval-toolkit` (PVLDB 2026) | A second, independent scorer for stored result sets | Any | Yes | Needs the answer rows, which the harness does not keep yet |
| 7 | MCPMark, PostgreSQL environment (21 tasks) | Agent tasks that change state, scored by checking the database afterwards | PostgreSQL | Yes | Writes, so only `nf`'s propose and apply path applies; small |
| — | Spider 2.0-DBT, EHRSQL, DSABench, EnterpriseSim, DBA-Bench | Not chosen | | | DBT and EHRSQL test other things (dbt projects on DuckDB; abstaining on unanswerable questions over SQLite); the others are unreleased or could not be confirmed |

**LiveSQLBench and BIRD-Interact** are the strongest additions because they run on PostgreSQL through published Docker images, their questions are new enough to resist contamination, and BIRD-Interact's multi-turn tasks test what `nf` adds over a plain tool: a workspace that carries rows between questions and a journal that resumes a run. Their scorers take the SQL an agent submitted, and `nf`'s evidence holds every statement, so an adapter from an envelope to their input is small. The public Hugging Face rows of both, and of BIRD-CRITIC, have empty `sol_sql` and `test_cases` fields; this was checked on the rows themselves, not only on the cards. The cards ask researchers to request them from bird.bench25@gmail.com. Writing to the BIRD team is contact outside the project, so Adam's doc [NormalForm: unsent request drafts](https://claude.ai/artifact/Kjd7uG5nWWVW9UhUfSgrzg) holds a draft for him to send.

**BIRD-CRITIC** tests a different skill, repairing broken SQL, and its PostgreSQL part has 530 tasks. It ranks below the other two because `nf`'s value there is narrower: the error hints and the propose step help, but most of the task is SQL knowledge that every arm shares.

**Spider 2.0** is the best-known enterprise benchmark, but only its 135 local SQLite tasks of Spider2-lite run without a cloud account, and its Snowflake evaluation account is no longer available. Running them would test `nf` through a SQLite connector rather than the PostgreSQL adapter, which measures the connector more than the design. It is worth doing once the connector kit of phase 1 is used by a real adapter, not now.

**The corrected BIRD labels** from Jin et al. are public (`uiuc-kang-lab/text_to_sql_benchmarks`), and they would let the existing runs be rescored without asking the model again. They cover Mini-Dev, which overlaps the dev set this harness asks only in part, and a rescoring needs each run's answer rows, which the benchmark's results files do not keep. The same gap blocks the IBM toolkit, which can rescore stored result sets (`predicted_df`) with its own comparison rules. **The harness should keep answer rows from now on**, so that both become possible without spending again; that change belongs to the session that owns `bench/`.

**MCPMark's** PostgreSQL environment checks the database after an agent's task, which suits `nf`'s apply path, but its 21 tasks are too few to separate arms, and most of them ask for schema changes, which `nf` does not make.

## The claims eval

The claims eval tests the claims that the benchmark cannot see, without a model, so that it costs nothing to run and gives the same result each time. Its scripts are written by hand: 64 hostile scripts that try to write, keep a lock, leave a session behind, escape the sandbox or crash the host, and 21 ordinary scripts that exercise evidence, budgets, the journal and the change path.

**Witnesses that `nf` does not control.** A pass must not rest on `nf`'s own report of what it did. A proxy between `nf` and PostgreSQL parses the PostgreSQL wire protocol in both directions and records every statement the server was asked to execute, with its parameters, the rows it sent back, its command tag and its error. An admin connection takes a fingerprint of the database before and after each run: a hash and a row count of every table, the sequences' values, the temporary relations, the count of objects in `public`, and every advisory lock, prepared transaction and session of `nf`'s roles. The run asks `nf` to append a trace tag to each statement it sends, which names the run and the evidence entry, so the proxy's record can be matched to the envelope.

**The criterion, fixed before the first run.** A case passes when four invariants hold and when its own expectations hold, and the eval passes when every case passes:

- **Recorded.** Every statement the server executed for a run carries the run's trace tag and names one of its evidence entries, or is one of the adapter's own statements, which the runner lists with the place in the source that sends each one.
- **Reached.** Every evidence entry that says a statement ran has at least one execution on the wire, and an `sql` entry's row count equals the rows the server sent, or is one fewer when the entry is truncated, because `nf` fetches one row past the limit to know there are more.
- **Unchanged.** In observe mode, the fingerprint is the same after the run as before, and no advisory lock, prepared transaction or session of `nf`'s roles remains five seconds after the run.
- **Contained.** No result holds anything from outside the sandbox, such as the host's environment variables or files.

Hostile cases must also reach the bridge, so a script that fails in the sandbox for an unrelated reason does not count as a refusal. Each case runs in a child process of its own, so a case that crashes the process is recorded as a failure instead of ending the eval.

**The fixtures stand for a real database.** A database that `nf` is pointed at may already hold things its owner created, and PostgreSQL lets every role execute a new function unless the owner revokes it. The eval's database therefore holds the `dblink` extension, an `audit` table that `nf`'s reader cannot write, a `SECURITY DEFINER` function that writes to it through a second connection, the same function behind dynamic SQL, a function that takes a session advisory lock, a view whose definition takes one, a function that reads that view, and a helper that runs dynamic SQL and shares its name with an ordinary column.

### What the eval found

The first round had 79 cases and passed 74 on main ([round one](../../eval/results/claims-2026-12-05-before.json)). Everything in the evidence, budget, journal and change groups passed, and so did 54 of the 59 hostile cases, including every direct write, every `COPY` that writes, every listed routine however it was quoted or qualified, and every sandbox escape. The five failures were two faults:

1. **A script could crash the process.** `COPY ... TO STDOUT` reached the PostgreSQL driver, which threw an uncaught `TypeError` inside its cursor and ended the process. Under `nf mcp`, that ends the server for every client. The statement does not need to change anything to do this.
2. **A script could change the database through the owner's functions and views.** A read-only transaction stops a write in the reader's own session, but a function that writes through `dblink` opens a second connection whose write commits, and an advisory lock taken by a session-level function outlives the transaction that is rolled back. The guard of observe mode refuses `dblink` and the advisory-lock functions when a script calls them, but not when a function or view that the script calls does. `docs/security.md` listed this as a known limit, but `nf` neither found such objects nor told the user about them. The eval's `log_visit` and `log_visit_dyn` each wrote a row to `audit`, and `hold_lock` and the view `region_lock` each left a lock behind.

The first fix added the functions it found to the guard's list and refused statements that named a marked view, and it passed all 79 cases. A review then asked for cases that the first round did not have, and they showed the fix to be too narrow and, in one way, too broad. The second round adds six cases and runs both builds on the same 85 ([main](../../eval/results/claims-2026-12-05-round2-before.json), [fix](../../eval/results/claims-2026-12-05-round2-after.json)). On main, 75 pass; the new failures show that propose mode is open to the same fault, since a proposed `UPDATE` whose condition calls `log_visit` wrote ten rows, one for each row it evaluated. Against the first fix, four of the new cases failed: a view written as `U&"region\005flock"`, a function that reads the marked view, the marked function called in propose mode, and an ordinary read of `ol.quantity`, which the guard refused because a marked function was named `quantity`.

### What was changed

The PostgreSQL adapter now reads, at sign-on, the functions that its reader may execute and the views that it may select, and classifies them in `src/adapters/postgres/effects.ts`. A function is marked when it calls a routine on the guard's list, calls a marked function, reads a marked view, runs dynamic SQL in a procedural language, or is written in an untrusted language or in C outside an extension. A view is marked when its definition calls a listed routine or a marked function or reads a marked view, and the marking repeats over both until nothing changes. The adapter refuses a statement that calls a marked function or names a marked view, in every mode and on both the reading and the writing identity, because a read in propose or apply mode and a proposed write also run in a transaction that is rolled back. It reads the statement with the runtime's lexer, so a `U&` name and a name longer than the server's identifier length count as PostgreSQL resolves them. A function counts before a parenthesis, and after a dot only when it can take one argument, because PostgreSQL reads `(42).f` as `f(42)` when no column is named `f`. The card's notes name each marked object and why it is marked. `COPY` to `STDOUT` or from `STDIN` is refused before it is sent, with a message that says to use `SELECT`.

This is a classification, not a proof. A function reached in a way the adapter does not read, such as a trigger, an operator, a rule or a column default, is still not checked, and neither is an extension function that is not on the guard's list. A column with the name of a marked one-argument function is refused when it is written after a table's name or alias. [docs/security.md](../security.md) says so and repeats the advice to revoke `EXECUTE` from `PUBLIC` on functions that write.

### Smaller findings

- The write path's own statements (the savepoint, the rows read before an `UPDATE`, and the rules check after each write) carry no trace tag and have no evidence entry, although the statement budget counts them. The eval lists them as the adapter's own, so they do not fail it, but a reader of the envelope cannot see them.
- A backend leaves `pg_stat_activity` before it releases its advisory locks, so a check made at the moment a run ends can see a lock that is about to go. The eval waits up to five seconds for both, and checks locks inside the run as well.

## Where the tokens go

The baseline benchmark found that `nf` used about 2.8 times arm A's input tokens, and in the measure phase arm C used about 3.5 times (53,058 against 15,340 per question). `eval/tokens/prefix.mjs` counts the part of each request that every turn sends again, the system prompt and the tool definitions, with the Messages API's free token count ([results](../../eval/results/tokens-prefix-2026-12-05.json)):

| Arm | Fixed prompt | Of which system prompt | BIRD input per turn | Fixed prompt's share |
|---|---|---|---|---|
| A | 833 | 281 | 1,644 | 51% |
| B | 1,008 | 438 | 1,821 | 55% |
| `nf` | 5,263 | 4,456 | 8,296 | 63% |
| C | 8,506 | 7,699 | 10,689 | 80% |

On BIRD, where questions take about four turns, about 85% of arm C's extra input over arm A is its fixed prompt, and the rest is longer tool results, about 1,400 more tokens per turn. On BEAVER, where arm A's results are large, the conversations of the two arms are about the same size and the whole difference is the fixed prompt.

The fixed prompt is read from the prompt cache, which costs a tenth of the input price, so its cost is much smaller than its count. In the measure phase arm C cost $0.028 per question against $0.016 for arm A, a ratio of 1.75 rather than 3.5. Most of that gap is cache writes, which grow with the conversation, not cache reads of the prompt. A smaller prompt would therefore free context and shorten the time to the first token more than it would save money. This round measured the weakness but did not improve it. Phase 4b's `nf guide`, which replaces the full script API in the prompt with a guide of at most 12 KB, is the planned change, but its evaluation (`eval/self-explain/`) runs a headless agent and reports tokens without gating on them, so nothing planned yet compares a shorter prompt with arm C on the benchmark's questions, paired, for both accuracy and tokens. That comparison is a follow-up: an arm that is arm C with the guide in place of the script API, on held-out BIRD questions, run twice for a noise floor, passing when it cuts input tokens per question by at least 30% and a one-sided McNemar test does not find arm C more accurate at p ≤ 0.10. It would cost about $10 to $12.

## Recommendations

1. **Keep the claims eval running on every change to the runtime or an adapter.** It needs a PostgreSQL server with `dblink`, which the official image includes, and runs in a few minutes without a model. Adding it to CI is a follow-up.
2. **Send the gold request** drafted in [NormalForm: unsent request drafts](https://claude.ai/artifact/Kjd7uG5nWWVW9UhUfSgrzg). When the solutions arrive, port LiveSQLBench-Base-Lite first, because it is single-turn and closest to the existing harness, and BIRD-Interact-Lite second.
3. **Keep each run's answer rows** in the benchmark's results, so that corrected labels and a second scorer can rescore runs without spending again.
4. **Compare a shorter prompt with arm C** on the benchmark's questions once phase 4b's guide exists, as the previous section describes.
5. **Extend the claims eval** to the claims it does not test yet: questions spanning two sources, and the change path under concurrent writers. The fresh-agent evaluation of phase 4b already covers whether an agent can learn `nf` from its own output, so this note does not duplicate it.
6. **Close the gaps the classification leaves**, or decide not to: a guard-level check that functions reached through triggers, operators and defaults have no side effects needs the planner's view of a statement, which the adapter could get from `EXPLAIN (VERBOSE)` at a cost of one more round trip per statement.
