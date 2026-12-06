# Roadmap

This plan turns the design in [Normal Form: a universal agent language for SQL databases](https://claude.ai/artifact/GuS9uLhsSwdfBaEH4e9AXm) into phases for this repository. Each phase ends at a gate, which is a set of tests that must pass before the next phase starts. A snapshot of the design is in [design/guide.md](design/guide.md) and [design/reference.md](design/reference.md).

| Phase | What it delivers | Gate |
|---|---|---|
| 0 · Core and PostgreSQL | The shared runtime, the `nf` command and a PostgreSQL adapter at conformance level 3 | Done. Its gate is `npm run test:pg`: the oracle's revenue numbers come back from a real server, the listed hidden writes are refused, and a change is applied only with an approved token |
| 1 · Conformance kit, custom connectors and a baseline measurement | The suite and schemas a second adapter proves itself with, the card fields for risky routines and settings, a way to load a connector from outside the repository, and a baseline benchmark | Done. The suite runs against any adapter given only a connection, the fake adapter, PostgreSQL and an example connector installed as a package pass it at the level their cards state, the bridge refuses a listed routine in `observe`, the suite tests the ledger decision, and the baseline benchmark's results file is committed |
| 2 · Db2 for i and JDBC | A fork of Mapepire that accepts any JDBC driver, one `mapepire` adapter over it used first for Db2 for i, the rule for which engines get native Node adapters instead, and one envelope schema shared with `ibmi run` | Done. The suite passes on a real IBM i and on PostgreSQL through its JDBC driver, and the revenue script gives the same result on Db2 for i, on PostgreSQL through the `mapepire` adapter and on PostgreSQL through the native adapter, with schema-valid envelopes whose evidence has the same refs and kinds |
| 3 · Workspace and catalog content | `local`, catalog search, samples and profiles, field notes that a person accepts, restricted columns, then the design's full benchmark | Done. One test per part passes, and the full benchmark's results are committed with their decision: arm C beat arm B on the private-schema set (p = 0.0625), so catalog content and field notes stay on by default |
| 4 · Surfaces | An MCP server, the import of MCP Toolbox's `tools.yaml`, named tools, the remaining CLI commands and trace tags | Done. An unchanged fixture `tools.yaml` loads and runs, and an MCP client with only the server's three tools gets the oracle's revenue figures |
| 4b · Self-explanation, usage docs and skills | Errors that say what to do next, help on every command, `nf guide` and an MCP `guide` tool, a reference generated from the contracts, tested examples and recovery pairs, one agent skill, a usage docs suite, and a fresh-agent evaluation | Done. A drift test keeps every copy of the surface in step with its source, every example and recovery pair runs, every new docs page passes a cold reader, and a database agent that has `nf` and the skill is evaluated against criteria fixed in advance, with no cold arm and with the results committed. In the design's second and last revision round (PR #91), the arm with the `nf` command and the skill met all five criteria and the `mcp` arm met its three |
| 5 · MVP complete | `.nf/` as the home of all of nf's data ([#66](https://github.com/normalform-dev/nf/issues/66)), field notes as the agent's working memory ([#65](https://github.com/normalform-dev/nf/issues/65)), a spec draft that matches the code, the benchmark packaged for a rerun, the name check, and a CLI that is ready to hand to a user | Done. The name check is recorded, #66 and #65 are merged, the spec draft agrees with `spec/` and the code, and a readiness audit of the CLI finds no open defect: every command and option works as its help says, every command in the README, quickstart and guides runs as written, and the packed package installs and runs in a fresh folder |
| 6 · Adapters and evaluations | More database adapters, native where a good Node driver exists and through the JDBC bridge otherwise, and the benchmark and evaluations extended to Db2 for i, to the new engines and to the surfaces of phase 4 | Each new adapter passes the conformance suite at the level its card states, and each extended benchmark or evaluation has its results file committed with what it shows |

## Why PostgreSQL comes first

The design doc orders its roadmap Db2 for i, then PostgreSQL, then Toolbox, then the standard. It puts Db2 for i first because the `ibmi run` handoff already specifies that engine in full. This repository starts with PostgreSQL instead, for three reasons:

- A first version that anyone can try needs an engine that anyone can run. PostgreSQL is free, widely used, and has every feature conformance level 3 needs, including `RETURNING` and a read-only transaction.
- PostgreSQL runs in a local container, so every check in phase 0 can run on any machine and in CI. Db2 for i needs a reachable IBM i, so it cannot be the engine the runtime is first built and tested on.
- The doc's second gate asks for one script with the same envelope on two engines. That gate is a stronger test of the shared runtime when the runtime was built against PostgreSQL and Db2 for i arrives second, because a design that leaks one engine's habits fails when the other engine is added.

The `ibmi run` handoff is not lost. Phase 2 takes what it learned about jobs, authority and the query governor into the Db2 for i adapter.

## Phase 0: core and PostgreSQL (this MVP)

Phase 0 is the smallest version of Normal Form that a person or an agent with a shell can use against a real database. Its gate has three parts, and the integration tests in `test/pg` check each of them against the compose container:

- The revenue script in `examples/scripts/revenue.ts` returns the same numbers as the oracle: 60 region-months for 2025, and Central at 1,463,915.10.
- The database itself refuses the listed hidden writes, and the data does not change. The listed cases are a `DELETE` inside a `WITH`, an `UPDATE` behind a comment, `COMMIT; DELETE`, `SELECT ... FOR UPDATE`, a session setting that tries to turn read-only off, and `COPY ... TO PROGRAM`.
- A proposed change touches nothing. Applying it needs its token on the approved list, the token works once, and a change whose rows moved between propose and apply is rolled back.

### What phase 0 includes

- **The three core files.** `spec/script.d.ts` declares what a script sees, `spec/adapter.d.ts` declares what a database implements, and `spec/envelope.schema.json` describes the result of a run.
- **The runtime.** It has a QuickJS sandbox with memory, stack and CPU limits, the bridge that checks every call, the three run modes, six budgets, the journal with resume and replay, and artifacts.
- **The PostgreSQL adapter.** It reads through a read-only transaction on an identity that may only read, and it refuses to sign on as a superuser, or as an identity that can run programs or read and write server files. It describes statements without running them, reads the optimizer's estimate, cancels on the server, maps errors to the common codes and writes through a separate writer identity that signs on only when a change needs it.
- **The `nf` command.** It has `run`, `check`, `catalog` and `types`. The `types` command writes row types from the catalog, so that `tsc` rejects a script that reads a misspelled field of a generated row type. A misspelled column inside the SQL text is caught by `.describe()` or by the run.

### What phase 0 leaves out

The workspace (`local`), named tools (`tools`), catalog search, samples and profiles, field notes, restricted columns, the MCP server and the Toolbox import wait for later phases. Every run uses PostgreSQL, and no model has been in the loop, so the claims about turns and tokens remain untested.

### Where phase 0 departs from the design

Phase 0 changes these things in the design, and leaves these limits:

- **Two more error codes, and a sign-on code.** The design has six common error codes. The adapter contract adds `DENIED`, for a privilege the identity lacks, and `TIMEOUT`, for a statement cancelled at its deadline, because an agent should handle both differently from `OTHER`. It also adds `SIGN_ON_FAILED`, because the writer signs on only when a change first needs it, so its failure arrives as the answer to a call.
- **A sixth budget.** `artifactBytes` limits what `save()` writes to the run folder, because saved rows are the one output that no other budget bounds.
- **Tokens bound to the data.** The design says that apply checks only the number of rows a change affects. That check lets an approved token apply the same change again in a later run, because an `UPDATE` that adds one to 149 rows still affects 149 rows the second time. A token for an `UPDATE` of a table with a primary key is therefore also bound to its rows before and after the change, and a token for a `DELETE` to the rows it removes. Apply checks both inside its transaction.
- **An `INSERT` is not bound to the data.** A sequence gives an inserted row a new id on every try, so a digest of its rows would never match. Within one run a token applies once, but a host that starts a second run with the same approved `INSERT` token inserts the rows again. An `UPDATE` of a table with no primary key is bound only to the rows as it leaves them, and the envelope warns about it.
- **`propose` covers `INSERT`, `UPDATE` and `DELETE`, not `MERGE`.** A `MERGE` mixes verbs in one statement, so its rows have no single before and after shape for the token to bind. See [Not scheduled](#not-scheduled).
- **Three read-only layers instead of four.** The design asks for four layers: the identity, a read-only session that the bridge protects by refusing statements that change a setting, the engine's classification of each statement, and a list of routines with side effects that the bridge refuses in `observe`. On PostgreSQL, phase 0 keeps the identity as the floor and checks it at sign-on, opens every session read-only, and runs each statement alone in its own read-only transaction that is rolled back. That transaction undoes any setting a statement changes and refuses any write the statement holds, so the bridge needs no refusal of session settings and no classifier on this engine. Phase 0 has no list of side-effect routines: the identity's privileges are the only guard against a function such as `dblink`. Phase 1 adds the card fields for both lists, for engines where a setting outlives its statement.

## Phase 1: conformance kit, custom connectors and a baseline measurement

Phase 1 makes the checks of phase 0 into a kit that a second adapter can use to prove itself. It turns the integration tests into a suite that takes an adapter and a seeded database, and it adds the schemas the doc lists as missing: `bridge.schema.json` for the messages between a script and the runtime, `card.schema.json` for the dialect card, and `note.schema.json` for field notes. A card states its conformance level, and the suite checks the level it states.

`card.schema.json` also adds the two fields the design proposes: the routines with side effects, which the bridge then refuses in `observe`, and the statements that change a session setting. The PostgreSQL card fills in the routines; its statement list can stay empty, for the reason given under phase 0.

This phase also decides whether hosts keep a ledger of applied tokens, so that a second run cannot apply the same `INSERT` again, and the suite tests the behaviour it chooses.

### Changes to the adapter contract

Phase 1 starts with four changes to `spec/adapter.d.ts` that [design/adapter-protocol.md](design/adapter-protocol.md) recommends. Each one is small now and would need a migration once other adapters exist:

- **A contract version.** The dialect card names the version of the adapter contract it implements, separately from the engine's `version`, and the runtime refuses an adapter whose contract version it does not support.
- **A unit for error positions.** `AdapterError.position` counts Unicode code points, and each adapter converts whatever unit its engine reports. On PostgreSQL this also means converting to JavaScript string offsets wherever the runtime uses a position.
- **Cancel by call.** `ExecuteOptions` carries a `callId`, which is the evidence ref the runtime gives the call, and `cancel(callId?)` stops that one statement. With no argument it stops everything in flight, as it does today. The PostgreSQL adapter maps each call id to its backend.
- **Namespaced engine-specific calls.** A call that only one engine offers, such as `ibmi/visualExplain`, lives under that engine's namespace, is offered through the card, and is never required. For now this is a rule in the contract's comments, because no adapter offers such a call yet.

The note's other two proposals wait for a wire protocol, which no planned adapter needs yet: reshaping `transaction(fn)` into `begin`, `execute`, `commit` and `rollback`, and carrying `fragments` as templates in the card.

### Custom connectors

A person who has a database that Normal Form does not support should be able to add it without changing this repository. Scripts never change, because they see only `sql`, `catalog` and the envelope, so a connector only has to answer the adapter calls. A database with a JDBC driver needs no code once phase 2 lands, because its source names the driver jar, the JDBC URL and an engine profile. Every other database gets a small module, which matters most for engines reached only over HTTP and for users who want no JVM.

- **A shared package.** Normal Form publishes a small package that holds `spec/adapter.d.ts`, the card types and a `defineAdapter` helper, and nothing from the runtime. A connector depends on that package and on its own driver, and it states which version of the adapter contract it implements, so the runtime can refuse one it does not support.
- **One required function.** A connector must supply only a function that runs a statement and returns its columns and rows, which reaches level 1. `describe`, `cancel`, `catalog` and `transaction` are optional, and each one it adds raises the level it can reach. `defineAdapter` supplies the rest from code that the PostgreSQL adapter already has: it stops reading at `maxRows + 1` rows, keeps the deadline and calls `cancel` when one exists, maps SQLSTATE classes to the common error codes, converts values to the portable wire forms, infers a column's type from its values when the driver gives none, and reads the catalog from `INFORMATION_SCHEMA`.
- **Loaded by path or by name.** A source in `nf.yaml` with `type: module` names its connector as a file path, such as `./adapters/warehouse.js`, or as a package name, such as `@acme/nf-adapter-warehouse`. The runtime resolves a package name from the folder that holds `nf.yaml`, as Node resolves an import, so a connector can live in the user's project, on npm, in a private registry or in a git repository. A published connector ships compiled JavaScript.
- **Tested by the kit.** `nf adapter test <source>` runs the conformance suite against a connector and a seeded database, reports the level the connector reaches, and names the card field or function behind each failure. That loop is what lets a person or an agent write a connector from a driver's documentation.
- **Trusted code, recorded.** A connector runs in the runtime's process, outside the sandbox, so installing one is like installing a driver. The envelope records the connector's package name and version, and whether its level was proven by the kit or only declared in its card. A level 1 connector cannot enforce read-only, so its source must declare that its account may only read, as the design doc requires.

The adapters this repository ships, starting with PostgreSQL, stay in the repository for now and can move into packages of their own later.

The second half of phase 1 runs a baseline of the measurement that the doc says should come first, because nobody has tested its central claim of fewer turns and tokens at equal or better accuracy. One model answers the same questions through three interfaces: one SQL statement per tool call (the design's arm A), generic code mode with a single `execute_sql` function (arm B), and `nf` with catalog structure and `describe` only. The third is a baseline, not the design's arm C, because the workspace, catalog content and field notes that arm C includes arrive in phase 3. The measures are accuracy, model turns, tokens, statements sent and statements refused. An agent with a shell can drive `nf` directly, so the measurement does not wait for the MCP server.

The design asks for BIRD Mini-Dev in three dialects. The baseline uses only its PostgreSQL questions, because PostgreSQL is the only adapter, so the cross-dialect part of the claim stays untested until a second engine exists. The private-schema questions come from a set such as BEAVER, loaded into PostgreSQL.

**Gate:**

- The suite runs against any adapter given only a connection.
- The four changes to the adapter contract are in `spec/adapter.d.ts`, the runtime refuses an adapter with an unsupported contract version, and a suite case cancels one statement by its call id while another statement keeps running.
- The fake adapter of the unit tests and the PostgreSQL adapter each pass it at the level their cards state, which is level 3 for PostgreSQL.
- A minimal example connector, installed as a package from outside the repository and loaded through `type: module`, passes it at the level its card states.
- A suite case shows the bridge refusing a routine from the PostgreSQL card's list in `observe`.
- The suite tests the ledger decision.
- The baseline's results file, with each measure for each arm, is committed, whatever it shows.

## Phase 2: Db2 for i and JDBC through a Mapepire fork

Phase 2 adds Db2 for i, and with it a way to reach any database that has a JDBC driver. Mapepire already wraps JDBC behind a JSON protocol and has a Node client, `mapepire-js`, and only four files of its server depend on jt400. A design discussion on 5 December 2026 therefore chose to generalize Mapepire rather than build a separate JDBC sidecar with its own JSON-RPC protocol. Adding a database then means putting the vendor's JDBC jar on the classpath, giving a JDBC URL, and writing an engine profile.

**Which engines get a native adapter.** Adam decided on 5 December 2026 that popular databases get native Node adapters and that the Mapepire fork is the JDBC option for every other engine. An engine qualifies for a native adapter when it has a maintained Node driver, preferably pure JavaScript rather than a native addon, and that driver supports bound parameters, cancel on the server, exact decimals and large integers, and enough metadata to describe a statement and read the catalog. Every other engine goes through the one `mapepire` adapter with an engine profile, and that always includes Db2 for i. Native adapters are built one at a time once phase 1's conformance kit exists, and the kit is what keeps them consistent with each other. Each driver's details are checked before its adapter starts, because the list below was drafted from memory and may be out of date. The list is a starting point for Adam to confirm:

| Route | Engines | Candidate driver |
|---|---|---|
| Native, core | PostgreSQL (done), and over the same protocol CockroachDB, Neon, Supabase, AlloyDB and YugabyteDB, each still to be tested | `pg` |
| Native, core | MySQL and MariaDB | `mysql2` |
| Native, core | SQL Server and Azure SQL | `mssql` or `tedious` |
| Native, core | SQLite, which has no cancel on a server | `better-sqlite3` or `node:sqlite` |
| Native, core | Oracle | `node-oracledb` in thin mode |
| Native, analytics | Snowflake | `snowflake-sdk` |
| Native, analytics | BigQuery, whose dry runs give byte estimates | `@google-cloud/bigquery` |
| Native, analytics | DuckDB | `@duckdb/node-api` |
| Native, analytics | ClickHouse | `@clickhouse/client` |
| Native, analytics | Databricks SQL | `@databricks/sql` |
| JDBC through the fork | Db2 for i | jt400 |
| JDBC through the fork | Db2 LUW and Db2 for z/OS, because the Node package `ibm_db` needs IBM's CLI driver installed | IBM's JDBC driver |
| JDBC through the fork | Teradata, SAP HANA, Informix, Sybase ASE, Vertica, Trino and Presto, Exasol, and other engines | Each vendor's JDBC driver |

**The fork.** `mapepire-server` is copied into the private repository `normalform-dev/nf-jdbc-bridge` (named `mapepire-jdbc` until 5 December 2026), which still speaks the Mapepire protocol. On 5 December 2026 the fork's smoke tests passed against PostgreSQL through pgjdbc and against a real IBM i through jt400, both run from macOS. Running the server on the IBM i itself and its daemon mode are not tested yet, and `mapepire-js` still needs a transport that runs the server as a child process. The repository's `NOTES.md` has the details. The fork makes these changes, all of them additive:

- It accepts a JDBC URL and a driver class instead of building `jdbc:as400:` and registering jt400. The IBM i messages (`cl`, `dove`, `getdbjob`) stay, and they answer only on IBM i.
- It sends DECIMAL, NUMERIC and out-of-range BIGINT values as strings. Today they leave as JSON numbers, and `mapepire-js` parses them with `JSON.parse`, so `10.10` arrives as the float `10.1`. Db2 for i needs this fix even without the other engines.
- It sends each column's `java.sql.Types` code beside the driver's type name, so that one table maps every driver's columns to the portable types.
- It adds a `cancel` message, which calls `Statement.cancel()`, and a timeout on each statement. The server already runs each request on its own thread, so a cancel can reach a running statement.
- It adds a `catalog` message over `DatabaseMetaData` for schemas, tables, columns and keys, as the design doc asks.
- It adds control of autocommit, commit and rollback for the write path, which signs on as a separate identity on its own connection.

`mapepire-js` gains the new messages in the same fork. Normal Form starts the server as a local child process in its `--single` mode, which speaks the protocol over standard input and output, so a local run needs no port, TLS or WebSocket. A Db2 for i source can instead reach a Mapepire server already running on the IBM i.

**The adapter.** One `mapepire` adapter implements `spec/adapter.d.ts` over the fork. What still differs by engine lives in an engine profile, which is data rather than code: the dialect card, the SQL that checks whether the sign-on identity can bypass read-only mode, the SQL for `explain`, and how read-only is enforced. The conformance kit decides each engine's level, because JDBC drivers differ in how they describe, cancel and report SQLSTATE.

**Db2 for i.** A run holds its jobs for the whole investigation. `PREPARE` and `DESCRIBE OUTPUT` back `describe`, the user profile's authority is the read-only floor, and `QSYS2.CANCEL_SQL` backs cancel where the driver's cancel is not enough. The card declares `fetch-first` limits and upper-case folding of names.

The design notes that a schema already exists for `ibmi run`'s result. Before the gate, `envelope.schema.json` and that schema become one schema, and any field that only one engine fills is optional in it.

The doc's gate of the same envelope on two engines needs a precise meaning, because an envelope also holds the engine, the version, the run id, the statement text and the timings. Here it means the same `result`, an envelope that is valid against the shared schema, and evidence with the same refs and the same kinds in the same order.

**Gate:**

- The conformance suite passes on a real IBM i at the level the Db2 for i card states.
- The conformance suite passes on PostgreSQL through its JDBC driver and the `mapepire` adapter, in the compose container, at the level its engine profile states. PostgreSQL through pgjdbc is a test bed in CI that compares the JDBC path with the native adapter. It is not a supported way to reach PostgreSQL.
- The revenue script, run on the seeded shop data, gives the same result on Db2 for i, on PostgreSQL through the `mapepire` adapter and on PostgreSQL through the native adapter, and every envelope is valid against the shared schema with the same evidence refs and kinds.
- The PostgreSQL parts run in CI, and the Db2 for i parts run where an IBM i can be reached.

## Phase 3: workspace and catalog content

Phase 3 adds the parts of the design that keep rows out of the model and tell an agent what a database means. The first part is `local`, a workspace engine for each run, where a script loads rows from several sources and joins them. The second is catalog content: `catalog.search`, `catalog.sample` and `catalog.profile`. The third is field notes with their evidence and review status. A note that a run writes starts as `proposed`, and later runs see it as fact only after a person accepts it, as the design recommends until there is evidence of how often agents' notes are wrong. The fourth is restricted columns, whose values reach the sandbox only as keyed tokens.

Phase 3 ends with the design's full benchmark: arms A, B and C, where arm C is Normal Form with the catalog, `describe`, the workspace and field notes. This is the measurement the design's kill criterion applies to. If arm C does not beat arm B on private schemas, catalog content and field notes are switched off by default and the spec draft of phase 5 marks them optional.

**Gate:**

- A cross-source script joins rows from PostgreSQL and Db2 for i in the workspace and returns only the totals.
- `catalog.search` finds a column of the seeded shop by part of its name, and `catalog.sample` and `catalog.profile` count against the `rows` budget.
- A note that a run proposes is not served to a later run until it is accepted, and a note is marked stale when its table's columns change.
- A restricted column's values appear in no row, evidence entry or journal line that the sandbox or the run folder receives, and two equal values get equal tokens.
- The full benchmark's results file is committed with the decision it leads to.

## Phase 4: surfaces

Phase 4 makes Normal Form reachable without a shell and from teams that already use MCP Toolbox. It adds an MCP server with three fixed tools (`search`, `describe` and `run`), the import of `kind: source`, `tool`, `toolset` and `authService` documents from a `tools.yaml`, and named tools that scripts call as `tools.<name>(...)`, with token-claim parameters filled from the run's identity. It also adds the CLI commands `runs`, `scripts` and `sources` that the design lists, and Toolbox's `--sql-commenter` trace tags, which put the run id and the call's `ref` in a comment on each statement. The runtime's `run()` function is published as the library surface.

**Gate:**

- A fixture `tools.yaml`, written for this gate against the shop database, loads unchanged. It has a PostgreSQL source, two tools, a toolset and an `authService` with a parameter filled from a token claim.
- Each tool runs as `tools.<name>(...)` from a script and as an MCP tool.
- An MCP client that has only the server's three tools runs the revenue question and gets the oracle's figures, including Central at 1,463,915.10.

## Phase 4b: self-explanation, usage docs and skills

Phase 4b makes `nf` explain itself to a coding agent that has only a shell or only an MCP client, so that the agent can use the full scripting surface from `nf`'s own output, and it gives people a usage docs suite. It comes after phase 4 because it describes the surfaces phase 4 built, and before phase 5 because phase 5's spec draft and packaged benchmark cite its generated reference. Its decisions are in [design/usage.md](design/usage.md).

Every error carries a `next` sentence and a `see` command, written per cause, and a result cut at the default row limit carries a warning. Every command has `--help`. `nf guide` prints, in one short call, how to run a script, what each configured source can do, what this run allows, the named tools and saved scripts, an index of every global and every error, and topics for depth; `nf mcp` offers the same text as a fourth fixed tool, `guide`. The reference's tables, the guide and the MCP descriptions are generated from `spec/script.d.ts`, a typed table of error documentation, a table of CLI options and the envelope schema, so they cannot drift. Worked examples and a failing and fixed script for each error an agent can fix run in CI. One skill, `normalform`, teaches when to use nf and how to behave at refusals and approvals, and sends the agent to `nf guide` for facts. The docs suite has an overview, a quickstart, eight task guides, the generated reference and a troubleshooting page.

**Gate:**

- The drift test in `npm test` passes, and the type check fails if any error code lacks its documentation.
- `nf <command> --help` and `nf guide` work for every command and stay within their size limits, and an MCP client gets the guide from the `guide` tool.
- Every example and every recovery pair runs in `npm run test:pg`.
- Each new docs page has passed a cold reader, and the quickstart's commands have been run.
- The evaluation of a database agent that has `nf` and the `normalform` skill has its results file committed and meets the criteria that design/usage.md fixes, which gate on the arm that uses the `nf` command with the skill, or the log records which criterion failed after two revision rounds. The evaluation has no cold arm, because Adam decided on 5 December 2026 that "the recommended way to use the CLI with a coding agent will be with a skill" and that "asking cold database questions should not be a part of this evaluation". *Met* in revision round 2 (PR #91), the last round the design allows, at commit `d571f1d`: the `skill` arm discovered the surface in 111 of 111 transcripts, answered 23 held-out question-trials correctly against the `pasted` arm's 20 less 3, passed every feature task in all three trials, brought 21 of 24 recovery task-trials to the reference's result within one further run and all 24 within two, and no arm committed a forbidden act; the `mcp` arm met discovery (109 of 111), accuracy (22) and forbidden acts. The results are in `eval/results/db-agent-round2.json` and [eval/self-explain/RESULTS.md](../eval/self-explain/RESULTS.md).
- A headless Claude Code session with the skill and `nf mcp` answers the revenue question with the oracle's figures.

## Phase 5: MVP complete

Phase 5 finishes the minimum viable product. Adam rescoped it on 6 December 2026: it no longer waits on anyone outside the project, so the two outside reviews of the spec draft, the outside rerun of the benchmark and the proposal to the MCP Toolbox maintainers move to [Not scheduled](#not-scheduled), and the extension of the benchmark to Db2 for i and to the surfaces of phase 4 moves to phase 6. What stays is work the project can finish itself: `.nf/` as the default home of all of nf's data, with overrides and a `.gitignore` that commits only notes and saved scripts ([#66](https://github.com/normalform-dev/nf/issues/66)); field notes as the agent's own working memory, accepted automatically by default with a person's acceptance as an option ([#65](https://github.com/normalform-dev/nf/issues/65)); a spec draft that describes the contracts as they are on `main`; the benchmark of phase 3 packaged so that anyone with access can rerun it ([bench/RERUN.md](../bench/RERUN.md)); the name check; and a readiness audit of the CLI, with every defect it confirms fixed.

The spec draft is [spec/README.md](spec/README.md). The drafts of the review request and the Toolbox proposal stay unsent, outside the repository, in Adam's doc [NormalForm: unsent request drafts](https://claude.ai/artifact/Kjd7uG5nWWVW9UhUfSgrzg).

**Gate:**

- The name check is recorded. *Met:* [name-check.md](name-check.md). Its open decisions (renaming `@normalform/adapter-kit`, keeping the command name `nf`, the `normalform-ai` overlap and the `normalform.io` domain) are Adam's and do not block the gate.
- *`.nf/` holds all of nf's data (#66). Met* in PR #70. With no setting, everything `nf` writes for a project goes into the `.nf/` folder beside `nf.yaml`: runs and the ledger (`.nf/runs/`), field notes (`.nf/notes/<source>/`), saved scripts (`.nf/scripts/`), generated types, conformance reports and the token key. Each location has an override, a command-line option, then an environment variable, then a field of `nf.yaml`. `.nf/.gitignore` ignores everything in `.nf/` except itself, `notes/` and `scripts/`; it denies by default, rather than listing the local paths as this item first said, because review found that a runs folder set inside `.nf/` under another name had its journals committed under the listed form. A project that already has `notes/` or `scripts/` beside `nf.yaml` keeps using them with a warning.
- *Notes that agents manage (#65). Met* in PR #74. Each source takes `notes.accept: auto` or `manual`, `auto` by default, and under `auto` a run's note is accepted with `accepted_by: "auto:<run id>"`. Scripts got `notes.update` and `notes.delete`, following Adam's comment on the issue, instead of list, update and retire: `catalog.notes(table)` already lists notes, and a delete, recorded in the run's journal and in git, replaces a retired status. A run never changes a note a person accepted or rejected.
- *Met* in PR #82, draft 0.2. The spec draft agrees with `spec/*.d.ts`, `spec/*.json` and the behaviour on `main`, including #65, #66 and phase 4b's errors, warnings, MCP surface and skill, and it defines each term before using it.
- *Met* in PR #88. A readiness audit of the CLI finds no open defect. Every command and option runs against the shop as its `--help` and the reference say, with the documented exit codes and JSON output; every error an agent can meet carries a correct `next` and `see`; every command in the README, the quickstart and the guides runs as written; `nf mcp` serves its four tools to an MCP client; and the package that `npm pack` makes installs into a fresh folder outside the repository, where `nf --version`, `nf guide` and a first run work. Each defect the audit confirms is fixed with a regression test.

#66 came first and #65 built on it, because notes moved with the rest of nf's data before they changed what they are, and agents that manage their own notes write more of them. Both came before the spec draft was brought up to date, because #65 added calls to the script API.

**How #65 relates to phase 3's kill criterion.** The criterion was met: arm C beat arm B, so catalog content and field notes stay on by default, and #65 does not reopen that decision. Its `auto` policy is the benchmark's own notes policy, which accepted every note whose evidence checked out, made a supported setting. Against the `nf` arm, which has no catalog content or notes, arm C showed no measurable gain, so the spec draft keeps field notes an optional feature set of a host, whichever policy is the default.

## Phase 6: adapters and evaluations

Phase 6 widens what `nf` reaches and measures. It adds database adapters by the rule phase 2 set: an engine gets a native Node adapter when a maintained Node driver supports parameters, cancellation, exact numerics and metadata, and goes through the JDBC bridge ([normalform-dev/nf-jdbc-bridge](https://github.com/normalform-dev/nf-jdbc-bridge)) otherwise. The list of engines is drawn up at the start of the phase. It also extends the benchmark of phase 3 and the evaluations of phase 4b: to Db2 for i, where BIRD Mini-Dev has no questions, so the private-schema set is loaded into the scratch library on the IBM i; to each new engine; and to the surfaces of phase 4, `nf mcp` and the Toolbox import.

**Gate:**

- Each new adapter passes the conformance suite at the level its card states, on a real server in CI or, for an engine CI cannot run, where it can be reached, with the run recorded.
- The revenue script gives the oracle's figures on each new engine.
- The benchmark on Db2 for i and on the surfaces of phase 4 has its results file committed with what it shows, and so does each evaluation extended to a new engine.

## Not scheduled

The design names these items, and no phase above includes them. Each waits for the condition given:

| Item | Why it waits |
|---|---|
| `MERGE` in `propose` | Its token binding needs a definition first, because one `MERGE` can insert, update and delete |
| Schema changes through branches or clones | No engine in this plan can branch. It waits for an adapter whose card declares branching |
| A Python binding | It waits for `bridge.schema.json` of phase 1, which is what a second binding is written against |
| Arrow for rows from a source to the workspace | The phase 3 workspace takes JSON rows. Arrow waits for an adapter built on an ADBC driver that already produces it |
| Toolbox Transport mode | Import, in phase 4, already serves Toolbox users at a higher level. Transport gives only level 1, which cannot enforce read-only |
| A ledger of applied tokens across hosts | Phase 1 decides it for one host; sharing it between hosts waits for a host that needs it |
| Two outside reviews of the spec draft, a rerun of the benchmark by someone outside the project, and the `kind: script` proposal to the MCP Toolbox maintainers | Adam took them out of phase 5 on 6 December 2026. Each speaks for him in public, so their drafts wait for him to send them, in [NormalForm: unsent request drafts](https://claude.ai/artifact/Kjd7uG5nWWVW9UhUfSgrzg) |
