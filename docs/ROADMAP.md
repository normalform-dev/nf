# Roadmap

This plan turns the design in [Normal Form: a universal agent language for SQL databases](https://claude.ai/artifact/GuS9uLhsSwdfBaEH4e9AXm) into phases for this repository. Each phase ends at a gate, which is a test that must pass before the next phase starts. A snapshot of the design is in [design/guide.md](design/guide.md) and [design/reference.md](design/reference.md).

| Phase | What it delivers | Gate |
|---|---|---|
| 0 · Core and PostgreSQL | The shared runtime, the `nf` command and a PostgreSQL adapter at conformance level 3 | Done. The oracle's revenue numbers come back from a real server, every hidden write is refused, and a change is applied only with an approved token |
| 1 · Conformance kit and first measurement | The suite and schemas a second adapter proves itself with, and the benchmark the doc asks for first | PostgreSQL passes the suite, and the benchmark's result is recorded |
| 2 · Db2 for i | A Db2 for i adapter over Mapepire | The suite passes on a real IBM i, and the revenue script returns the same envelope there as on PostgreSQL |
| 3 · Workspace and catalog content | `local`, then catalog search, samples and profiles, field notes and restricted columns if the benchmark supports them | A cross-source script joins rows from two sources without returning them, and a restricted column never reaches the sandbox |
| 4 · Surfaces | An MCP server, the import of MCP Toolbox's `tools.yaml`, named tools | An unchanged `tools.yaml` runs, and an agent with no shell answers through the MCP server |
| 5 · Standard | The spec draft, the public benchmark, the proposal upstream | Review from outside the project |

## Why PostgreSQL comes first

The design doc orders its roadmap Db2 for i, then PostgreSQL, then Toolbox, then the standard. It puts Db2 for i first because the `ibmi run` handoff already specifies that engine in full. This repository starts with PostgreSQL instead, for three reasons:

- The request for this repository asked for a PostgreSQL MVP.
- PostgreSQL runs in a local container, so every check in phase 0 can run on any machine and in CI. Db2 for i needs a reachable IBM i, so it cannot be the engine the runtime is first built and tested on.
- The doc's second gate asks for one script with the same envelope on two engines. That gate is a stronger test of the shared runtime when the runtime was built against PostgreSQL and Db2 for i arrives second, because a design that leaks one engine's habits fails when the other engine is added.

The `ibmi run` handoff is not lost. Phase 2 takes what it learned about jobs, authority and the query governor into the Db2 for i adapter.

## Phase 0: core and PostgreSQL (this MVP)

Phase 0 is the smallest version of Normal Form that a person or an agent with a shell can use against a real database. Its gate has three parts, and the integration tests in `test/pg` check each of them against the compose container:

- The revenue script in `examples/scripts/revenue.ts` returns the same numbers as the oracle: 60 region-months for 2025, and Central at 1,463,915.10.
- Hidden writes are refused by the database itself, and the data does not change. The cases include a `DELETE` inside a `WITH`, an `UPDATE` behind a comment, `COMMIT; DELETE`, `SELECT ... FOR UPDATE`, a session setting that tries to turn read-only off, and `COPY ... TO PROGRAM`.
- A proposed change touches nothing. Applying it needs its token on the approved list, the token works once, and a change whose rows moved between propose and apply is rolled back.

### What phase 0 includes

- **The three core files.** `spec/script.d.ts` declares what a script sees, `spec/adapter.d.ts` declares what a database implements, and `spec/envelope.schema.json` describes the result of a run.
- **The runtime.** A QuickJS sandbox with memory, stack and CPU limits, the bridge that checks every call, the three run modes, five budgets, the journal with resume and replay, and artifacts.
- **The PostgreSQL adapter.** It reads through a read-only transaction on an identity that may only read, and it refuses to sign on as a superuser, or as an identity that can run programs or read and write server files. It describes statements without running them, reads the optimizer's estimate, cancels on the server, maps errors to the common codes and writes through a separate writer identity.
- **The `nf` command.** It has `run`, `check`, `catalog` and `types`. The `types` command writes row types from the catalog, so that `tsc` rejects a misspelled column before anything is sent.

### What phase 0 leaves out

These parts of the design wait for later phases: the workspace (`local`), named tools (`tools`), catalog search, samples and profiles, field notes, restricted columns, the MCP server and the Toolbox import. Every run uses PostgreSQL, and no model has been in the loop, so the claims about turns and tokens remain untested.

Phase 0 also changes two things in the design and leaves one known limit:

- **Two more error codes.** The design has six common error codes. The adapter contract adds `DENIED`, for a privilege the identity lacks, and `TIMEOUT`, for a statement cancelled at its deadline, because an agent should handle both differently from `OTHER`.
- **Tokens bound to the data.** The design says that apply checks only the number of rows a change affects. That check lets an approved token apply the same change again in a later run, because an `UPDATE` that adds one to 149 rows still affects 149 rows the second time. A token for an `UPDATE` or `DELETE` is therefore also bound to a digest of the rows the statement returns, and apply checks the digest inside its transaction.
- **An `INSERT` is not bound to the data.** A sequence gives an inserted row a new id on every try, so a digest of its rows would never match. Within one run a token applies once, but a host that starts a second run with the same approved `INSERT` token inserts the rows again. Phase 1 decides whether hosts keep a ledger of applied tokens.

## Phase 1: conformance kit and first measurement

Phase 1 makes the checks of phase 0 into a kit that a second adapter can use to prove itself. It turns the integration tests into a suite that takes an adapter and a seeded database, and it adds the schemas the doc lists as missing: `bridge.schema.json` for the messages between a script and the runtime, `card.schema.json` for the dialect card, and `note.schema.json` for field notes. A card states its conformance level, and the suite checks the level it states.

This phase also settles two questions that phase 0 left open, which are whether applied tokens need a ledger and how a host should keep approvals for an `INSERT`.

The second half of phase 1 runs the measurement that the doc says should come first, because nobody has tested its central claim of fewer turns and tokens at equal or better accuracy. One model answers the same questions through three interfaces: one SQL statement per tool call, generic code mode with a single `execute_sql` function, and Normal Form through `nf`. The questions come from the PostgreSQL part of BIRD Mini-Dev and from a set on private schemas such as BEAVER. The measures are accuracy, model turns, tokens, statements sent and statements refused. An agent with a shell can drive `nf` directly, so the measurement does not wait for the MCP server.

**Gate:** the suite runs against any adapter given only a connection, PostgreSQL passes it at level 3, and the benchmark's result is written down, whatever it shows.

## Phase 2: Db2 for i

Phase 2 adds a Db2 for i adapter that connects through Mapepire. A run holds its jobs for the whole investigation. `PREPARE` and `DESCRIBE OUTPUT` back `describe`, the user profile's authority is the read-only floor, and `QSYS2.CANCEL_SQL` backs cancel. The card declares `fetch-first` limits and upper-case folding of names.

**Gate:** the conformance suite passes on a real IBM i, and the revenue script returns the same result and envelope shape on Db2 for i as on PostgreSQL. The gate runs where an IBM i can be reached.

## Phase 3: workspace and catalog content

Phase 3 adds the parts of the design that keep rows out of the model and tell an agent what a database means. Catalog content and field notes start only if the benchmark of phase 1 shows Normal Form beating generic code mode on private schemas, because the doc rests their value on that comparison. The first part is `local`, a workspace engine for each run, where a script loads rows from several sources and joins them. The second is catalog content: `catalog.search`, `catalog.sample` and `catalog.profile`. The third is field notes with their evidence and review status, and restricted columns whose values reach the sandbox only as keyed tokens.

**Gate:** a cross-source script joins rows from PostgreSQL and Db2 for i in the workspace and returns only the totals, and a restricted column never reaches the sandbox.

## Phase 4: surfaces

Phase 4 makes Normal Form reachable without a shell and from teams that already use MCP Toolbox. It adds an MCP server with three fixed tools (`search`, `describe` and `run`), the import of `kind: source`, `tool`, `toolset` and `authService` documents from a `tools.yaml`, and named tools that scripts call as `tools.<name>(...)`, with token-claim parameters filled from the run's identity.

**Gate:** an unchanged `tools.yaml` runs, and an agent that has only the MCP server answers the revenue question.

## Phase 5: standard

Phase 5 publishes the benchmark of phase 1, extended to Db2 for i and to the surfaces of phase 4, so that others can rerun it. It also writes the spec draft from the schemas of phase 1, checks that the names `normalform` and `nf` are free, and proposes `kind: script` to the MCP Toolbox maintainers.

**Gate:** review from outside the project.
