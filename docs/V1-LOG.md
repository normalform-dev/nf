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

### Phase 1: the guard of observe mode

**Decisions.**

- *`DO` is on the PostgreSQL card's `sessionStatements`, against the first draft of phase1.md, which kept the list empty.* A probe showed that `DO $$ BEGIN PERFORM pg_advisory_lock(1); END $$` runs as the reader in the read-only transaction and leaves a session lock after the rollback. The guard skips dollar-quoted strings by design, so without the entry a `DO` block would hide every routine on the list. Leaving the list empty and documenting the bypass was rejected because it makes the guard trivial to avoid, and reading the body was rejected because `EXECUTE` can build a routine's name at run time. phase1.md now says that the list holds `DO`.
- *A listed name after a dot counts as a call, with or without a parenthesis.* A review found that PostgreSQL reads `(777::bigint).pg_advisory_lock` as `pg_advisory_lock(777::bigint)`, which the first guard missed because it looked only for a `(` after the name. Counting only names after `)` was rejected because the same notation can follow other expressions; counting every name after a dot costs only a refusal of a column or table that shares a listed routine's name.
- *The lexer skips only PostgreSQL's white space.* The first lexer used JavaScript's `\s`, which also matches characters such as U+00A0. PostgreSQL reads those as name characters, so `AS <U+00A0>$q$, pg_advisory_lock(1) AS b$q$` hid a real call inside what the lexer took for a dollar-quoted string.
- *`connectby` from tablefunc is on the list.* It pastes its text arguments into a query unquoted, so a subquery given as the table name runs a call that the guard does not see. The first list left it out on the wrong belief that it takes only a table name.
