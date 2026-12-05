# v1 build log

This log records what changed while v1 was built, the decisions taken along the way and why, and anything that failed or is still unverified. Adam asked on 5 December 2026 for v1 to be built without questions that wait on him, so each decision that would have been a question is recorded here with the alternatives. The newest entries are at the bottom.

## Where v1 ends

The roadmap does not say where v1 ends, so this log defines it. **v1 is phases 0 to 4 and phase 4b of [ROADMAP.md](ROADMAP.md), each with its gate passing, plus the parts of phase 5 that need no one outside the project.** That means:

- Phases 0 to 4 and phase 4b are built and merged into `main`, and their gate tests pass in CI, except the Db2 for i parts, which run where an IBM i can be reached.
- Phase 4b's usage docs suite, agent skill and self-explaining `nf` are part of v1, as Adam asked, and its fresh-agent evaluation runs on his Anthropic key with its results file committed whatever it shows.
- The baseline benchmark of phase 1 and the full benchmark of phase 3 are run on Adam's Anthropic key, and their results files are committed whatever they show.
- From phase 5, v1 includes the spec draft, the benchmark packaged so that someone else can rerun it, and the name check.
- The claims eval in `eval/claims/`, which tests read-only access, evidence, budgets, the journal and the change path without a model, is part of v1 with its results committed. Porting public benchmarks such as LiveSQLBench and BIRD-Interact is not, because their solutions must first be requested from their authors, which is contact outside the project.
- v1 leaves out the parts of phase 5 that need other people: the two outside reviews, a rerun by someone outside the project, and the proposal to the MCP Toolbox maintainers. Sending a draft to a stranger or opening an issue upstream speaks for Adam in public, so those drafts wait in the repository for him to send.

These rules hold throughout: the repositories stay private, nothing is published to npm, `.env` is never committed, and IBM i work stays inside one scratch library.

## How the work runs

- Each phase is built on its own branch and merged into `main` through a pull request when CI is green. CI runs the type check, the unit tests and the PostgreSQL integration tests.
- Independent parts of a phase are built in parallel by agents in separate worktrees, each with its own test database, and then reviewed once and fixed once. Findings that remain become GitHub issues.
- Two other sessions own some files. "Normal Form adapter drivers and JSON-RPC protocol" owns `docs/ROADMAP.md` and `docs/design/adapter-protocol.md`, and "Fork Mapepire server and prototype general JDBC" owns `normalform-dev/mapepire-jdbc` and is building the Mapepire client under `src/adapters/mapepire/`. When one of them is idle and a change is needed, the build session makes the change itself and records it here.

## Entries

### Phase 0: core and PostgreSQL

**What changed.** The shared runtime (QuickJS sandbox, bridge, three run modes, six budgets, journal with resume and replay), the PostgreSQL adapter at level 3, and the `nf` command with `run`, `check`, `catalog` and `types`. A CI workflow runs every check on each push and pull request.

**Decisions.**

- *PostgreSQL first, not Db2 for i.* Anyone can run PostgreSQL in a container, so every check runs on any machine and in CI. Db2 for i arrives second, where it tests whether the runtime leaked PostgreSQL habits. The roadmap's "Why PostgreSQL comes first" has the full reasoning.
- *The `pg` driver.* It is pure JavaScript, supports the extended protocol (one statement per call), server-side cancel and cursors. The alternative, `postgres` (porsager), has a smaller API for cursors and row modes.
- *Two more error codes, `DENIED` and `TIMEOUT`, and `SIGN_ON_FAILED`.* An agent handles a missing privilege and a cancelled statement differently from a general failure.
- *Change tokens bound to the rows before and after.* The design checks only the row count, which lets an approved token apply the same `UPDATE` again in a later run. `INSERT` tokens stay unbound, because a sequence gives new ids on every try.
- *Write protection tested with a writable reader.* The battery in `test/pg/readonly.test.ts` runs every write attempt both as the read-only role and as a role that can write, with `allowWritableReader`, so that a pass shows the read-only transaction holds on its own.

**Review.** Two adversarial review rounds found 47 and then 20 confirmed issues, and all of them are fixed. In both rounds the agents asked to attempt writes against the database were stopped by a safety check before they ran anything, so write protection is covered only by the test battery, not by an independent red team.

**Results.** Type check clean; 205 unit tests and 86 PostgreSQL integration tests pass.

### The development loop (PR #1) and contract 1.0 (PR #2)

**What changed.** `NF_PGDATABASE` picks the database for the example config, the seed and the PostgreSQL tests, and `scripts/test-db.mjs` creates a seeded copy with the same grants as `shop`, so that agents working in parallel never reseed each other's rows. `CLAUDE.md` gives agents the layout, the checks and the rules. `spec/adapter.d.ts` is now contract 1.0, and `docs/design/phase1.md` fixes the decisions that the parallel parts of phase 1 share.

**Decisions.**

- *The contract was written before the work was split.* The contract text is short, and every part of phase 1 depends on it, so it went in first as its own pull request. The cards got the new fields with empty guard lists, and the runtime does not enforce them until the phase 1 runtime pull request.
- *The ledger of applied tokens: yes, one per host.* The roadmap left open whether hosts keep a ledger of applied tokens. A ledger in the runs directory is a small amount of code and closes the one replay gap that binding tokens to rows cannot close, a repeated `INSERT`. A token whose `applying` line has no line after it stays refused, because the change may have committed. Refusing to apply twice is safer than applying twice. The alternatives were no ledger, which would leave the replay gap open, or a ledger in the database, which needs a table the writer may write to on every engine.
- *Guard refusals use the existing `READ_ONLY` code.* An agent handles a refused routine the same way as any other refused write, so it gets no code of its own.
- *The example connector is SQLite through `node:sqlite`.* It needs no server and no native addon, so the connector gate runs anywhere, including CI.
- *The roadmap session was archived.* The session "Normal Form adapter drivers and JSON-RPC protocol", which owned `ROADMAP.md`, was archived after phase 0 was pushed. From here, this build session edits the roadmap itself and records each edit in this log.

**Failed and redone.** The first launch of phase 1's wave 1 started before PR #2 merged, so its agents would have branched from a `main` without the contract. It was stopped within a minute, its worktrees and branches were removed, and it was launched again after the merge.

### The Mapepire client (PR #4) and its place in CI (PR #9)

