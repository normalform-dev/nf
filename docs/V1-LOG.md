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

### Phase 1: the baseline benchmark's estimate (PR #7)

**What changed.** The harness in `bench/` drives one model through arms A, B and `nf` on BIRD Mini-Dev and BEAVER `dw`. The full run and its results file have not happened yet, so the benchmark part of the phase 1 gate is still open.

**Estimate.** On 2026-12-05, with Claude Sonnet 5.5 at effort `medium`, `node bench/run.mjs --estimate 3 --seed 7` ran three questions per arm on a partial load (seven of BIRD's eleven databases and the `dw` tables under 2 MB). It projected about $38 for a full run of all 621 questions through the three arms: $8.37 for A, $7.79 for B and $22.23 for `nf`. The pull request reports about $0.33 spent on its smoke tests. The estimate was measured before arm A's row cap rose from 1,000 to 10,000 rows and before the review fixes of PR #7, which run each statement of arms A and B in a rolled-back read-only transaction, lift `nf`'s row and result-size budgets in the `nf` arm, and score at most 10,000 rows of an answer in every arm, so a larger estimate comes before the full run.

**Still to do.** The full load needs about 5 GB on the compose container's disk, which had about 495 MB free. The actual spend and `bench/results/baseline-<date>.json` go here and into the repository after the full run, whatever it shows.
