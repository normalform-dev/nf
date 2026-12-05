# v1 build log

This log records what changed while v1 was built, the decisions taken along the way and why, and anything that failed or is still unverified. Adam asked on 5 December 2026 for v1 to be built without questions that wait on him, so each decision that would have been a question is recorded here with the alternatives. The newest entries are at the bottom.

## Where v1 ends

The roadmap does not say where v1 ends, so this log defines it. **v1 is phases 0 to 4 of [ROADMAP.md](ROADMAP.md), each with its gate passing, plus the parts of phase 5 that need no one outside the project.** That means:

- Phases 0 to 4 are built and merged into `main`, and their gate tests pass in CI, except the Db2 for i parts, which run where an IBM i can be reached.
- The baseline benchmark of phase 1 and the full benchmark of phase 3 are run on Adam's Anthropic key, and their results files are committed whatever they show.
- From phase 5, v1 includes the spec draft, the benchmark packaged so that someone else can rerun it, and the name check.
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

**What changed.** The harness in `bench/` drives one model through arms A, B and `nf` on BIRD Mini-Dev and BEAVER `dw`. The full run and its results file have not happened yet, so the benchmark part of the phase 1 gate is still open.

**Estimate.** On 2026-12-05, with Claude Sonnet 5.5 at effort `medium`, `node bench/run.mjs --estimate 3 --seed 7` ran three questions per arm on a partial load (seven of BIRD's eleven databases and the `dw` tables under 2 MB). It projected about $38 for a full run of all 621 questions through the three arms: $8.37 for A, $7.79 for B and $22.23 for `nf`. The pull request reports about $0.33 spent on its smoke tests. The estimate was measured before arm A's row cap rose from 1,000 to 10,000 rows and before the review fixes of PR #7, which run each statement of arms A and B in a rolled-back read-only transaction, lift `nf`'s row and result-size budgets in the `nf` arm, and score at most 10,000 rows of an answer in every arm, so a larger estimate comes before the full run.

**Still to do.** The full load needs about 5 GB on the compose container's disk, which had about 495 MB free. The actual spend and `bench/results/baseline-<date>.json` go here and into the repository after the full run, whatever it shows.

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