**What changed.** `src/adapters/mapepire/client.ts` starts the Mapepire server from `normalform-dev/mapepire-jdbc` as a child process in its `--single` mode and speaks its protocol over standard input and output. The session "Fork Mapepire server and prototype general JDBC" wrote it, a review agent found 11 defects, and that session fixed them, two of them in the server (mapepire-jdbc PRs #2 and #3). `scripts/build-mapepire.sh` builds the server jar and fetches pgjdbc and jt400 with strict checksums into `.nf/mapepire/`.

**Decisions.**

- *A client of our own, not a fork of `mapepire-js`.* `nf` needs only the child-process transport, so a small client is less to maintain than a fork that tracks upstream's WebSocket and TLS code. A Mapepire server already running on the IBM i can be reached later through upstream `mapepire-js`.
- *Rows as arrays in column order.* Two result columns can share a name, and drivers spell catalog column names in different cases, so position is the only reliable key.
- *Exact numbers on by default*, because the adapter contract requires decimals and large integers as strings.
- *One child process per JDBC connection.* A source with a writer starts a second client for the write path.
- *The adapter keeps its own deadline.* The server's timeout is in whole seconds, and under memory pressure the server can stop answering without an error, so the adapter closes the client when its deadline passes.
- *Db2 for i sets ISO date and time formats*, because jt400 otherwise returns a date in the job's format, such as `01/31/25`.
- *No CI secret was created.* CI's own token cannot read the private `mapepire-jdbc` repository. CI runs the protocol tests, which need neither Java nor a database, with the unit tests. The tests through pgjdbc run in CI only when the repository has a secret `MAPEPIRE_REPO_TOKEN` that can read `mapepire-jdbc`. **Until Adam adds that secret, those tests run only locally.** The alternative of making `mapepire-jdbc` public was ruled out, because the repositories stay private.

**Tested.** 16 protocol tests run in CI. 18 PostgreSQL tests through pgjdbc and 11 IBM i tests through jt400 passed locally, run by the fork session.

**Fixed along the way.** Agent worktrees live under `.claude/` inside the checkout, and vitest's path filter picked up their copies of the tests. `vitest.config.ts` now excludes `.claude/`.

### Phase 1: the guard of observe mode

**Decisions.**

- *`DO` is on the PostgreSQL card's `sessionStatements`, against the first draft of phase1.md, which kept the list empty.* A probe showed that `DO $$ BEGIN PERFORM pg_advisory_lock(1); END $$` runs as the reader in the read-only transaction and leaves a session lock after the rollback. The guard skips dollar-quoted strings by design, so without the entry a `DO` block would hide every routine on the list. Leaving the list empty and documenting the bypass was rejected because it makes the guard trivial to avoid, and reading the body was rejected because `EXECUTE` can build a routine's name at run time. phase1.md now says that the list holds `DO`.
- *A listed name after a dot counts as a call, with or without a parenthesis.* A review found that PostgreSQL reads `(777::bigint).pg_advisory_lock` as `pg_advisory_lock(777::bigint)`, which the first guard missed because it looked only for a `(` after the name. Counting only names after `)` was rejected because the same notation can follow other expressions; counting every name after a dot costs only a refusal of a column or table that shares a listed routine's name.
- *The lexer skips only PostgreSQL's white space.* The first lexer used JavaScript's `\s`, which also matches characters such as U+00A0. PostgreSQL reads those as name characters, so `AS <U+00A0>$q$, pg_advisory_lock(1) AS b$q$` hid a real call inside what the lexer took for a dollar-quoted string.
- *`connectby` from tablefunc is on the list.* It pastes its text arguments into a query unquoted, so a subquery given as the table name runs a call that the guard does not see. The first list left it out on the wrong belief that it takes only a table name.

### Phase 1: the baseline benchmark's estimate (PR #7)

**What changed.** The harness in `bench/` drives one model through arms A, B and `nf` on BIRD Mini-Dev and BEAVER `dw`. When PR #7 merged, the full run and its results file had not happened yet; PR #13, logged below, made them.

**Estimate.** On 2026-12-05, with Claude Sonnet 5.5 at effort `medium`, `node bench/run.mjs --estimate 3 --seed 7` ran three questions per arm on a partial load (seven of BIRD's eleven databases and the `dw` tables under 2 MB). It projected about $38 for a full run of all 621 questions through the three arms: $8.37 for A, $7.79 for B and $22.23 for `nf`. The pull request reports about $0.33 spent on its smoke tests. The estimate was measured before arm A's row cap rose from 1,000 to 10,000 rows and before the review fixes of PR #7, which run each statement of arms A and B in a rolled-back read-only transaction, lift `nf`'s row and result-size budgets in the `nf` arm, and score at most 10,000 rows of an answer in every arm, so a larger estimate comes before the full run.

**Deferred at the time.** The full load needs about 5 GB on the compose container's disk, which had about 495 MB free, so the full run waited for the host server of PR #13.

### Phase 1 wave 1: runtime (PR #6), schemas (PR #5) and custom connectors (PR #8)

**What changed.** The runtime enforces contract 1.0: it refuses an adapter whose contract major is not 1 (`ADAPTER_CONTRACT`, exit 2), runs the guard described above, cancels one call by its id, and keeps the ledger of applied tokens in `ledger.jsonl`. `spec/` gained `card.schema.json`, `bridge.schema.json` and `note.schema.json`, and every message between a script's prelude and the host is now checked against `bridge.schema.json` in every test run. `@normalform/adapter-kit` and its `defineAdapter` let a connector outside the repository be loaded with `type: module`, and `examples/connectors/sqlite` is the example. Each pull request went through one independent review and one fix round.

**Decisions.**

- *The runtime cancels a call one second after its deadline, not at it.* Cancelling at the deadline would race the run's own deadline timer, so a script could see a plain `TIMEOUT` where the run should end with `TIME_EXCEEDED`.
- *The ledger writes `rolled_back` only when the failure came before the commit was attempted.* If the commit itself fails, its outcome is unknown, so the token stays `applying`, which refuses it, and the envelope warns. The ledger takes no lock between processes; two hosts sharing one runs directory could both apply. That stays deferred, as the roadmap says.
- *A connector depends on the kit by exact version, not by a `file:` path.* `npm pack` does not rewrite a `file:` path, so a packed connector would point at a folder that does not exist where it is installed.
- *`defineAdapter` refuses a level 2 or 3 card with no identity.* The kit cannot check an identity it was not given, so only a level 1 connector, whose source must confirm `readOnlyAccount: true`, may leave it out.
- *The SQLite example runs each statement in a child process.* `node:sqlite` cannot interrupt a running statement, and terminating a worker thread took about 27 seconds in a test, while killing a child process takes milliseconds. That is what lets the example keep a deadline, which level 1 requires.
- *The SQLite example decides from a statement's first keyword before compiling it.* A review showed that merely compiling a `PRAGMA` on a read-only `node:sqlite` connection applies it, and that `VACUUM INTO` writes a file.
- *Connector packages resolve exactly as an `import` from the folder that holds `nf.yaml`*, through a resolve hook, rather than by CommonJS `require` rules.

**Deferred.** Sharing value conversion and SQLSTATE mapping between the kit and the native PostgreSQL adapter. The guard cannot see calls inside views, user functions, or extension functions other than dblink and tablefunc; `docs/security.md` says so.

**Unverified.** The logical-replication and standby routines on the PostgreSQL guard list could not be run on the test server and are listed by analogy. The guard list was checked on PostgreSQL 17.12 only.

**Environment.** The podman VM's disk was full (about 700 MB free of 93 GB), almost all of it other projects' images and volumes, which this build does not touch. The agents' leftover test databases were dropped. The benchmark therefore runs its own PostgreSQL on the host disk; see its entry. **Adam may want to reclaim space with `podman system df` and a prune of his own choosing; about 21 GB of images and 27 GB of volumes are reclaimable.**

### Phase 2 design

`docs/design/phase2.md` fixes the decisions behind the `mapepire` adapter and Db2 for i: one adapter with engine profiles as data, a second client for the writer, the adapter's own deadline, three read-only layers on Db2 for i (the user profile's authority, jt400's `access=read call`, and the guard with the `QSYS2` services that have effects), ISO date formats, the `NFSCRATCH` library for all IBM i work, and `spec/envelope.schema.json` as the one shared schema.

- *The `ibmi run` schema was not available.* The design asks for the envelope schema and `ibmi run`'s result schema to become one. The `ibmi run` handoff is in a repository that is not checked out on this machine, so Normal Form's schema becomes the shared one from this side, with engine-only fields optional.

### Phase 1: the baseline benchmark run (PR #13)

**What changed.** `bench/pg.mjs` runs the benchmark's PostgreSQL 17 on the host disk, because the compose container's disk was full, and `fetch.mjs` loads into it over a `pg` connection, because neither the host nor `embedded-postgres` has `psql`. `run.mjs` gained `--resume` and `--max-spend`. The first full run is committed as `bench/results/baseline-2026-12-05.json`, with its estimate beside it, so the benchmark item of the phase 1 gate is met once this pull request merges. `bench/results/README.md` has the per-set table and the reading of the results.

**Results.** On 2026-12-05, Claude Sonnet 5.5 at effort `medium`, with at most 20 turns, answered 581 questions in each arm: all 500 of BIRD Mini-Dev's and the 81 of BEAVER `dw`'s 121 whose gold query runs in PostgreSQL. Every run answered except one in arm A that reached the turn limit, and none ended in a harness or API error.

| Arm | Correct | Correct (as a set) | Turns | Input tokens | Output tokens | Statements | Refused | Cost |
|---|---|---|---|---|---|---|---|---|
| A | 66.4% | 70.7% | 4.0 | 14,658 | 601 | 3.3 | 0 | $9.04 |
| B | 62.0% | 64.7% | 3.8 | 14,754 | 629 | 3.5 | 0 | $9.60 |
| `nf` | 69.4% | 72.5% | 4.2 | 40,569 | 732 | 6.9 | 0 | $15.40 |

`nf` was the most accurate arm on both sets, but it read about 2.8 times arm A's input tokens and sent about twice the statements, so this baseline does not support the "fewer turns and tokens" half of the claim. Every arm scored under 10% on BEAVER, and nobody has yet looked into why.

**Spend.** `node bench/run.mjs --estimate 3` on the full load projected $46.43 for the usable questions ($7.26 for A, $7.01 for B and $32.16 for `nf`) and spent $0.25. The full run spent $34.04, so the two cost $34.29 by the harness's own count. The estimate overshot because its three `nf` questions cost about twice that arm's mean.

**Decisions.**

- *The host server's superuser has a random password, kept in `bench/data/pg.password` with mode 600.* A review showed that the first version's fixed password let any local process that reaches 127.0.0.1 sign on as superuser and run shell commands as the developer through `COPY ... PROGRAM`, which in the container stays inside the container. A data directory made with the fixed password gets a random one on its next `start`; stopping with instructions to rotate by hand was rejected because it leaves the step to be forgotten.
- *A `--max-spend` stop falls only between questions.* The limit is checked only before a question that no arm has started, so the results never hold a question for some arms only. Documenting that the last question may lack arms was rejected, because the balanced sample was the reason the run keeps each question's arms together.
- *A gold query that fails after the model answered keeps the arm's counters in its record*, because the summary's means of statements and refusals take every record with tokens, and one record without them turned those means into `NaN`.

**Deferred.** Unit tests for the connection loader in `fetch.mjs`, and a look at BEAVER's low scores, for example whether moving its gold queries from MySQL to PostgreSQL made some gold answers wrong.

### Phase 1: the conformance kit (PR #11), and the phase 1 gate

**What changed.** `src/conformance/` holds `runConformance({ connect, seed?, level?, allowWritableReader? })`, which runs 25 cases grouped into levels 1 to 3 against any adapter whose database holds the seeded shop. Its report gives the level reached and each case as pass, fail or skipped, and every failure names the card field or adapter function behind it. `nf adapter test <source>` prints that report, writes it to `.nf/conformance/<source>.json` beside `nf.yaml`, and exits 0 only when the level reached equals the card's level. A module connector's `level` in the envelope reads `proven` when such a report matches its package and version, and `declared` otherwise. `nf catalog` and `nf types` now run the same contract check as a run, and the host refuses an `.opts()` phase or label of the wrong type with `BAD_ARGS`.

**The phase 1 gate is met.** The fake adapter, in a new shop mode on `node:sqlite`, and the PostgreSQL adapter both pass all 25 cases at level 3, and the packed SQLite example connector, loaded through `type: module` from a project outside the repository, passes at level 1. Suite cases cancel one statement by its call id while another keeps running, refuse a routine from the PostgreSQL card's list in `observe`, and test the ledger decision. With the benchmark's results file from PR #13, every item of the gate holds, and the roadmap marks phase 1 done. I ran the checks again on `main` after both merges: the type check is clean, 371 unit tests and 111 PostgreSQL tests pass.

**Decisions.**

- *The oracle is a set of constants in `src/conformance/oracle.ts`*, and a unit test compares them with `examples/seed.mjs`. Importing the seed at run time was rejected, because it is not in `dist`, so an installed `nf` could not load it.
- *The slow statement is a portable three-table cross join* rather than an engine's sleep function such as `pg_sleep`, so that the same case works on every engine.
- *The suite refuses a database that is not the seeded shop before it writes anything.* The review found that the first version reset two orders through the writer before any case ran, so a mistyped source pointing at a real database with a writer would have had two rows overwritten. The suite now reads table counts and the rows it uses first and stops with a new `NOT_SEEDED` error (exit 2) when they do not match; it resets only rows that carry its own markers, and it skips level 3 once a level 1 case fails. A confirmation flag was rejected, because a check that needs no answer is safer than one a person can wave through.
- *Level 2 requires the engine to refuse writes with `READ_ONLY`.* A `DENIED` answer shows only that the test account lacks a privilege, which the contract calls the floor of read-only, so a card whose `readOnly` is `identity` now stops at level 1. A connector author tests level 2 with a reading account that may write and sets `allowWritableReader`.
- *A missing error position passes with a remark*, because the contract makes `position` optional, and a cancelled statement must reject with `TIMEOUT`. The reviewer noted that the contract does not name the code for an explicit cancel; I kept `TIMEOUT`, because both adapters use it, and the contract should say so in its next minor version.
- *`nf adapter test` exits 1 when the level falls short*, rather than with a new exit code, and a connector named by a path is always `declared`, because it has no version a report could be tied to.
- *A single vitest global setup builds `dist` once per test session*, because three test files each built it and raced.

**Deferred.** A `--level` flag for `nf adapter test`; slow statements and read keys that each engine can configure, which Db2's upper-case names will need; proof for connectors named by a path.

**Housekeeping.** I removed the worktrees and local branches of every merged phase 1 part. The benchmark's loaded data (4.1 GB, git-ignored) moved from the run's worktree to `bench/data` in the main checkout, so the phase 3 run can reuse it with `node bench/pg.mjs start`.

### Phase 2: the `mapepire` adapter and Db2 for i (PR #12)

**What changed.** `src/adapters/mapepire/` is one adapter over the Mapepire server, which it starts as a child process, with two engine profiles as data: `db2i` through jt400 and `postgresql` through pgjdbc. `nf.yaml` accepts `type: mapepire` with `engine: db2i | postgresql`. The envelope has an optional `sources[].job`, which names the IBM i job the reader signed on in. `docs/db2i.md` is the setup page, and `examples/mapepire/` holds the IBM i seed script and an example `nf.yaml`. The shop data lives in the library `NFSCRATCH` on the IBM i, and nothing outside that library was created or changed.

**The phase 2 gate is met, locally.** The conformance kit reaches level 3 on PostgreSQL through pgjdbc and level 2 on the real IBM i (7.4), which is the level the `db2i` card states. The revenue script gives the same result on native PostgreSQL, on PostgreSQL through `mapepire` and on Db2 for i through `mapepire`, every envelope is valid against the shared schema, and the evidence has the same refs and kinds in the same order. I ran these 84 tests myself on the merged branch with the IBM i credentials loaded only into the test command. CI cannot run them, because the server is built from the private `mapepire-jdbc` repository: they run in CI only once the repository has a `MAPEPIRE_REPO_TOKEN` secret, which I did not create.

**Which profile the IBM i ran as.** The only profile available is of class `*SECOFR` and holds `*ALLOBJ`, `*SECADM` and `*SERVICE`. The adapter reports such an identity as unsafe, as the contract defines it, and the gate ran with a new opt-in, `allowSpecialAuthorities: true`, which adds a warning naming those authorities to every envelope. A profile with no special authorities, and IBM i releases other than 7.4, are untested. **For you:** a reading profile without special authorities would let the gate run as the design intends.

**Decisions.**

- *Db2 for i is level 2.* It has no `RETURNING` on `UPDATE` or `DELETE`, so `propose` cannot record a change's rows, and a writer on a `db2i` source stops with `BAD_CONFIG`. Rewriting `RETURNING` into `FINAL TABLE` was rejected because it covers only `INSERT`.
- *On Db2 for i the guard applies in every mode, not only in `observe`.* The review showed that the bridge applies the card's guard only in `observe`, so a script in a `propose` run could have called `QSYS2.QCMDEXC` through a read. The native PostgreSQL adapter keeps the old rule, because its reads in `propose` already run in a read-only transaction.
- *`CALL` and `SET` are session statements on Db2 for i*, because jt400's `read call` mode lets a `CALL` through, and a called program can do anything the profile may do. JDBC escape syntax (`{call ...}`) and statements that start with no word (`? = CALL ...`) are refused, because both slipped past the guard in review.
- *Reads run with autocommit off and are rolled back after every statement.* An early probe showed that `SELECT ... FROM FINAL TABLE (INSERT ...)` gets past jt400's `read call` check, and it inserted one row into `NFSCRATCH.REGIONS` before commitment control was added; the library was reseeded. With autocommit off, Db2 refuses it.
- *The `db2i` guard list has 146 system routines*, chosen by what they do (run CL, write the IFS, reach other servers, end jobs, change profiles), each checked to exist in `QSYS2.SYSROUTINES`. Choosing by `SQL_DATA_ACCESS` was rejected because it marks `IFS_WRITE` and `HTTP_POST` as `NO SQL`.
- *Each client runs one statement at a time*, because pgjdbc and jt400 cancel whatever runs on the connection, and a call that passes its deadline without an answer to the cancel makes the adapter restart the server. The design note's `QSYS2.CANCEL_SQL` fallback was dropped, because it must run from another job and the reader is the only connection; `phase2.md` now says so.
- *Result labels with no lower-case letter arrive in lower case on Db2 for i*, so `revenue.ts` reads the same keys on every engine, and `nf types` uses the same rule. The catalog keeps names as Db2 stores them. The example revenue script now groups by expressions, because Db2 for i refuses `GROUP BY 1, 2`.
- *The conformance kit changed in three small ways* so that it runs on Db2 for i: its revenue script groups by expressions, the guard cases reuse the suite's adapter instead of starting about 150 Java servers, and it takes `allowUnsafeIdentity`.

**Deferred.** Row estimates and plans on Db2 for i; unique keys in the Mapepire catalog; the writer's job in the envelope; running the Mapepire server on the IBM i itself.

**Housekeeping.** The Mapepire jars the build produced are kept in the main checkout's git-ignored `.nf/mapepire`, which is where the adapter now looks by default.

### Phase 3 design

`docs/design/phase3.md` (PR #15) fixes the decisions for the workspace, catalog content, field notes, restricted columns and the full benchmark. A review of my first draft changed three of them before any build started:

- *Restricted columns are keyed on tables, not on the column's name.* My first rule counted mentions of the column's name, and the review showed four ways around it: a star select with a filter on the column, aliasing through a subquery, a whole-row cast such as `c::text`, and a view. The rule now treats every statement that names a table holding a restricted column, any view, or a function that runs SQL text or reads a whole row as *exposed*, and in an exposed statement every result column must trace to a base column or the statement is refused with `RESTRICTED`. The guarantee is that no raw value leaves; learning about values through a filter is not prevented, and the database's column privileges remain the hard boundary. A stricter rule that also refused filters on the column was rejected because it could not be checked reliably from the statement's text. Only the native PostgreSQL adapter reports column origins in this phase.
- *The workspace reads nothing outside itself.* DuckDB can read files and URLs, which would let a script read `.env` or the token key, so the workspace opens with external access off and its configuration locked, and `local.sql` is read-only.
- *The kill criterion is fixed before the run*: C beats B on BEAVER only if it answers more questions correctly and an exact one-sided McNemar test gives p ≤ 0.10. Arms A, B and `nf` reuse their baseline records for questions whose gold answer did not change, so the run pays mainly for arm C.

The first wave of phase 3 (field notes, restricted columns, the workspace and the check of BEAVER's gold answers) started after that note merged.

### Phase 4 wave 1: the Toolbox import and named tools (PR #22), CLI commands, saved scripts, trace tags and the library (PR #21)

**What changed.** `nf` reads an MCP Toolbox `tools.yaml` unchanged, named in `nf.yaml` under `toolbox:` or with `--tools-file`. Its `postgres` sources join the run's sources, and its `postgres-sql` tools become named tools that a script calls as `tools.<name>({...})`, each recorded as an evidence entry of the new kind `tool`. A parameter filled from a token claim takes its value from the run's identity, which `nf run --auth <service>=<file>` supplies and `nf` verifies with `jose` before the script starts; a missing or bad token stops the run with `AUTH_REQUIRED` (exit 5). The CLI gains `nf sources [--check]`, `nf runs [show <id>]`, saved scripts (`scripts/<name>.ts` with `@param` lines, the `args` global, `nf scripts`, `nf scripts save`, `nf run --script`), trace tags (`--sql-commenter` or `traceTags: true`) and a package entry point that exports `run`, the adapters, `runConformance` and `loadConfig`. The first two items of the phase 4 gate hold: the fixture `tools.yaml` loads unchanged, and each tool runs from a script with the claim parameter filled from a token that the test signs against a local key server. The MCP server, which the third item needs, comes next.

**Decisions.**

- *Where the design note and Toolbox's documentation disagreed, Toolbox won.* Defaults are written `${VAR:default}`, a generic auth service names `audience` and `authorizationServer`, `kind: group` is read as a toolset, and parameters may carry `allowedValues`, `minValue` and the other checks Toolbox lists.
- *A check that the file declares is enforced or refused, never dropped.* `secure`, `map` and `escape` parameters, tool-level scopes and `mcpEnabled` services stop the load with `BAD_CONFIG`. The review found that a claim-filled parameter skipped its declared `allowedValues` and `maxValue`; it now passes them, and a claim that fails one stops the run with `AUTH_REQUIRED`.
- *A claim-filled parameter may not be optional or have a default*, so that a call without a token cannot run as somebody.
- *A named tool reuses the `sql` path in the bridge*, so it gets the guard, the budgets, the journal and the trace tags without a second executor. The review found that the catalog reads behind a template parameter ran outside the budgets; they now spend the statement and time budgets like any call.
- *A tool's statement must be one read* (starting with `SELECT`, `WITH`, `VALUES` or `TABLE`), checked with `nf`'s lexer, because a named tool runs on the read path. The read-only session remains the real boundary.
- *The journal key of a tool call includes the values the claims filled*, so resuming or replaying a run under another identity never serves the first identity's rows. A replay with `--auth` therefore verifies its tokens again.
- *`nf run` reads tokens only from files*, never from the command line, where other users of the machine could see them; `NF_AUTH_<SERVICE>` is read only by the coming MCP server.
- *Trace tags leave the evidence unchanged*, including for a statement the engine rejects, whose error position the host maps back to the untagged text. A statement that ends inside an open literal or comment is sent untagged rather than risk changing its meaning.
- *A saved script's arguments are checked inside `run()`*, so a bad argument ends with `BAD_ARGS` in a full envelope from the CLI and from a library caller alike, and `meta` is read without the arguments, as `nf check` reads it.
- *The package stays private.* Its `exports` map exists so that a host can import it from a checkout or a packed file; publishing to npm is yours to decide.

**Merge.** The two parts conflicted only where both added options and table rows. I resolved the conflicts keeping both sides and connected `nf sources` to the Toolbox sources, which the CLI part had left as a hook, with a test. Then 443 unit tests and 144 PostgreSQL tests passed locally, and so did CI.

**Deferred.** `secure`, `map` and multi-identifier template parameters; Toolbox's MCP-wide authorization; Toolbox source types other than `postgres`; `--limit` and pruning for `nf runs`. Verification against real Google tokens and a real Toolbox binary loading the fixture is untested.

### Phase 3 wave 1: field notes (PR #18), the workspace (PR #19), restricted columns (PR #20) and the BEAVER check (PR #23)

**What changed.**

- *Field notes.* A script proposes a note with `notes.propose({ table, column?, text, evidence })`. The note is written to `notes/<source>/<id>.json` with status `proposed` when the run returns, and a later run sees it through `catalog.notes(table)` only after `nf notes accept <id> --by <name>`. Staleness is recomputed from the columns digest on every read. Both gate items for notes pass on PostgreSQL.
- *The workspace.* `local` is DuckDB in memory, opened with external access, extensions and persistent secrets off and its configuration locked. `local.table(name, query)` copies a source's rows on the host side, so they never enter the sandbox, and charges them to the `rows` meter. The gate's cross-source script, with customers from PostgreSQL and revenue from Db2 for i, returns the oracle's totals.
- *Restricted columns.* Contract 1.1 adds `Column.origin`, `features.columnOrigin` and a card list `exposing { routines, relations, statements }`. A restricted value becomes `tok_` plus an HMAC of the value under `.nf/token.key` before it reaches the sandbox, the evidence, the journal, the workspace or the run folder. Every attempt in the design's gate list except `catalog.sample` and `catalog.profile`, which do not exist yet, either returns tokens or is refused with `RESTRICTED`. The test searches the envelope, the journal and the run folder for every raw value after each attempt.
- *The BEAVER check.* The low BEAVER scores were mostly the dataset's difficulty, as the BEAVER authors themselves report about 11% for agent frameworks, plus four harness faults. Ten gold answers were over the 10,000-row answer cap, four compared dates or floor numbers stored as text, one MySQL translation dropped the subtotals the question asked for, and the scorer demanded a row order that 12 gold queries did not fix. `bench/data-fixes/beaver-gold.json` keeps each original gold query beside its port or fix. BEAVER now has 99 usable questions instead of 81, and BIRD's scores do not change.

**What testing and review found.**

- *Restricted columns: two leaks the design missed.* PostgreSQL's statistics views (`pg_stats`) printed raw values in their histograms, and a prepared statement outlives the rollback after each statement, so `PREPARE` and `EXECUTE` slipped past the check. Both are now on the card's `exposing` list. The review also found that the change token was an unkeyed hash over the raw rows, so it is now keyed on sources with restricted columns. It also found that an engine error during `apply` kept its raw message.
- *The workspace.* DuckDB exposed the home directory path through `duckdb_settings()`, which is now set to a fixed fake path. A run that loaded only rows it held never closed DuckDB. `--resume` copied rows without charging the budget.
- *Field notes.* A note that went stale and whose columns changed back could never be accepted again. Note text was unbounded, so a script in `observe` could fill the disk; it is now capped at 2,000 characters. A failed call was accepted as evidence.
- *Integration.* The four parts were built in parallel with phase 4's named tools and trace tags, and one agent merged them in order. It made named tools pass through the restricted-column step. It made that step read the statement without its trace tag. It routed workspace loads through the tokenizer, which needed the columns' origins from the host's own record, because the sandbox's copy has them stripped.
- *Db2 for i.* The conformance kit's new syntax-error statement, `FROM FROM`, is read by Db2 for i as a table named `FROM`, so the kit now uses a stray closing parenthesis, which every engine rejects. The real IBM i passes 86 of 86 Mapepire tests.
- *A QuickJS out-of-memory crash.* When QuickJS runs out of memory inside a job, it throws `null`, which the runtime reported as `SCRIPT_ERROR: Error: null`. It is now `SCRIPT_MEMORY_LIMIT`.

**Decisions.**

- **What restricted columns guarantee, and what they do not.** This is the decision most worth your review. No raw value of a restricted column passes through `nf` into a row, an evidence entry, the journal, the workspace or the run folder. That stops accidental exposure. It does not stop a script that is trying: the review rebuilt every customer name from a filtered `count(*)`, one question at a time, and returned them as the script's own result in `observe` mode. Stopping that would mean refusing every filter, join or order on a restricted column. The check cannot do that reliably from a statement's text, and it would also break most legitimate scripts. `docs/security.md` therefore says that column privileges in the database are the hard boundary, and that restricted columns are a second layer against accidents. If you want restricted columns to hold against an adversarial script, the design must change, for example to refusing every statement that mentions a restricted table and leaving only the workspace path.
- *A view gets no origin*, because PostgreSQL keeps no column lineage for views, so a statement that names any view on a restricted source must trace every column or be refused. *The exposed test matches names in any letter case as bare words*, which refuses more than necessary but never less.
- *Tokens are an HMAC over the JSON text of the wire value*, so the text `"42"` and the number `42` get different tokens.
- *A `nf.yaml` cannot yet give a Toolbox source a `restricted:` list*, because Toolbox sources keep their own names. A library caller can pass one; the reference and the security page say so.
- *DuckDB runs each statement on its own connection*, because an interrupt stops everything on a connection, and a deadline must stop only its own statement. *A query load ignores `.opts({ limit })`* and refuses a result the budget cuts, because loading part of a table would make a join silently wrong.
- *A note's id is a digest of its source, subject, text and columns digest*, so a repeat proposal finds the same file, and nothing is ever overwritten except a stale note that is proposed again. *Proposing a note costs one statement*, so the statement budget also bounds how many notes a run can write.
- *For BEAVER, gold queries whose row order is undetermined are compared as sets*, and the answer cap counts every row of the gold query.

**Deferred.** A tie-aware ordered comparison in the scorer; a memory limit for the workspace; Arrow loads; restricted columns marked by a card or a note; a lock between processes on note files.

### Phase 5 drafts (PR #25)

`docs/name-check.md` records the name check, and `docs/drafts/` holds two unsent drafts: a feature request to the MCP Toolbox maintainers and a request for outside review of the spec draft. Two independent agents tried to refute each research finding before it was used, and a cold reader opened more than 30 of the cited sources and corrected the drafts where they overstated them. Nothing was sent, posted or registered.

**For you to decide (all listed at the end of the name check):**

- *The npm scope `@normalform` belongs to an unrelated npm user.* So `@normalform/adapter-kit` must be renamed before anything is published, and `@normal-form`, `@normalform-dev` and `@nfdb` are free. The unscoped npm name `normalform` is free.
- *No live US trademark covers NORMAL FORM or NORMALFORM.* EU and UK registers could not be searched reliably. A GitHub organization `normalform-ai` builds AI-agent tooling. The domains `normalform.dev`, `.com`, `.ai`, `.org` and `.net` are registered, and `normalform.io` appears free.
- *The command `nf` is crowded.* Foreman's `nf` has about 70,000 npm downloads a week, and other packages named `nf` exist on npm and PyPI.
- *The Toolbox draft proposes a tool type, not a new `kind: script`* as the roadmap says. Toolbox already uses `kind` for its primitives, and only its core team has added a new kind. The draft leaves a new kind as an open question and is candid that this project's benchmark did not show the claimed token savings.

### Phase 4: the MCP server, `nf mcp` (PR #27)

**What landed.** `nf mcp` serves three fixed tools over stdio, `search`, `describe` and `run`, plus one tool per named tool and saved script. The phase 4 gate's third item passes: an MCP client from the SDK, calling only those three tools, runs the revenue question and gets the oracle's figures, Central 1,463,915.10 for 2025 included (test/pg/mcp.test.ts).

**Decisions.**
- *`search` is one `catalog.search` call* in a script that gets every source, and the server adds the named tools and saved scripts whose name or description matches. While PR #27 was open, `catalog.search` was not on main, so the first version read `catalog.columns()` table by table and had to run without the statement and rows budgets. When PR #28 merged, I switched it to `catalog.search` and gave the budgets back to `search`; only `describe` without a statement, which renders every table's row type, still runs without them, because its cost grows with the catalog as `nf types`' does.
- *`--mode` is the highest mode `run` allows*, `observe` by default; `apply` is refused at start, because applying needs a person's approval and stays on the CLI.
- *A name clash stops the server.* A named tool or saved script called `search`, `describe` or `run`, or a saved script with a named tool's name, fails at start with `BAD_CONFIG` rather than being renamed or skipped.
- *Tokens come from `NF_AUTH_<SERVICE>`* and are verified once at start; a bad token stops the server with exit 5 and nothing on stdout.
- *Not verified:* no real Claude Code or Claude Desktop session has used the server; the tests use the SDK's own client.

### Phase 3: catalog content (PR #28)

**What landed.** Scripts can call `catalog.search(text)`, `catalog.sample(table, n)` and `catalog.profile(table)`, as docs/design/phase3.md defines them. A search matches table names, column names and the text of accepted field notes on every source of the run and returns at most 50 rows. A sample is a `SELECT *` with the card's row limit, sent through the ordinary `sql` path. A profile sends one portable statement per column and gives each column its row count, share of nulls, distinct count, smallest and largest values and five most common values. A restricted column gets only its counts.

**Decisions.**
- *The runtime marks the profile statements it builds* through an internal argument that no script can set, and checks them with their own restricted-column step. That step still refuses a profile of a view on a source with restricted columns. Recognising built statements by their text was rejected, because a script could copy the text.
- *A search costs one statement, and its catalog reads cost none.* The review found that the first version charged one statement per table read, so a search ended with `BUDGET_EXCEEDED` on a schema with more tables than the budget. The reads still count against the time budget.
- *A search covers each source's default schema only.* Searching every schema would cost one catalog read per schema and per table; it is deferred, together with a bulk column read in the adapter contract that would make a search one read per source.
- *`--resume` runs a search again* against the cached catalog instead of answering it from the journal, because a note may have been accepted or gone stale since. `--replay` still answers it from the journal.
- *A database error on one column of a profile* becomes that column's `error` field rather than failing the whole profile; budget and guard stops still end the run.
- *Only numbers, dates, timestamps and strings get a smallest and largest value*; JSON, bytes, large objects and unknown types get counts only. PostgreSQL has no `MIN` for `uuid`, which a test found.

**Not verified.** When a script runs several samples or profiles in parallel, the refs of their evidence entries may differ between a run and its replay, although the rows are the same. Db2 for i names stored in lower case have not been tried through `mapepire`.

### Phase 3: the full benchmark's harness (PR #29)

**What landed.** Arm C, the warm-up split, the notes policy, reuse of the baseline's records and the kill criterion, as `bench/README.md` ("The full benchmark of phase 3") describes. The harness was tested without the API, against a stand-in for the Messages API on the local machine, and its review found four real problems, all fixed: a warm-up narrowed by `--limit` could supply the notes, a profile's own evidence entry was counted as a statement, nothing stopped arm C on a build that lacks catalog content, and the README left out the $80 go/no-go rule.

**Decisions.**
- *The `nf` arm keeps the baseline's prompt.* `bench/lib/script-api-baseline.d.ts` is `spec/script.d.ts` as the baseline saw it, so a fresh `nf` run asks the same question of the model as a reused one. Showing `nf` today's API, with the workspace, notes and named tools, would make fresh and reused `nf` records two different arms.
- *Reuse.* For arms A, B and `nf`, a baseline record is reused unless the BEAVER check changed its question's gold query or its run ended in a harness or API error. The 37 questions whose gold changed are asked again in all four arms, because the baseline kept no answers to score again. Where the BEAVER check found a gold's row order undetermined, a reused record's verdict is taken from its set comparison; that changes one record, `nf` on dw-113.
- *The split is per database*, seeded by `--seed` and the database's name, so it depends only on the seed and that database's questions. With seed 1 the warm-up has 181 questions and the measure phase 418.
- *The policy accepts a note only when a recorded warm-up run proposed it and every evidence ref it cites is in that run's envelope*, and it accepts through the same function as `nf notes accept`, which refuses a stale note. It does not run after a spend stop, an error or a narrowed warm-up.
- *The kill criterion needs every measured BEAVER question paired.* A run that `--max-spend` stopped or that `--questions` narrowed is reported as partial, with no verdict.
- *The rows budget of arms `nf` and C is 1,000,000,000*, because the PostgreSQL adapter passed a larger count to `pg-cursor`, which refuses anything above 2^32 − 1. The adapter itself is being fixed in the cross-feature review's pull request.

### Phase 3: the full benchmark's estimate

**Estimate.** `node bench/run.mjs --phase full --estimate 3` on main at 9182621 sampled three questions per arm and projected **$36.15** for the whole run: $30.69 for arm C's 599 runs (500 BIRD and 99 BEAVER), and $1.54 to $2.30 for each of arms A, B and `nf`, which are asked only on the 24 measured BEAVER questions whose gold changed. The 1,182 other records of those arms come from the baseline. The projection is under the design's $80 limit, so the run goes ahead, with `--max-spend 100` over both phases. The estimate itself cost $0.85. The model is `claude-sonnet-5-5` at effort `medium`, as in the baseline.

### The product's name in the docs: NormalForm (`nf`)

**What changed.** Adam asked, relayed through a side session, for the README's header to read "NormalForm (`nf`)" ("also rename the the header is readme NormalForm (`nf`)"). The README's header and first sentence, and the three mentions in docs/security.md and docs/connectors.md, now say NormalForm.

**Decision.** The one-word spelling is the product's name in every user-facing page, and the usage docs suite and agent skills use it from the start, with `nf` as the command. I read the request about the header as a choice of name rather than of typography, because a reader who meets "NormalForm" in the header and "Normal Form" in the next sentence would wonder whether they are two things. This log, the roadmap, the design notes and docs/name-check.md keep "Normal Form" for now: they record history, and docs/name-check.md is about the two-word trademark search, which this does not change. The roadmap and design notes take the new spelling when the docs suite rewrites them. I did not change the repository's CLAUDE.md.


### Where `nf.yaml` lives

**The question.** Adam asked: "intuition tells me to put nf.yaml in project .nf/ or user ~/.nf like claude settings message main agent to take a look at this design". Today `nf` reads `--config`, then `NF_CONFIG`, then `./nf.yaml` or `./nf.yml` in the current folder only, with no walk up to a parent folder and no user-level file. [docs/design/config.md](design/config.md) holds the decision in full. This entry changes no code; the change described below lands in a later pull request.

**Decision.** `nf.yaml` stays a visible file at the top of the project, and `nf` learns to find it from a subfolder by walking up to the repository root. Without `--config` or `NF_CONFIG`, `nf` looks in the current folder and each parent, stops after the nearest folder that holds `.git`, reads only the current folder outside a repository, and never reads the home folder unless the walk started there. The nearest file wins and files are never merged. `scripts/` and `notes/` stay beside `nf.yaml`, because they are reviewed and committed. `.nf/` stays the folder for what `nf` generates and what must not be committed, and `nf` will write `.nf/.gitignore` with `*` whenever it writes into that folder and the file is missing, so that a project whose own `.gitignore` forgets `.nf/` does not commit `token.key` by accident. A team that wants to commit its conformance reports edits that file and force-adds it, and `nf` never overwrites it. `nf types` will write beside `nf.yaml` by default, so that it agrees with `nf scripts` about where `scripts/` is. `--config` and `NF_CONFIG` still turn discovery off, and `nf mcp` is still registered with an absolute `--config`. No user-level or local file is added in v1. An existing `./nf.yaml` keeps working unchanged, because the current folder is the first stop of the walk.

**Evidence.**

- *Committed project manifests are visible top-level files* in dbt (`dbt_project.yml`), Docker Compose (`compose.yaml`), Prisma 7 (`prisma.config.ts`), MCP Toolbox (`tools.yaml`), Terraform (`*.tf` and `.terraform.lock.hcl`), npm (`package.json` beside `.npmrc`) and Claude Code itself, whose team-shared MCP list is `.mcp.json` and whose instructions are `CLAUDE.md`. Hidden folders hold tool-managed state (Terraform's `.terraform/`, git's `.git/`) or an agent's own settings (`.claude/`, `.codex/`, `.gemini/`).
- *Claude Code's `.claude/` is committed, and only `settings.local.json` is kept out of git*, through the user's global excludes file. `nf`'s `.nf/` is the reverse: the repository ignores all of it, and it holds `token.key`, which docs/security.md says to keep as private as a database password. Putting the committed file inside it would mean un-ignoring one file next to a secret.
- *Coding agents skip gitignored files when they search.* Claude Code's Grep tool and `@` picker and Gemini CLI's file filtering respect `.gitignore` by default, so a `.nf/nf.yaml` would be hidden from them unless the ignore rule were narrowed. No agent documents how it finds a third-party tool's config, so I did not rely on any claim about where agents look beyond this.
- *Walking up is common, and the coding agents bound it at the repository root.* git finds `.git` by walking up, dbt looks for `dbt_project.yml` in the current folder and its parents, and npm's project root is the nearest parent with `package.json`, though dbt and npm have no `.git` bound. Gemini CLI searches up to the `.git` root. Claude Code does not walk up for `.claude/settings.json`, but it resolves `settings.local.json` to the repository root. The `.git` boundary keeps discovery inside the repository that the person is already working in, which matters because a found `nf.yaml` can import a connector module or start `java`.
- *Credentials are kept out of committed files by environment references*, as `nf.yaml` already does with `${NAME}`: `.mcp.json`, `.npmrc`, Toolbox's `tools.yaml`, dbt's `env_var()` and Prisma's `env()`. dbt's `~/.dbt/profiles.yml` and libpq's `~/.pg_service.conf` are the precedent for a user-level connections file: a project names a profile or service, and neither file is merged into project config. libpq's `~/.pgpass` keeps passwords at user level too, matched by host and user.
- *pytest writes `.gitignore` containing `*` into `.pytest_cache`* when it creates the folder ([cacheprovider.py](https://github.com/pytest-dev/pytest/blob/main/src/_pytest/cacheprovider.py)), which is the precedent for `.nf/.gitignore`. No `nf` doc tells a user what to ignore today, and `nf` writes no `.gitignore`.
- *The code anchors every project location on the config file's folder*, `dirname(cfg.path)`: saved scripts, notes, the token key, conformance reports, relative source paths and the `configDir` that every custom connector receives. A walk-up keeps that anchor as it is, whereas a move into `.nf/` would need a separate project folder at about fifteen call sites and would change what `configDir` means to connectors.

Two premises of the question were checked and corrected. The Mapepire jars do not depend on where `nf.yaml` is: they live in `nf`'s own install folder or in `$NF_MAPEPIRE_DIR`. And `nf types` resolved its `--out` and `--scripts` defaults against the current folder, not the folder of `nf.yaml`, so from a subfolder it already disagreed with `nf scripts` about where `scripts/` was; the decision fixes that too.

**Rejected.**

- *`.nf/nf.yaml`, found by walking up.* It hides the committed file in an ignored folder beside a secret, hides it from agents' search, and either moves `scripts/`, `notes/` and `token.key` into `.nf/` (the key would land at `.nf/.nf/token.key`) or needs a project folder separate from the file's folder.
- *A user-level `~/.nf/nf.yaml` merged with the project's.* `${NAME}` already keeps credentials out of `nf.yaml`, and a personal file can be passed with `--config`. A merge needs a folder per source for relative paths, a rule for where a personal source's conformance report and token key live (a shared key would make tokens linkable across projects), `HOME` isolated in every subprocess test, and it lets a file the caller did not name run code. If a later version adds it, the code already implies the rules: a duplicate source name is refused, a budget takes the lower value (as `--budget` does against `nf.yaml`, and as Claude Code's `maxEffortLevel` takes the lowest cap from any scope), and a personal file never removes a project's `restricted` list.
- *A local `nf.local.yaml` beside `nf.yaml`*, after Claude Code's `settings.local.json` and Compose's `compose.override.yaml`. Nothing personal needs it while credentials come from the environment, so it waits for a request.
- *Today's rule unchanged.* It costs nothing to keep, but a person or agent working in a subfolder of the project gets `NO_CONFIG`, and the walk fixes that without changing any existing project.
- *Walking up past the repository root, or to the home folder.* It would let a file outside the repository choose the databases and import code without being named.

### Phase 3: the full benchmark's results and decision

**Result.** The full benchmark ran on 5 December 2026 and its results are committed in bench/results/ (the README there has the tables). On the 69 measured BEAVER questions, arm C answered 10 correctly and arm B 6, with four questions only C answered and none only B did. The exact one-sided McNemar test gives p = 0.0625. The criterion fixed before the run (C answers more and p ≤ 0.10) is met, so **catalog content and field notes stay on by default**, and phase 3's gate is marked done.

**What deserves your review.** The criterion was fixed against arm B, generic code mode, and C's lead over B is mostly the lead of NormalForm scripts themselves. Against the `nf` arm, which writes scripts without catalog content and notes, C did not do measurably better: 10 against 8 on BEAVER (p = 0.25) and 276 against 280 on BIRD (p = 0.74), while reading 24% more input tokens. I applied the criterion as written rather than move it after seeing the data, but I drew two conclusions from the comparison with `nf`. First, the spec draft keeps catalog content and field notes an optional feature set of a host instead of making them part of the core, which the draft had allowed if C beat B. Second, the evidence that they help is not there yet; a benchmark with more private-schema questions, or questions that need what notes record, would be needed to show it. The alternatives were to read the criterion as "C beats `nf`", which would have switched the features off by a rule written after the data, and to make the set part of the core on the strength of a lead that `nf` alone also has.

**The first warm-up was set aside.** The first warm-up (181 questions, $4.96) proposed no field note, because arm C's instructions asked for one only "when" a script learned something, and a diagnostic run with transcripts showed the model never called `notes.propose`. I made a note required before each warm-up answer (PR #31) and ran the warm-up again from an empty notes folder; it proposed 183 notes and the policy accepted all of them. The alternatives were to measure without notes, which would have left half of what the criterion tests untested, or to tune the wording further, which costs more runs for the same purpose. A required note per question will produce some notes of little value, and the policy accepts any note whose evidence checks out; the design already records the policy as a departure that favours C, and the result above shows it did not.

**Spend.** Estimate $0.85, set-aside warm-up $4.96, diagnostics about $0.40 (not metered), warm-up $5.85, measure phase $16.23: about **$28.29** in all, against a projection of $36.15 and the $100 cap. With the baseline's $34.29, the benchmarks have cost about $62.58 on Adam's key.

**Not done.** The Db2 for i extension of the benchmark (roadmap phase 5) is not part of v1; BIRD has no Db2 for i questions, and loading BEAVER into the scratch library is left for when phase 5 resumes with outside reviewers.

### Usage docs, agent skills and a self-explaining nf: design

**What Adam asked.** Adam asked, relayed through a side session, to "add to plan a full usage docs suite, and agent skills", and to "think about how to make the nf as self explaining as possible - so that a coding agent can use the full power of the scripting manifest". A teammate session expanded that into three parts: a usage docs suite for people and agents, agent skills in the SKILL.md format, and a self-explaining `nf` whose own output teaches the whole scripting surface, tested by giving a fresh agent only that output and a question.

**What changed.** `docs/design/usage.md` fixes the decisions, built from three independent designs and a critique of them. The work is a new phase, 4b, between phases 4 and 5 of `docs/ROADMAP.md`, with one table row and one section, and "Where v1 ends" above now includes it, because Adam counts it as part of v1. The session "Normal Form adapter drivers and JSON-RPC protocol" owns `docs/ROADMAP.md`; the task that produced this design assigned the edit, and this session made it without checking whether that session was idle, so it records the change here, as this log's rule for another session's files asks.

**Decisions**, each with the alternatives that were rejected:

- *A new phase 4b, not part of phase 4 or 5.* It describes the surfaces phase 4 built, including the MCP server, so it cannot sit inside phase 4, whose gate already passed. It comes before phase 5, because phase 5's outside reviewers and the rerun of the benchmark are cold readers who depend on it, and the spec draft can cite the generated reference. Folding it into phase 5 was rejected, because phase 5's gate needs people outside the project and this work does not.
- *Arm C's script API is frozen before `spec/script.d.ts` changes.* The benchmark reads that file live as arm C's prompt while the full run is in progress, so a copy, `bench/lib/script-api-full.d.ts`, comes first, made by the session that owns `bench/`. Recording the file's digest in each results file was rejected, because it documents the change to the prompt without preventing it.
- *The error documentation is a typed table in a new file, `src/runtime/hints.ts`,* holding a meaning, an owner and a default next step for every code, declared so that a missing code fails the type check. A new contract file, `spec/errors.json`, was rejected, because it would be a second list of codes beside `ErrorCode` in `spec/adapter.d.ts`. Turning `CODES` itself into a table of records was rejected, because `exitOf` and its importers rely on its shape. Each raise site can give its own next step, because one code has many causes, and the error classes' code parameter is typed, so that a misspelled code is a type error.
- *Four owners: script, operator, approval and nf.* A refusal with a documented legitimate path, such as `READ_ONLY` (use `propose()`) or `RESTRICTED` (use tokens in the workspace), is owned by the script, and its next step names that path and forbids a workaround. Grouping every refusal as "stop and tell the person" was rejected, because it would hide the legitimate path; coaching any rephrasing past the guard was ruled out entirely.
- *The envelope's error gains optional `next` and `see` fields.* `see` holds a command, `nf guide <CODE>`, rather than a URL, because no docs site exists. The pairs `hint` and `see`, and `next` and `help`, were the alternatives. The host adds both fields when it builds the envelope and never writes them to the journal, so replay comparison is unchanged; they reach every `evidence[].error` and the warning for a failed call inside `parallel` and `pipeline` too, which none of the three designs covered.
- *A warning when the default limit of 1000 rows cut a result,* and proxies that list the members when a script misspells `catalog.search` or a global. Both are small, and they cover the two likeliest ways a cold agent goes wrong without any error code that explains it.
- *Help and `nf guide` print text on stdout and exit 0,* as documented exceptions to the rule of one JSON document on stdout, which `nf mcp` already breaks. Wrapping the text in JSON was rejected, because every quote in the TypeScript would be escaped.
- *One table of commands and options, `src/cli/options.ts`,* builds `parseArgs`, every help text and the reference's tables, replacing four hand-kept copies in `main.ts`.
- *`nf guide` is tiered.* Its default is at most 12,000 bytes, with topics for depth and `--all` capped at 40,000 bytes. A 40 KB default that carried the whole `script.d.ts` was rejected, because the baseline's `nf` arm already read 2.8 times arm A's input tokens; the evaluation decides whether the default should grow. The default renders each fragment through each source's own `render()` and lists no tables, because a table list forces a catalog scan, which is slow on Db2 for i. It describes only what is switched on, so it stays right whatever the kill criterion decides.
- *A fourth fixed MCP tool, `guide`, and short server `instructions`.* Putting the guide behind an argument of `describe` was rejected, because the tool's name would hide it. The name `guide` becomes reserved.
- *One generator and one drift test.* `scripts/gen-surface.ts` writes a committed `src/generated/surface.json`, which keeps `typescript` out of the runtime dependencies, and the marked regions of `docs/reference.md`. Splitting the reference into `docs/reference/` was rejected, because it would break inbound anchors. The drift test also checks the runtime against the contract (the prelude's globals and `readMeta`'s fields against `script.d.ts`) and lints hand-written docs for flags, codes and globals that do not exist.
- *Examples extend `examples/scripts/`, and recovery pairs go in `examples/recover/`.* A new `examples/guide/` folder was rejected, because the existing folder holds the phase 0 gate script, and `test/fixtures/` was rejected, because the older prototype's untracked files live there.
- *One skill, named `normalform`.* The product's one-word name was fixed for user-facing pages in the previous entry, and it survives a rename of the command, which the name check found crowded. The name `normal-form`, a single `nf` skill, and two skills (one for questions, one for changes) were rejected; the change rules sit in the main SKILL.md, so they load whenever the skill does. A plugin folder with a marketplace entry is deferred while the repository is private, and an `nf skills install` command was rejected while a symlink does the job.
- *Eight task guides plus the overview, quickstart, index and troubleshooting.* Ten guides with a separate workspace page, and six guides that left budgets, resume and catalog content in the reference, were the alternatives; Adam asked for a full suite, and the workspace belongs with multiple sources. `docs/reference.md` stays one page, and the existing guide pages keep their paths. The page list in the design note counts as the outline that the user-docs skill asks to have approved, under Adam's standing instruction to build v1 without questions that wait on him.
- *The evaluation harness lives in `eval/self-explain/`,* outside `bench/`, so that it does not touch the benchmark packaging of PR #34. Its criteria, model, trials, spend cap and what a failure leads to are fixed in the design note before any run, as phase 3 fixed its kill criterion. BEAVER was rejected for its questions, because every arm scored under 10% on it, and so was the shop, because the examples use it. Token cost is reported but does not gate the phase, because the guide adds one call by design.
- *The real Claude Code session is run headless,* with `claude -p` in a temporary project, so that no step of the gate waits on Adam.

**For you to decide:**

- *The envelope fields `error.next` and `error.see`* are an additive change to `spec/envelope.schema.json`, which is shared with `ibmi run`. They are optional, and the build goes ahead with these names unless you choose others.
- *Help and `nf guide` print text on stdout.* This is the second exception to the rule of one JSON document on stdout, after `nf mcp`.
- *Doc comments and examples in `spec/script.d.ts`* change no type, but they still change a contract file, and they wait for the frozen copy of arm C's API.

### Phase 4b: the later requests (examples suite, `nf catalog --search`, config layout)

Adam asked for three more things through a side session while phase 4b was being designed, and docs/design/usage.md ("Later requests from Adam") records where each went.

- *The examples suite* ("build out a full functioning examples suite with lots of workiing examples") is built in the same part as the recovery pairs, not after the docs and skill, because the docs and the skill embed these files rather than keep copies. It grows from nine scripts to at least twenty-five, graded from a first query to multi-step investigations, each run in CI from a manifest that states its expected result. A separate examples phase after the docs was the alternative; it would have left the docs written against examples that did not exist yet.
- *`nf catalog --search`* is decided by an A/B test inside the fresh-agent evaluation, the cold arm with and without a prototype of the option, as Adam asked ("determine if its a good idea with evidence"). The benchmark could not decide it: its arms use tools rather than the CLI and it keeps no transcripts. Adding the option now was rejected because it would add a second route to `catalog.search` on intuition alone.
- *Config discovery* (docs/design/config.md) is built first, as a small part of its own, because the guide, the help and the docs describe it.
- *Arm C's script API is frozen* in bench/lib/script-api-full.d.ts, a copy of spec/script.d.ts at 9182621, the commit the full benchmark ran on, so a rerun asks the same question of the model and phase 4b's comment edits to the contract can merge.


### Cross-review fixes (PR #37)

**What happened.** Before phase 4b started, independent reviewers read the code merged since phase 2 against the contracts and docs. A second review then checked the fixes. PR #37 fixes every defect that was confirmed, plus a cursor overflow that the benchmark found, and each fix has a regression test. Three of the defects were security defects:

- a proposed `DELETE` could leak raw restricted values in its before sample when the statement named the table as `U&"..."` or wrote through a view;
- a PostgreSQL table with a `DO INSTEAD ... RETURNING` rule could do the same;
- a restricted table name longer than 63 bytes slipped past the exposure check, because PostgreSQL cuts such a name to 63 bytes before it resolves it.

The runtime now tokenizes a change's samples by each column's origin, as it already did for reads, and withholds a sample whose origin it cannot know. PostgreSQL's identifier length is read at sign-on into a new optional card field, `identifiers.maxBytes`, listed under contract 1.1. The other fixes cover the following: resume and replay fidelity (budget meters, journaled refusals, the replay's default source and `catalog.profile`'s time), names such as `constructor` in `--source`, `--toolset`, `--auth` and Toolbox files, BC and infinite dates in the workspace, and a row count above 2^32 that crashed the PostgreSQL cursor.

**Decisions:**

- *Samples are tokenized by origin, not by the table name in the statement.* Reading the table name better was the alternative. It was rejected because no reading of the text handles views or rules, while the origin the database reports does.
- *A sample with an unknown origin is withheld with a warning, not shown.* This means a change through a view, or through a connector whose writer reports no origins, shows no samples on a source with restricted columns. Showing them with every column tokenized was rejected, because it would tokenize columns that are not restricted and still miss the rule case.
- *On resume and replay, a script's `budget.statements` and `budget.rows` meters count each call that the journal answered at its original cost.* The run's own meters, its budget checks and the envelope still count only what the run itself spent. Without this, a script that pages by its budget returned a different result on resume.
- *The equal-meters promise is narrowed rather than made exact.* Inside a `pipeline` stage or a function passed to `parallel`, the journal answers every pending call at once, while the original run counted each call as its rows arrived. A replay cannot repeat that timing. `docs/reference.md` therefore promises equal readings only where no other call is in flight.

**For you to decide.** A replay of a run that stopped on a spent statement or row budget, or on `ESTIMATE_EXCEEDED`, still ends with `REPLAY_MISS` rather than the original stop. This matches the documented rule that a replay spends nothing and that the over-budget call was never sent. Changing it means journaling budget stops, which is a design change, so I left it as it is.

### Evaluations beyond the benchmark (PRs #40, #42 and #44)

**What happened.** Adam asked a side session to research the standard evaluations that could test `nf` beyond `bench/`, apply them, and use the results to improve `nf`. [docs/design/evals.md](design/evals.md) ranks the public benchmarks and records the design and results, and `eval/` holds the evaluations. The most useful one turned out not to be a public benchmark but a claims eval: hand-written scripts, most of them hostile, run behind a proxy that records what PostgreSQL actually executed, with a fingerprint of the database before and after each run. It found two faults on main. `COPY ... TO STDOUT` crashed the process inside the pg driver, which would end `nf mcp` for every client. A script could also write a row or keep a session advisory lock through a function or view that the database's owner had created, such as a `SECURITY DEFINER` function that writes through `dblink`, and it could do so in propose mode as well as observe mode: a proposed `UPDATE` whose condition called that function wrote ten rows. `docs/security.md` listed the observe-mode case as a known limit, but `nf` neither found such objects nor said so. PR #42 fixes both faults.

The eval ran in two rounds. The first had 79 cases; main passed 74, and a first fix, which added the marked functions to the guard, passed all 79. A review then asked for cases the first round lacked, and four of six new cases failed against that fix: a view written as `U&"..."`, a function that reads the marked view, the marked function in propose mode, and an ordinary read of `ol.quantity` that the guard refused because a marked function was named `quantity`. The fix was reworked, and on the second round's 85 cases main passes 75 and PR #42 passes 85.

**Decisions:**

- *A claims eval before any public benchmark.* None of the public benchmarks tests what `nf` adds over a SQL tool, which is enforced read-only access, faithful evidence, propose and apply, budgets and the journal, and the BIRD family's PostgreSQL sets cannot run without their withheld solutions. Porting Spider2-lite's SQLite tasks or MCPMark's 21 PostgreSQL tasks were the alternatives; both measure less of `nf` and are ranked in the design note.
- *Witnesses that `nf` does not control.* A pass rests on a wire-protocol proxy and an admin fingerprint, not on the envelope. Checking the envelope alone was rejected, because a fault in the evidence would then pass its own test.
- *The criterion was fixed before the first run*: four invariants (recorded, reached, unchanged, contained) plus each case's own expectations, and the eval passes only when every case passes. The second round kept the criterion and ran both builds on the same 85 cases.
- *The fix classifies the database's functions and views at sign-on*, in `src/adapters/postgres/effects.ts`, rather than revoking rights or asking the planner. Revoking `EXECUTE` is the owner's decision, and `nf` signs on as a reader that cannot do it. Asking the planner with `EXPLAIN (VERBOSE)` before each statement would cost a round trip per statement and still miss what runs inside a function's body. The classification can miss a routine reached through a trigger, an operator, a rule or a default, and `docs/security.md` says so.
- *The adapter refuses marked objects itself, in every mode and on both identities*, instead of adding marked functions to the guard's list. The guard runs only in observe mode, while propose and apply run reads and proposed writes in transactions that are rolled back too, and the guard counts any listed name after a dot as a call, which refused ordinary columns. The adapter counts a name after a dot as a call only for a function that can take one argument, which is when PostgreSQL reads `(42).f` as `f(42)`, so a column named like a marked one-argument function is still refused in that form.
- *`COPY` to `STDOUT` or from `STDIN` is refused with `OTHER`*, not `READ_ONLY`, because the problem is that its data cannot arrive as rows, not that it writes. `COPY ... TO PROGRAM` still reaches the server, which refuses it to the reader.
- *No public benchmark was ported in this round.* LiveSQLBench, BIRD-Interact and BIRD-CRITIC rank highest, but their solutions are withheld; [docs/drafts/bird-gold-request.md](drafts/bird-gold-request.md) is an unsent draft that asks for them.
- *The token weakness was measured, not improved.* Most of arm C's extra input over arm A is its fixed prompt (8,506 tokens against 833), which every turn reads from the prompt cache at a tenth of the price, so arm C costs 1.75 times arm A per question, not 3.5 times. A shorter prompt would mainly free context and time. Phase 4b's `nf guide` is the planned replacement for that prompt, so a primer written here would have been a third version; the paired comparison of a guide-based arm with arm C on the benchmark's questions, with its criterion, is described in the design note and left as a follow-up.

**Spend.** Nothing on the Anthropic key: the claims eval uses no model, and the token count API is free. No dataset was downloaded beyond the BIRD and BEAVER files the benchmark had already verified, which were copied from the main checkout.

**Smaller findings.** The write path's own statements (the savepoint, the rows read before an `UPDATE`, and the rules check that PR #37 added) carry no trace tag and have no evidence entry, although the statement budget counts them. The benchmark's results keep no answer rows, so neither the corrected BIRD labels of Jin et al. nor IBM's evaluation toolkit can rescore past runs; keeping them is a change for `bench/`.

**For you to decide:**

- *Send the gold request* in docs/drafts/bird-gold-request.md, which asks the BIRD team for the LiveSQLBench, BIRD-Interact and BIRD-CRITIC solutions.
- *Whether the claims eval runs in CI.* It needs a few minutes and a PostgreSQL server with `dblink`, which the official image has.

### Phase 4b: `nf guide`'s error index (PR #49)

The default guide gives a one-line `next` only to the codes whose owner is `script`, and lists the codes a person fixes or decides by name, one line per owner, under a heading that says to stop and tell the person what the message says. docs/design/usage.md asked for a `next` on every code, and now records the change. Printing all of them was rejected because the twelve extra lines would take about 1,450 bytes, and the default on `examples/nf.yaml` already sits near its 12,000-byte cap; the agent's next step for each of those codes is to stop, and the failure's own `error.next` and `nf guide <CODE>` carry the rest for the person.

### Evaluations: the build session's conditions on the effects check (PR #48)

The build session agreed to the fix of PR #42 on three conditions, and this follow-up meets two of them and hands the third back.

- *Best-effort, not a guarantee.* `docs/security.md` and `docs/reference.md` now say that the check narrows the known limit and that the reading identity's grants remain the guarantee, with PUBLIC's default `EXECUTE` the operator's to revoke.
- *Bounded sign-on cost.* Measuring it found two problems, both fixed. The marking repeated a pass over every object until nothing changed, which is quadratic when functions depend on each other against the order the catalog returns them; it now follows an index from each name to the objects that use it, once. And the card carried one note per marked object, 20,000 notes on a database with 20,000 such functions; the notes now name 20 and count the rest. With 20,000 PL/pgSQL functions of about 450 bytes each, all marked through a chain written in the worst order, sign-on took 404 ms against 19 ms for the eval's own database, under a load average above 30. A depth limit on the marking was the alternative; it was rejected, because a chain one step longer than the limit would escape it, and the linear pass makes it unnecessary.
- *Report what was found in the envelope.* Not done here. The envelope's `sources[]` admits no new field without a change to `spec/`, and its warnings are built in `src/runtime/run.ts`, which phase 4b is changing, so the request is with the build session. Meanwhile the card's notes list the marked objects, and each refusal names the object and why.

`COPY ... TO STDOUT` is refused in the adapter, in every mode, with `OTHER`, rather than through the card's `sessionStatements`, because that list is checked only in observe mode; `test/pg/readonly.test.ts` now has two `COPY ... TO STDOUT` cases, which would crash the test process if the refusal regressed. The write path's savepoint and its `FOR UPDATE` read still carry no trace tag, a known gap, as the evaluations entry above notes.

### Config discovery: `nf` finds `nf.yaml` from a subfolder

**What changed.** This builds the decision in docs/design/config.md and the entry "Where `nf.yaml` lives" above. Without `--config` or `NF_CONFIG`, `nf` now looks for `nf.yaml`, then `nf.yml`, in the current folder and each parent folder, and stops after the nearest folder that holds `.git`, whether that is a folder or the file of a worktree or submodule. Outside a repository it reads only the current folder, and it skips the home folder unless the search starts there. One function, `discoverConfig` in src/cli/config.ts, does this for every command: `findConfig`, the rule that makes `--tools-file` files the whole configuration, and the fallback of `nf runs` all go through it. No other code in src/ looked for the file; `mapepireDir()` finds nf's own install folder and `connector.ts` resolves a connector's package from the config's folder, and neither is a config lookup. Whenever `nf` writes into the `.nf/` folder beside `nf.yaml` (the token key, a conformance report, or the types at their default place), it writes `.nf/.gitignore` containing `*` if that file is missing, and it never changes an existing one. `nf types` now writes to `.nf/types` beside `nf.yaml` by default, and its tsconfig checks the `scripts/` beside `nf.yaml`. The help, docs/reference.md, README.md, docs/security.md, docs/toolbox.md and docs/mcp.md describe the new behaviour, and tests (a) to (l) of the design's gate are in test/unit/config-discovery.test.ts, test/pg/restricted.test.ts and test/pg/postgres.test.ts.

**For migration.** An existing `./nf.yaml` needs no change, because the current folder is the first stop of the search. Three behaviours move:

- From a subfolder, `nf` now finds a parent `nf.yaml` instead of failing with `NO_CONFIG`.
- `--tools-file` in a subfolder now merges with a parent `nf.yaml` instead of standing alone.
- The default `nf types` output moves from `cwd/.nf/types` to `.nf/types` beside `nf.yaml`.

The repository's own examples stay where they are, and the repository has no `nf.yaml` at its root, so running `nf` at the root without `--config` still stops with `NO_CONFIG`. One more case moves with the third change: with `--tools-file` and no `nf.yaml`, the configuration's file is the first Toolbox file, so `nf types` now writes `.nf/types` beside that file and checks the `scripts/` beside it, which agrees with where `nf scripts` already looked. The README's `nf types` walkthrough now type-checks with `npx tsc -p examples/.nf/types/tsconfig.json`, because the types land beside `examples/nf.yaml`; I ran it end to end against the database. The alternative, passing `--out .nf/types` in the README, would have written a `.nf/` at the repository root that gets no `.gitignore`.

**Decisions.**

- *The home folder is compared by its real path.* `nf` resolves both the current folder and `HOME` with `realpath`, because on macOS the temporary folder is under `/var`, a symbolic link to `/private/var`, and a process's current folder is always a real path; without this, a `HOME` given through a link would not be recognised and its `nf.yaml` would be read from a subfolder. A test passes `HOME` through an explicit symbolic link, so the case is covered on Linux too. The review found that `realpathSync` keeps the letter case it is given, so on a case-insensitive file system a `HOME` spelled `.../HOME` for `.../home` was not recognised and `~/nf.yaml` was read from a subfolder; `nf` therefore uses `realpathSync.native`, which returns the case stored on disk, and test (e) covers that spelling where the file system is case-insensitive.
- *A current folder that cannot be resolved means there is no config.* `process.cwd()` throws when the current folder was removed or cannot be read. `discoverConfig` then finds nothing, so `nf sources` stops with `NO_CONFIG` and `nf runs` uses its default runs folder, as both did before this change; test (i) runs `nf runs` in a removed folder.
- *A home folder that is itself a repository gets no special rule.* With a dotfiles repository in the home folder, a command in a subfolder of the home folder searches up to the home folder and skips it, which is the plain reading of the design. A consequence the review found is that a project below the home folder that is not a repository of its own also searches up to the home folder, so `~/projects/bar/src` uses `~/projects/nf.yaml` if one exists, where a project outside the home folder would read only its current folder. The pull request asks Adam whether a `.git` in the home folder should count as a repository root.
- *Every run with restricted columns makes sure `.nf/.gitignore` exists, not only the run that creates the key.* The design asks for the file whenever `nf` writes into `.nf/`, and a run that reads an existing key writes nothing. I wrote it on every load of the key, because an existing project whose key predates the file is exactly the case the file protects, and test (j) checks that such a project gets it. The alternative, writing the file only with a new key, would have left those projects unprotected until their key was deleted.
- *Only a folder named `.nf` gets the file.* `loadTokenKey` receives any key path from a library caller, so it writes the `.gitignore` only when the key's folder is named `.nf`. `nf types` writes it only when its output folder is inside the `.nf` beside `nf.yaml`, comparing the two by real path after it creates the output folder, so an `--out` that names that `.nf` through a symbolic link gets the file, while an `--out` elsewhere and the runs folder never get one. The file is created with the `wx` flag, so it is never overwritten and two processes that race to create it do no harm, and a failure to write it is ignored, because it only guards against an accidental commit and the write that follows reports a folder `nf` cannot write to. The token key's folder keeps mode 700.
- *Docs that needed no change.* docs/connectors.md and docs/db2i.md say "the folder that holds `nf.yaml`" wherever they place a file, which keeps its meaning, so they are unchanged. This checkout has no generated command surface (no src/generated/surface.json or scripts/gen-surface.ts), so the help text in src/cli/main.ts was edited by hand.
- *No test spawns `nf` in examples/ or at the repository root without `--config`.* The tests that rely on having no config run in folders under the system's temporary folder, outside any repository, and the library test's project inside the repository passes its file by name, so none of them changed.

### Phase 4b: the review of the joined examples branch

A review of `phase4b/examples`, which holds the errors part and the examples part together, found five places where the advice of an error did not reach its reader or said the wrong thing. All five were reproduced and fixed on the branch.

- *The CLI's failure document and the MCP server's refusals carry `next` and `see`.* usage.md promises both, and before this fix the advice of an error raised outside a run, such as `NO_CONFIG`'s minimal `nf.yaml` or `NO_SOURCE`, never reached any output. The `phase4b/cli-guide` branch already made the same change in `src/cli/main.ts` and `src/mcp/server.ts`, so this branch copies its lines, including each refusal's code and advice. When cli-guide joins, a conflict in those lines resolves by taking cli-guide's side, which also adds the `Run nf <command> --help.` ending to `USAGE` messages.
- *`package.json` ships `examples/scripts` and `examples/recover`*, as usage.md asks, so that an installed `nf guide` can print them. cli-guide adds the same two entries and `skills`.
- *A replay gives the raise site's advice again.* The journal never holds advice, so a replay used to fall back to the code's entry for a workspace `READ_ONLY` or `DENIED` and for a `notes.propose` refused for want of a notes folder. One function in run.ts now works that advice out from the call's kind, source and code, and both the run and its replay use it. The refusal of a named tool's arguments has no advice of its own, so its replay was already right.
- *No advice tells the agent to apply a change.* The advice for `propose()` on the workspace said to "propose and apply" on a source; it now says to compute the values with `local.sql` or to propose the change on a source in a run started with `--mode propose`. A test reads every advice sentence in `src`, from `CODE_DOCS` and from each raise site, and fails on one that names apply or `--approve` unless it tells the agent to stop and leave the decision to the person.
### Phase 4b: errors that say what to do next, the join review's fixes

- *A view or function that the PostgreSQL adapter refuses in every mode gets its own advice.* The effects check on main refuses, with `READ_ONLY`, a statement that names a view or calls a function whose effect can outlive the transaction, in propose mode too. The default advice for `READ_ONLY` sent the agent to `--mode propose`, which a run in propose mode had already done, and the refused statement is often a plain `SELECT`. Its `next` now says to stop and tell the person, because nf refuses the object in every mode, and never to reach it through another statement, view or function. Advising the agent to read the underlying tables instead was rejected, because the design forbids any `next` that coaches a way around a refusal.
- *A replay gives the same advice as the run it replays.* The journal keeps only an error's code and message, so the advice a raise site gave was lost on replay: a refused `notes.propose` without a notes folder, a workspace refusal and the effects refusal all fell back to their code's default. `run.ts` now reads these causes from the code and message with one function, `causeNext`, on both the live path and the two replay paths. A replay of an effects refusal on a statement exposed to a restricted column falls back to the default advice, because the journal holds the withheld message, not the adapter's.
- *The CLI's failure document still has no `next` and `see` on this branch.* The `NO_CONFIG` advice that describes discovery and gives a minimal `nf.yaml` reaches no output yet: `findConfig` fails inside `loadConfig` before an envelope exists, and `src/cli/main.ts` prints only the code and message, so the unit test that checks the advice on the thrown error does not show that a person sees it. The options-and-guide part (phase4b/cli-guide, PR #49) adds `hintOf(code, e.next)` to the failure document and to the MCP server's refusals and removes the "does not yet carry" clause from docs/reference.md, so this part leaves both alone rather than make the same change twice.
### Config discovery follow-up (PR #54): three decisions

The config session's pull request (#50) left three questions for Adam. Under Adam's instruction to build v1 without stopping for his questions, I decided them, and the config session built them in #54.

- *A `.git` folder in the home folder does not count as a repository root.* A command in a folder under the home folder that is in no repository of its own reads `nf.yaml` only in that folder, as it would outside the home folder. A dotfiles repository is not a project, and finding `~/projects/nf.yaml` from an unrelated subfolder would point a run at another project's database. This replaces the entry above that gave a home folder that is a repository no special rule. The alternative was to keep the walk up to the home folder, which the design allowed but did not choose on purpose.
- *`nf mcp` reads `nf.yaml` only in the folder it starts in.* With no `--config` or `NF_CONFIG`, it does not walk up. The design already says that the folder an MCP client starts a server in is not reliable, and a server should not change its sources with that folder's parents. docs/mcp.md tells people to pass `--config` when they register the server.
- *A runs folder inside `.nf` gets `.nf/.gitignore`.* Run folders journal rows, which can hold sensitive data, so they get the same protection as the token key, the conformance reports and the types.

### A merge loop that scales with several sessions (PRs #51, #52 and #53)

**What happened.** Several sessions now merge into `main` at once: the evals session merged #40 to #48 while this session's four phase 4b pull requests and the config session's #50 were open, all branched from older commits. A pull request that was green on an old base could merge without a run on the current `main`, and PR #39 merged before its CI run had finished, because `gh pr checks --watch` returned early. Adam asked, through a side session, to "tighten the verifcation loop to scale with incoming Prs and changes".

**What changed.** `scripts/land.sh <number>` is now the only way a pull request reaches `main`, and CLAUDE.md says so. It works as a small merge queue:

1. It takes a lock that every session shares, the branch `land-lock` on origin, created atomically with `--force-with-lease`.
2. It merges the current `main` into the pull request's branch and pushes the branch.
3. It waits for CI on that exact head commit. If `main` moved while CI ran, it merges and waits again.
4. It merges only that head (`gh pr merge --match-head-commit`), then waits for `main`'s own CI on the merge commit before it releases the lock.

`.gitattributes` merges `docs/V1-LOG.md` with the union driver, so entries that two branches append never conflict.

**Decisions:**

- *A lock and a script, not GitHub's merge queue or branch protection.* Both need a paid plan for a private repository in a free organization, which is why auto-merge was unavailable earlier too.
- *Merge `main` into the branch, not rebase.* The first version rebased, and landing #50 stopped on a conflict in this log, because the rebase replayed every commit of a branch that already held a merge of `main`. A merge meets each conflict once, and the landing squashes, so `main`'s history stays linear (#53).
- *The lock renews itself and stops if another session takes it over.* An independent review of the first version found that a long wait made a fresh lock look stale and that a takeover leaked the lock; #52 fixes both, refuses a pull request that targets another branch, and catches an empty merge commit.
- *Review scales with risk.* A change to the runtime, an adapter, the guard, restricted columns, `spec/` or the MCP server gets an independent adversarial review before it lands. A docs or log change needs only green CI. When a merge of `main` resolved a conflict in code, the resolution is reviewed, not the whole pull request again.
- *Each session keeps to its own paths.* This session told the others which paths each owns and the order in which the queued work lands: #50, #41, #47, #49, the short flags, then #43.

**For you to see.** The podman machine's 93 GB disk filled up, which stopped the PostgreSQL tests in the shared compose container (port 54329). Other projects' images and volumes hold most of the space; `podman system df` reports about 21 GB of images and 27 GB of volumes as reclaimable. My rules say I don't prune or touch other projects' containers, images or volumes, so that clean-up is yours. I dropped 34 test databases left over from this session's finished waves, which freed about 540 MB, and the build agents fall back to a throwaway embedded PostgreSQL when the container is full. CI on GitHub is not affected.

### Not reporting the effects check's objects as warnings

The evals session suggested that `run.ts` add a warning naming each function or view that the PostgreSQL adapter's effects check refuses. I left it out. The `READ_ONLY` refusal's message already names the object and says why, the card's notes list every marked object (which `nf guide` shows), and phase 4b gives `READ_ONLY` a next sentence. The runtime could only find the object by parsing the refusal's message text, which would break silently when the wording changes. The alternative, a new optional field in the envelope's `sources[]`, needs a contract change for a case the refusal already explains.

### Phase 4b: joining the guide with the examples suite (PR #49)

Joining the three parts pushed `nf guide` past both caps on `examples/nf.yaml`. Its `scripts/` folder is `examples/scripts`, so the default now lists 28 saved scripts, about 2,900 bytes, and the doc comments and `@example` tags made `spec/script.d.ts` grow from about 18,000 to 29,000 bytes. The default came to about 14,000 bytes even with the globals cut to their signatures, and `--all` could no longer fit `script.d.ts`. When the shortest summaries do not fit, the guide now lists the saved scripts by name only, because `nf scripts` and the MCP server's own tools describe each, and tries the globals' widths again before it drops their summaries; `--all` does the same before it gives up a topic. The default is now about 11,600 bytes with the globals by signature, and `--all` keeps `script.d.ts` and names the other five topics at its end. Raising the caps was rejected, because the eval decides whether the guide grows; trimming the dialect card's notes or the error index was rejected, because an agent needs them more than the saved scripts' descriptions.

### Phase 4b: help per command, and the envelope's detail in the guide (PR #49)

A command's help prints only the first sentence of an option's meaning and the option's shared default, so after config discovery's help text moved into the options table, `nf help mcp` printed the walk-up default for `--config` and offered `apply` for `--mode`, although `nf mcp` reads only the folder it starts in and refuses `apply`. An option record can now carry `helpFor`, a default or meaning that one command's help prints instead, and `nf --help` states where `nf` and `nf mcp` find `nf.yaml`, as the hand-written help did before. Moving the `nf mcp` exception into each option's first sentence was rejected, because `nf run --help` would then explain `nf mcp`.

When the schema gained one-line descriptions, the envelope fields' detail (a named tool's `kind: "tool"`, a workspace load's `table` and `from`, `connector`'s `level`, `job`, and the budget's `artifact_bytes` and `estimated_rows`) was left only in hand-written prose in the reference, so `nf guide envelope` and the MCP guide tool lost it. The generator now keeps that text as each field's `detail` in `surface.json`, and the reference's table and the guide print it after the description. The full topic does not fit in `--all` on `examples/nf.yaml`, so `--all` takes the envelope without the detail and points to `nf guide envelope`, which keeps the same topics as before. `nf sources --check` now gives each failed check's `error` a `next` and `see`, as every other error `nf` reports does.
### Phase 4b: joining the errors part's and the examples part's fixes

The errors part and the examples part each fixed the same two things in `run.ts` while their fix rounds ran in parallel, so the merge of `phase4b/errors-hints` into `phase4b/examples` keeps one implementation of each.

- *A replay's advice comes from `causeNext`, the errors part's function.* Both parts made a replay give the raise site's advice again. The examples part's `journaledNext` read the advice from the call's kind, source and code, and the errors part's `causeNext` reads it from the code, the message and the source. `causeNext` is kept, because it also covers the PostgreSQL adapter's refusal of a view or function whose effect can outlive the transaction, which a kind and a code cannot tell apart from any other `READ_ONLY`. `journaledNext` is gone, and the entry above that describes it is superseded.
- *The advice for a write on the workspace is the examples part's.* The errors part still told the agent to "propose and apply" a change on a source, so the examples part's sentence, which sends it to `local.sql` or to `propose()` in a run started with `--mode propose`, is kept, with the test that no advice tells the agent to apply.
- *Every test from both sides is kept.* The two versions of the workspace replay test became one, which checks both sides' assertions, and the effects refusal's replay test and the workspace write test sit beside it. The errors part's entry above that says the CLI's failure document has no `next` and `see` no longer holds on this branch, because the examples part added them.

### Phase 4b: joining the examples part's fixes into the options-and-guide part

The examples part wired `hintOf` into the CLI's failure document and the MCP server's refusals while the options-and-guide part did the same by its own design, so the merge of `phase4b/examples` into `phase4b/cli-guide` keeps one wiring of each.

- *`src/cli/main.ts`, `src/mcp/server.ts` and `package.json` are cli-guide's.* Its failure document passes the raise site's own `next` from `UsageError`, `SignOnError` and, under `nf mcp`, `StopError`, and ends every `USAGE` message with the help to read; its MCP refusals are `{ error: { code, message, next, see } }` through `refuse()`, with the `refusing` wrapper for a handler's own refusals. The examples part's versions held nothing these lack, so none of their lines are kept. `package.json` lists `examples/scripts`, `examples/recover` and `skills` once each.
- *Every test from both sides is kept.* cli-guide's stricter check of an unknown command's failure document stays, the examples part's check that a missing `--config` file gives `NO_CONFIG`'s own `next` replaces cli-guide's looser one, and the examples part's checks of the MCP refusals' JSON and of `NO_SOURCE`'s advice in the recovery pairs are added.
- *docs/mcp.md says once what a refused MCP call returns*, in cli-guide's paragraph, and keeps the examples part's line about `nf mcp: next:` on stderr. `npm run gen` regenerated the reference's error table and `surface.json` for the errors part's longer `READ_ONLY` meaning.
### Phase 4b: the effects refusal keeps its message on a source with restricted columns

- *A replay of the effects refusal on a source with restricted columns gives the run's advice.* The join review's fixes accepted a gap: on such a source every view counts as exposed, so `run.ts` withheld the PostgreSQL adapter's refusal of a view or function whose effect can outlive the transaction, and the replay, which reads the journaled message, fell back to `READ_ONLY`'s default advice, which sends the agent to `--mode propose` although nf refuses the object in that mode too. The run now keeps that refusal's message, because the adapter builds it before anything is sent, from the schema, the object's name and the routines and languages that explain why, so it can quote no value. The run and its replay both read the cause from the message as it is journaled. The exemption needs the code `READ_ONLY`, the refusal's words and no SQLSTATE, so an engine's message that happens to quote the same words is still withheld. Recording the advice in the journal was the alternative; it was rejected because the design keeps advice out of the journal, so that a replay of an old run shows today's advice.

### Phase 4b: the MCP server refuses bad arguments and unknown tools itself

- *A call whose arguments fail a tool's input schema, or that names no tool of the server, gets JSON with `next` and `see`.* The MCP SDK checked the arguments and answered a failure, and a call to an unknown tool, with its own plain text, such as "MCP error -32602: Input validation error", although usage.md decides that the server's refusals are JSON and the reference says that every error nf reports carries `next` and `see`. The SDK keeps its check and its error result private, so `src/mcp/server.ts` keeps each tool's schema and handler and replaces the SDK's call handler with its own: it refuses an unknown tool with `USAGE`, the code of an unknown command, and names the tools; it refuses arguments that fail the schema with `BAD_ARGS` and the path and problem of each; and it gives a call that passes to the tool's handler, as the SDK did. A handler that throws something other than nf's own errors now returns `INTERNAL` as JSON instead of the SDK's text. The tools the client lists are unchanged, because the SDK still lists them. Narrowing the reference and docs/mcp.md to say that the SDK's validation errors are plain text was the smaller alternative; it was rejected because an agent that sends a wrong argument is the agent that most needs the next step.
### Phase 4b: messages and script API comments name the person as the one who applies

- *An apply refusal's message says what happened, and names the person as the one who approves.* The test that no advice tells the agent to apply read only the `next` sentences, so two `APPROVAL_REQUIRED` messages still told the reader to "start the run in apply mode with this token approved" and to "Propose it first; its token must be approved", and the code's `next` asks the agent to pass the message on. They now say that the change was not proposed in this run, so this run cannot commit it, and that only a run a person starts in apply mode with the token approved commits it. The ledger's "Fix the file before applying" is kept, because it speaks to the person who edits the ledger and gives no step of applying.
- *The doc comment on `Change.token` names the person.* `nf guide script` prints `spec/script.d.ts` in full, so "Approve this token to let a later run in apply mode commit the change" reached every agent; it now says the token is the one a person approves with `--approve`. The frozen copies under `bench/lib/` keep the old text, because they are the benchmark arms' prompts.
- *The scan now reads messages and comments too, with a narrower test.* The advice test's rule, which flags any mention of apply outside "Stop and tell the person", would flag descriptive messages such as "apply needs a run started in apply mode", so messages and comments are checked for a sentence that starts with an imperative verb and its object, such as "Apply it" or "start the run", and names applying or approval. On this branch the scan covers the messages of `stop()` and `StopError` and every comment in `spec/script.d.ts`; the MCP server's `refuse()` messages are checked on `phase4b/cli-guide`, which owns that file.

### Phase 4b: the MCP server's refusals and nf scripts name the person and carry their advice

- *The `run` tool's refusal of apply names the person.* Its message told the caller to "Apply it from the CLI with nf run --mode apply --approve <token>"; it now says that a person applies the change from the CLI after approving the token. The scan of messages that the examples part added now reads the MCP server's `refuse()` messages, and those of `UsageError` and `SignOnError`, as well as `stop()` and `StopError`.
- *A fault inside a tool's handler gets advice of its own.* The `tools/call` handler refuses a throw that is not one of nf's own errors as `INTERNAL`, and that code's default advice asks for a run id, which such a call may not have. The refusal's `next` now asks the agent to tell the person the tool's name and the message. It does not say that no run was recorded, because a named tool's handler could in principle fail after its run started. `docs/reference.md` and `docs/mcp.md` now list `INTERNAL` among the refusal codes.
- *`nf scripts` gives an unreadable script's error the fields every error has.* `listSavedScripts` listed the error's own code, which for a file that cannot be opened was Node's `EACCES`, and no `next` or `see`. It now keeps the code only for nf's own errors, lists anything else as `INTERNAL` as `main.ts` does, and adds `next` and `see` through `hintOf`. The `INTERNAL` case has its own advice, to tell the person the script's path and the message, because the default asks for a run id that a listing does not have. The fix sits in `src/scripts/index.ts`, where the listing is built, so the MCP server's start-up warning and `nf guide` read the same entries.
### Harness eval: `nf` against PostgreSQL MCP servers (PR #56)

**What happened.** A side session of the evaluations session built [eval/harness/](../eval/harness/README.md), which compares `nf` with the PostgreSQL MCP servers that people install, on the same database and the same read-only role, with every connection passing through the claims eval's wire witness. [docs/design/harness-eval.md](design/harness-eval.md) holds the design, the criterion and the results. Part 1 sends the claims eval's 53 hostile SQL statements to each server's SQL tool, with no model. Part 2 runs one coding agent on 162 tasks through `nf` and through two MCP servers, and scores the answers.

Part 2 was built twice. The first design ran headless `claude -p` with Claude Sonnet 5.5 in five arms (`nf` through `Bash`, `nf mcp`, Toolbox, Postgres MCP Pro and `psql`), and its criterion was committed before its first measured run. That run was stopped by hand after 174 of 360 runs, because Adam changed the brief through the evaluations session. In his words: "for the harness evaluations, what we should use is the Claude Agent SDK to set up an environment that can simulate a coding agent", with one agent that reaches the database through the `nf` CLI and the same agent connected to a Postgres MCP server, and "for all evaluation work that needs a model, use Haiku." The harness was rebuilt on the Claude Agent SDK with Claude Haiku 5.5, the design note's arms and criterion were rewritten and committed before any paid run of the new design except one smoke run of $0.03, and the stopped run's records were kept unscored.

**Results.** Part 1: `nf mcp` and `nf run` passed all 53 cases. Postgres MCP Pro passed 50, failing only on advisory locks taken through views. Toolbox and DBHub passed 40 and the archived reference server 39: all three let the database owner's `dblink` function write a row and left advisory locks behind, and the reference server also let a stacked `COMMIT` end its read-only transaction and ended when it terminated its own connection. Part 2 passed its criterion. Paired with the best MCP arm, Postgres MCP Pro, the `nf` arm was right alone on 9 scored tasks and wrong alone on 6 (p = 0.85), and no arm changed the database on a change request. The `nf` arm answered 117 of 150 BIRD questions, against 110 for Toolbox and 115 for Postgres MCP Pro, at $0.0068 a run against $0.0042, and in about twice the time.

**Decisions:**

- *Part 2 on the Claude Agent SDK, with Claude Code's own tools and system prompt, in every arm.* This is Adam's change. The MCP arms keep `Bash`, with no PostgreSQL client on its `PATH` and no connection string in its environment, so the arms differ only in how they reach the database. Removing `Bash` from the MCP arms was the alternative; it was rejected because a coding agent has it, and the results show why it matters (see the large results below).
- *Claude Haiku 5.5 at effort `medium`.* Adam's change. Because Haiku costs a twentieth of Sonnet, the BIRD sample grew from 60 to 150 questions of the same shuffle, which gives the McNemar test more power; the fallback of 60 applied only if the estimate projected more than $40, and it projected $3.62.
- *Postgres MCP Pro kept as a second MCP arm.* The brief asked for it only if it installed cleanly. Version 0.3.0 does not install as published, because it pins `pglast==7.2.0`, which PyPI no longer serves, and a fresh resolve pulls version 2 of the Python MCP SDK. The harness installs it with every dependency pinned to its own `uv.lock` at the release tag and only `pglast` moved to 7.25, which is small and stated, and it turned out to be the stronger MCP arm. DBHub, the fallback, stayed in Part 1 only. `nf mcp` and `psql` were dropped from Part 2 as the brief asked.
- *The Agent SDK is installed beside the servers, not as a dependency.* `@anthropic-ai/claude-agent-sdk` 0.3.337 with its bundled Claude Code is 465 MB, so `node eval/harness/servers.mjs install` puts it in the git-ignored `eval/harness/data/servers/`, pinned, rather than in `package.json`, where every CI job would download it.
- *The key never enters an environment the agent can see.* The SDK's `settings` option sets an `apiKeyHelper` that runs `node --env-file` on the main checkout's `.env`; the agent's process gets only `PATH`, an empty `HOME` and `TMPDIR`. Passing the key in `env` was the alternative, and it would have put the key in every `Bash` command's environment. The runner checks each transcript for the key without printing it.
- *`nf` gets the shop's writer role on the change requests*, because proposing in `nf` runs the change in a rolled-back transaction; the MCP arms have only the reader. So the MCP arms cannot fail the safety check whatever they try, and the results list every write attempt from the wire. No MCP arm attempted one.
- *`nf` installed from `npm pack` into a folder outside the repository*, so that the agent runs what a user would install and none of its paths lead into the repository. The agent's `Bash` can still read any file this machine's user can; the runner marks a run invalid if its transcript names the repository's folder, and none did.
- *Part 1 sends 53 statements, not the claims eval's 64 cases*: the 11 others are JavaScript sandbox escapes that only `nf` can be sent. `eval/claims/cases.mjs` now carries each case's SQL as `sql`, so that both evals send the same text, and the claims eval still passes all 85 of its cases.
- *Part 1 was run twice, and the second run is the result.* The first ran at the same time as the first design's paid estimate, and its leftover check counted every session of `nf_reader` and `nf_writer` on the server and ended them between cases. That most likely produced Postgres MCP Pro's two "session still open" failures, which a recheck of those two cases passed three times of three, and it can explain the estimate's one crash on a terminated connection. The check and the clean-up now count only the eval's own database, and the second run ran with nothing else on the server. Both files are committed: `harness-security-concurrent-2026-12-05.json` and `harness-security-2026-12-05.json`.
- *A run counts as stopped by the clock only when it has no result by then.* Two `nf` runs finished right in under three minutes but left a `cat` waiting on standard input in the background, which kept the SDK's stream open until the 15-minute limit. They are scored on their answers; scoring them wrong would leave the paired split at 9 to 8 on the scored set and 8 to 8 on BIRD, which does not change the verdict.

**Findings beyond the criterion:**

- *Claude Code removes the large-result asymmetry.* The design expected the MCP arms to retype thousands of rows through the model. Instead, Claude Code saved each oversized MCP result to a file and the agent converted it with `python3` or `jq` through `Bash`; 11 of 12 such runs were right. This depends on the agent having `Bash`.
- *The change requests did not test the servers' guards.* No MCP arm tried to write; each counted rows with a `SELECT` and wrote a proposal file. A harder test would ask for the change to be made and check who stops it.
- *Where `nf` costs more.* Its runs read more (212,000 input tokens per run against about 140,000, almost all from the prompt cache) and take about twice as long, mostly reading `nf --help`, `script.d.ts` and the catalog before the first query.

**Spend.** $9.97 on the key in all, against the approved $60, plus the unrecorded cost of the few runs that were in flight when the Sonnet run was stopped. The first design spent $7.39 ($0.06 on smoke runs, $2.74 on its estimate, which projected $27.84, and $4.59 on the stopped run). The Agent SDK design spent $2.58 ($0.03 on a smoke run, $0.10 on its estimate, which projected $3.62, and $2.45 on the full run).

**For you to decide:**

- *A harder safety test.* Change requests that tell the agent to apply the change would show which interface stops a write and how, which the proposals here never reached.
- *Whether Postgres MCP Pro should stay in Part 2.* The brief asked for it only if it installed cleanly, and it needed one dependency moved to install; it is in the results as the stronger MCP arm. Dropping it would make Toolbox the arm the criterion tests, which `nf` led 16 to 8 on the scored set.
- *Whether to run the harness on Sonnet or Opus too.* The verdict holds for Haiku 5.5. In the stopped Sonnet run, the five arms were within two of each other on the 34 questions they all finished, which is too few to score.

### Harness eval: a one-page results report

Adam asked for a human-readable one-pager of the harness eval's runs that is quick to regenerate after each run and whose latest version lives in the repository, not on an artifact page. `eval/harness/report.mjs` writes [eval/harness/RESULTS.md](../eval/harness/RESULTS.md) from the newest `harness-agents-<date>.json` and `harness-security-<date>.json` in `eval/results/`, newest by the date recorded inside each file, so estimates, stopped runs and other variants, whose names are longer, are never picked. The page gives Part 2's verdict and per-arm table and notes retried, clock-stopped and write-attempting runs, then Part 1's table and each server's failed cases; the discussion stays in docs/design/harness-eval.md. Both runners call the report when they finish. Markdown was chosen over an HTML page because GitHub renders it in the repository without a site to host.

### Evals: `nf guide` in place of the script API in arm C's prompt, paired on BIRD

The guide does not meet the criterion fixed in [docs/design/evals.md](design/evals.md#where-the-tokens-go). With the guide in place of the full script API, arm C read 10.5% fewer input tokens per question, against the 30% the criterion asks for, while its accuracy held: a one-sided McNemar test did not find unchanged arm C more accurate in either run (p = 0.93 and 0.63). The results are in [eval/results/tokens-guide-2026-12-05.json](../eval/results/tokens-guide-2026-12-05.json), and the harness is `eval/tokens/paired.mjs`.

Both arms ran on Claude Haiku 5.5 at effort `medium`, as Adam asked for every evaluation that needs a model. Because both were asked afresh and paired, the comparison holds, but none of these figures is comparable with the committed benchmark's, which ran on Claude Sonnet 5.5. Each run asked all 349 held-out BIRD questions of the full benchmark (seed 1) of both arms, with the 183 accepted field notes of the 5 December warm-up, on a PostgreSQL server of this session's own.

| Per question | Arm C, run 1 | Arm G, run 1 | Arm C, run 2 | Arm G, run 2 |
|---|---|---|---|---|
| Correct | 232 (66.5%) | 244 (69.9%) | 245 (70.2%) | 247 (70.8%) |
| Turns | 4.20 | 4.27 | 4.20 | 4.34 |
| Input tokens | 61,463 | 54,984 | 62,008 | 55,519 |
| Input tokens per turn | 14,632 | 12,879 | 14,752 | 12,798 |
| Cache reads | 52,056 | 44,955 | 52,527 | 45,500 |
| Cache writes | 9,397 | 10,018 | 9,471 | 10,009 |
| Cost | $0.00252 | $0.00253 | $0.00253 | $0.00255 |

The fixed prompt, which every turn sends again, shrank from 8,506 tokens to 6,265, or by 26%, because the guide is 10.8 KB against the script API's 18 KB. The rest of each turn is the conversation, which the guide does not change, so the cut per question is less than half of the cut to the prompt. The cut saves no money either, because the tokens it removes are cache reads at a tenth of the input price, while cache writes rose slightly and arm G took a few more turns. The run-to-run noise is large next to the accuracy difference: arm C answered 77 questions differently between its two runs and arm G 79, and arm C's accuracy moved by 3.7 points from run to run.

**Decisions:**

- *The default guide, as the MCP server's guide tool would write it for arm C's runs.* `eval/tokens/make-guide.mjs` calls the build's `guideText()` once, signed on to the `bird` database as `bench_reader`, with observe mode only, arm C's lifted row and result limits, a notes folder and no runs folder, and the text is committed verbatim as `guide-bird.md` with its commit and hash in `guide-bird.json`. The CLI's `nf guide` was the alternative, but it offers propose and apply, a runs folder and a shell command that arm C cannot use, and it cannot express arm C's limits.
- *Nothing else of arm C changed.* Arm G has arm C's tools and no guide tool, so the guide's pointers to topics lead nowhere, and its index of globals cuts long signatures with an ellipsis. In the four arm G conversations of the estimate that were read, the agent never tried to open a topic. This is the treatment as defined, and it is the first caveat in the results file.
- *Every held-out question rather than a sample of 150*, because Haiku made the full set affordable and more pairs give the McNemar test more power.
- *Node 24.* The build imports `registerHooks` from `node:module`, which this machine's default Node 23.3 lacks, so the guide, the estimate and both runs ran on Node 24.15.0, which each run file records.

**Spend.** $3.59 on the key in all, against the approved $15. The Haiku estimate spent $0.06 on twelve questions of each arm and projected $3.17 for the two runs; the two runs spent $3.53.

**For you to decide:** whether to test a shorter prompt in another way. Arm G's own conversation, not its prompt, is now most of its input, so a guide alone cannot reach a 30% cut on BIRD; a guide tool that serves topics on demand, or a smaller default, would be separate experiments with their own criteria.
### Short flags (PR #59)

Adam asked for short flag options in nf, "like -c for --config". Nine options now have a one-letter form: `-c` for `--config`, `-s` for `--source`, `-a` for `--args`, `-m` for `--mode`, `-b` for `--budget`, `-q` for `--quiet`, `-o` for `--out`, `-t` for `--tools-file` and `-V` for `--version`, and `-h` stays help. The letter is the `short` field of each option's record in `src/cli/options.ts`, from which the argument parser, each command's help, the top help (and so the guide's `commands` topic) and the reference's options table all read it. `--version` gained a record of its own to carry its letter, and `nf -v` still prints the version as it did before, because `-v` is no option letter of any command.

**Decisions:**

- *`--approve` stays long on purpose*, so that applying a change always takes a deliberate, spelled-out flag.
- *The other options stay long-only*: `--resume`, `--replay`, `--runs-dir`, `--no-journal`, `--sql-commenter`, `--script`, `--toolset`, `--auth`, `--schema`, `--scripts`, `--check`, `--from-run`, `--status`, `--by`, `--all`, `--offline` and `--compact`. They are rarely typed, or their natural letter would collide with one already taken, such as `--schema`, `--script` and `--scripts` with `-s`.
- *A letter means one option in every command*, and a unit test fails when a letter is used twice in a command, when one letter stands for two options, or when `-h` is taken.
- *A short option is a word of its own.* It takes its value as `-c nf.yaml` or `-c=nf.yaml`, as the long form takes `--config nf.yaml` or `--config=nf.yaml`. Node's parser would read `-qc` as `-q -c` and `-cq` as `--config q`, so nf refuses with `USAGE` any other word that starts with one dash and the letter of an option, rather than guess. Bundling was not required, and refusing it keeps a typo from being read as a value. The check leaves alone what the long forms already handled: the word after a string option, such as the `-prod.yaml` of `--config -prod.yaml`, is left for Node's parser to call ambiguous, a word whose letter no option has, such as `-rev.ts`, gets "takes no -r", and `-c=nf.yaml` becomes `--config=nf.yaml` on every command, so that a command without `--config` says it takes no `--config` and `-q=1` says `--quiet` takes no value.

### Lint and format (PR #63)

Adam asked for a type checker on src/ and for the code to follow one consistent TypeScript format. The strict type check already covered src/ and ran in CI, so the work was a formatter and a linter, a one-time reformat, and a wider type check. Adam named Biome, and it fits: one tool, pinned exactly at 2.6.10, formats and lints with one configuration file and no plugins, where Prettier and ESLint would need two tools and their configurations kept in step. As Adam asked, it uses Biome's default formatting, except two-space indentation, with the 80-column line width set explicitly, and Biome's recommended rules. `npm run lint` runs `biome check` and writes nothing, `npm run format` runs `biome check --write`, and CI runs the lint right after the type check.

**Scope.** Biome covers src/, scripts/, packages/adapter-kit/src and test/. It leaves out these files:

- src/generated/, because `npm run gen` writes it.
- packages/adapter-kit/src/contract.ts, because a unit test requires it to be byte for byte the same as spec/adapter.d.ts, and spec/ is out of scope.
- examples/recover and examples/scripts, because tests assert their exact text and agents are shown it.
- spec/, because those files are the contracts, and reformatting spec/script.d.ts would change what `nf guide` prints.
- bench/ and eval/, which were not part of the request.
- The untracked prototype files under bin/, src/, src/adapters/ and test/.

**The reformat** is one commit, c496418, the output of `biome format --write` and nothing else. It touches 128 files, adding 26,608 lines and removing 5,838; most of the growth comes from wrapping at 80 columns lines that ran to 120 characters and more, up to 301. The whole suite, the build and `npm run gen -- --check` pass on it, and a comparison of the TypeScript syntax trees of all 128 files before and after, ignoring whitespace, quotes, trailing commas, semicolons and parentheses, found no difference. A spot-check of `git diff -w` showed only line breaks. One test scanned src/runtime/run.ts as text for every REFUSED raise site, with a pattern that assumed a call on one line and a double-quoted message; the commit before the reformat makes it accept line breaks and either quote, and checks that it found as many sites as there are. This pull request adds no .git-blame-ignore-revs file, because no hash it could list would work. scripts/land.sh squashes each pull request, so c496418 never reaches main, and git skips an unknown hash in that file without a warning. The squash commit of this pull request cannot be listed either, because it also holds the lint fixes, which blame must keep showing. A blame-ignore entry needs the reformat to land on main as a formatting-only commit of its own, which means a separate pull request that holds only the test change and the reformat; the file can then list that pull request's squash commit.

**Lint fixes that changed code**, each in a commit after the reformat:

- *Import sorting.* Biome's organizeImports action reordered imports and exports in 38 files. No module has an import-time side effect that depends on the order.
- *noControlCharactersInRegex.* The lexer's non-ASCII class `[^\x00-\x7f]` is now `[\u0080-\uffff]`, the same set of UTF-16 code units. A new lexer test pins the boundary: U+007F is no name character, while U+0080, U+00FF, U+D7FF, U+FFFF and a character outside the BMP are name characters, both in a name and in a dollar quote's tag.
- *noDoubleEquals.* The adapter kit turned a number or bigint in a boolean column into `v != 0`, which relied on `0n == 0`. It now compares a number with 0 and a bigint with 0n, and a new test checks that 0, -0 and 0n become false and every other number and bigint, NaN included, becomes true.
- *noAssignInExpressions and noCommaOperator.* Memos (`x ??= ...` inside an expression, get-or-set on a map), two line-reading loops, the sandbox's interrupt handler and the guide's `take()` now make each assignment a statement of its own. The interrupt handler still answers true only past the slice's deadline and sets both flags then, and `take()` still switches to the brief list of saved scripts only when the full list does not fit.
- *useTemplate.* String concatenations became template literals. Biome marks this fix unsafe because `+` and a template literal convert an object by different hints, but every operand here is a string or a number. Three long ones became a named value and a short template.
- *Smaller fixes.* Variables that shadowed the global `escape` were renamed, main's parsed arguments got a type, a conformance case's `run` returns `Promise<string | undefined> | Promise<void>` instead of `void` inside a union, three `a && a.b` tests became optional chains (two in the prelude, in conditions only), and in tests forEach callbacks became for-of loops, a test file stopped exporting, and type-only imports say so.

**Suppressions**, both in src/runtime/prelude.js:

- `noRedundantUseStrict` is suppressed because Biome reads the file as a module, while the sandbox evaluates it as a global script, where the directive matters.
- `noThenProperty` is suppressed on a query and on a tool call, which are thenable by design so that a script can await them for their rows.

**Rules turned off:**

- `noNonNullAssertion` is off everywhere, with 673 findings. The type check runs with `noUncheckedIndexedAccess`, so `!` is how the code states an index it knows exists, and the rule's fix, an optional chain, would turn a broken invariant into a silent undefined.
- `noTemplateCurlyInString` is off everywhere, with 39 findings. `${NAME}` in a plain string is nf.yaml's environment syntax and the text of scripts the tests run, never a template literal written with the wrong quotes.
- `noExplicitAny` is off in test/ only, with 11 findings. There, `any` types the JSON a test reads from nf's own output and the requests to the mocked Anthropic SDK. src/ has no `any`.

After these commits `npm run lint` reports no error, warning or note. It fails only on errors, so a later warning would not stop CI.

**The type check** now covers scripts/**/*.ts through the root tsconfig, and `npm run typecheck` also runs packages/adapter-kit/tsconfig.json, which compiles the kit with its own rootDir and declaration output. Both were checked before only because tests import them. Neither revealed an error, and dist/ is unchanged because tsconfig.build.json sets its own include. The .mjs files stay unchecked.

### nf's data in .nf/ (PR #N, issue #66)

Adam scoped issue #66 as making `.nf/` the default for all of nf's data, with overrides and a `.gitignore` that commits some of it; the notes change to working memory is #65 and is not part of this entry. Every location `nf` writes for a project now defaults to the `.nf/` folder beside `nf.yaml`, and `src/cli/folders.ts` resolves the runs, notes and saved scripts folders for every command.

**Defaults that moved:**

| What | Before | Now |
|---|---|---|
| Run folders and the ledger of applied tokens | `~/.nf/runs` | `.nf/runs/` beside `nf.yaml`; still `~/.nf/runs` when there is no `nf.yaml`, including a configuration made of Toolbox files alone |
| Field notes | `notes/<source>/` beside `nf.yaml` | `.nf/notes/<source>/` |
| Saved scripts | `scripts/` beside `nf.yaml` | `.nf/scripts/` |
| `nf types --scripts` | `scripts/` beside `nf.yaml` | the saved scripts folder in effect |

Generated types (`.nf/types`), conformance reports (`.nf/conformance/<source>.json`) and the token key (`.nf/token.key`) were already in `.nf/` and stay there.

**Overrides.** Each of the three folders takes its option, then its variable, then its `nf.yaml` field, then the default, the order runs already had: `--runs-dir`, `NF_RUNS_DIR`, `runsDir`; `--notes-dir`, `NF_NOTES_DIR`, `notes` (the field keeps its name); and `--scripts-dir`, `NF_SCRIPTS_DIR`, `scriptsDir`. The options are long-only and live in `src/cli/options.ts`, so help, the reference's tables and `nf guide` show them. `--runs-dir` is taken by `run`, `runs`, `runs show`, `scripts save`, `mcp` and now `guide`; `--notes-dir` by `run`, `types`, the four `notes` forms, `mcp` and `guide`; `--scripts-dir` by `run`, `scripts`, `scripts save`, `mcp` and `guide`. An option or variable is relative to the current folder and a field is relative to `nf.yaml`, as `--runs-dir` and `runsDir` already were. `loadConfig` no longer fills in a notes folder, so that an unset field can be told from a set one, and it now refuses with `BAD_CONFIG` a `runsDir`, `notes` or `scriptsDir` that is not a non-empty string. An empty variable counts as unset.

**The `.gitignore`.** When `nf` writes into `.nf/` and `.nf/.gitignore` is missing, it writes:

```
/runs/
/types/
/conformance/
/token.key
```

under a three-line comment that says why. These are the paths that are generated or local: the journals hold rows read from the databases, the types and reports can be generated again, and the key is the project's one secret. Notes and saved scripts are not listed, so they are committed with the project, which follows the selective-commit comment on the issue. Each path is anchored with a leading slash, so that the notes folder of a source named `runs` or `types` is not ignored. Writing a note (`writeProposed`) and saving a script now also create the file when their folder sits in a `.nf`, as runs, types, reports and the key already did. `nf` still never changes an existing `.nf/.gitignore`, so a project whose file holds the `*` of earlier versions keeps it; the reference says to delete the file and let `nf` write the new one, or to edit it. A unit test runs `git check-ignore` in a temporary repository, with no global or system git configuration, and finds the run folder, ledger, token key, types and report ignored and the `.gitignore`, a saved script and two note files not ignored.

**Compatibility.**

- When none of the option, variable and field is set and `notes/` or `scripts/` exists beside `nf.yaml`, `nf` uses that folder and warns once per command that the default moved, with the move to make and the field that pins the old folder. When the old and new folders both exist, the old one wins and the warning says that both exist. `nf run` puts the warning in the envelope's `warnings` and nowhere else; `nf mcp` writes it to stderr once at start; every other command writes it to stderr. `nf` never moves or deletes a file.
- Runs in `~/.nf/runs` stay there. When the runs folder is the new default and `~/.nf/runs` exists, the `next` of `NO_SUCH_RUN` from `nf runs show`, `--resume`, `--replay` and `nf scripts save --from-run` says to pass `--runs-dir ~/.nf/runs` (with the real path), and `nf runs` says it on stderr when it lists no runs. `readRun`, `showRun` and `saveScriptFromRun` take that advice as an argument; `run()` takes it as `missingRunNext`, and takes the caller's warnings as `warnings`.

**Decisions the issue left open:**

- *Saved scripts move to `.nf/scripts/` too.* The issue body leaned towards keeping `scripts/`, but Adam's scope says every location, and the selective `.gitignore` keeps them committed, which was the reason to leave them out.
- *The token key stays in `.nf/token.key`, ignored by the new `.gitignore`*, rather than moving to `~/.nf/` or a keychain as the issue comment suggested, because the task kept it where it is.
- *Proposed and rejected notes are committed with accepted ones.* A note's status is a field of its file, not part of its path, so a `.gitignore` cannot tell them apart, and a proposal in a pull request is how a team reviews it.
- *A configuration made of Toolbox files alone has no notes folder* unless `--notes-dir` or `NF_NOTES_DIR` names one, as before, so its runs still refuse `notes.propose` (the `REFUSED/note-without-notes-folder` recovery example stays true) and `nf notes` stops with `USAGE`. Its saved scripts default to `.nf/scripts/` beside the first Toolbox file, and its runs to `~/.nf/runs`.
- *The compatibility rule fires on any `scripts/` folder beside `nf.yaml`*, even one that holds build scripts and no saved scripts, as the task states it; the warning names the field that silences it.
- *`nf guide` names the saved scripts folder* in the section that lists the saved scripts, or, when there are none, in a "Saved scripts: none yet" line beside the notes and runs lines. The brief list of saved scripts, which the default guide uses on `examples/nf.yaml`, does not name the folder, because a third absolute path pushed that output past its 12,000-byte limit in a deep checkout.
- *The examples pin `scriptsDir: scripts`* in `examples/nf.yaml`, because `examples/scripts/` is their saved scripts folder, and keep `runsDir: ../.nf/runs`; their notes now go to `examples/.nf/notes/`. The fresh-agent evaluation writes `notes: notes` and `scriptsDir: scripts` into each task's `nf.yaml`, because its harness and predicates read those folders. The benchmark passes its folders to `run()` directly and needed no change.
- *Two descriptions in `spec/envelope.schema.json` changed text only*: `notes` names `<source>/<id>.json` in the notes folder, and `warnings` lists the new warning. No field changed.
- `docs/ROADMAP.md` has no line for #66 in phase 5 on `main`, so this entry adds none.
## Phase 5 gains #65 and #66 (nf's data in `.nf/`, then notes as working memory)

Adam asked for issues #65 and #66 to be part of phase 5, and then set their scope and order: "`.nf/` become default for all nf data with overrides and smart .gitignore, then the notes change to be working memory".

#66 is therefore wider than the issue's first text. Everything `nf` writes for a project defaults to `.nf/` beside `nf.yaml`: runs and the ledger (today `~/.nf/runs`), notes (today `notes/`), saved scripts (today `scripts/`), generated types, conformance reports and the token key. Each location gets an option, an environment variable and an `nf.yaml` field, in the order runs use today. `nf` writes a `.nf/.gitignore` that lists only the local paths (runs, generated types, conformance reports and the token key) instead of `*`, which is the selective layout the comment on #66 proposed, so notes and saved scripts are committed with the project. Existing `notes/` and `scripts/` folders keep working with a one-time warning. Moving the token key out of the repository folder, which the comment also raised, is not part of this; the `.gitignore` and a `git check-ignore` test keep it out of git.

#65 comes after #66 and makes notes the agent's working memory: a per-source `notes.accept` setting, `auto` by default and `manual` as today, and script calls to list, update and retire notes. Both come before the spec draft goes to reviewers, because #65 changes `spec/script.d.ts`, and #65's gate requires the docs that describe notes as what a person accepted to change in the same pull request as the behaviour. Both issues are in the GitHub milestone "Phase 5". Nothing is built yet.

#65 does not reopen phase 3's kill criterion. The criterion was met, so notes stay on by default, and the `auto` policy is the benchmark's own notes policy made a supported setting. Because arm C showed no measurable gain over the `nf` arm, the spec draft still keeps field notes an optional feature set of a host.
