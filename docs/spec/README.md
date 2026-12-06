# Normal Form: draft specification

**Status: draft 0.2 of 5 December 2026; nobody outside the project has reviewed it yet, and an outside review is not scheduled.** Draft 0.2 brings draft 0.1 in step with the project's code on `main`, and [section 20](#20-changes-since-draft-01) lists what changed. The draft is derived from the six contract files in [spec/](../../spec/), from the behaviour of the reference host on `main`, and from what [docs/reference.md](../reference.md), [docs/security.md](../security.md) and the conformance kit in `src/conformance/` describe. Where those sources leave a question open, the draft takes a position, marks it as a draft proposal and lists it under [open questions](#18-open-questions-for-reviewers). Where they disagree, it follows the code on `main` and lists the disagreement under [inconsistencies found](#19-inconsistencies-found). Each section names the contract file it makes normative, and the files remain the authority on field names and shapes.

**What a reader needs beside this page.** The draft does not repeat everything it relies on. A reviewer needs the six contract files (`spec/script.d.ts`, `spec/adapter.d.ts`, `spec/bridge.schema.json`, `spec/envelope.schema.json`, `spec/card.schema.json` and `spec/note.schema.json`) for field names and shapes, [docs/reference.md](../reference.md) for the meaning of each error code, the budget counting rules, the guard's lexing rules, the reference host's token derivation and the saved-script format, and [docs/security.md](../security.md) for the threat model. Links in this draft point at those files in the project's repository.

## 1. Scope and terms

Normal Form specifies how an AI agent answers a question about SQL databases by writing one TypeScript script, and how a program runs that script safely. A host runs it in a sandbox whose only way out is a bridge, checks every database call there against the run's mode, budgets and guard, and returns one JSON document, the envelope, that holds the answer and the evidence behind it. Each database is reached through an adapter, which implements one engine's half of the contract and describes the engine in a dialect card.

The specification covers the interfaces between these parts and the behaviour a caller can observe. It does not cover a host's configuration file, its command line, or where it stores what it keeps between runs; the last paragraph of this section says what the reference host does.

These terms are used throughout. Each is defined here before any later section relies on it.

| Term | Meaning |
|---|---|
| Script | One TypeScript module with a `meta` export and a default function, written by an agent or a person |
| Host | The program that runs scripts, as the bridge schema names it. `nf` is the reference host, and "the reference host" in this draft always means `nf` as it is on the project's `main` branch |
| Run | One execution of one script by a host, from reading its `meta` to printing its envelope. Each run has an id |
| Run record | What a host keeps of a run after it ends, such as its envelope and journal, so that the run can be listed, resumed or replayed later. The reference host keeps one folder per run; a host may keep none |
| Prelude, bridge | The code a host runs in the sandbox before the script, and the messages through which it talks to the host |
| Source | One database connection that a run may use, under a name the script passes to `source(name)` |
| Adapter | The per-engine code behind a source. A connector is an adapter loaded from outside the host |
| Dialect card | An adapter's description of its engine, as data |
| Portable type | One of the engine-neutral column types that `spec/adapter.d.ts` declares, such as `integer`, `decimal` or `date`, each with one wire form that every adapter converts its values to ([section 9](#9-the-adapter-contract-and-dialect-card)) |
| Envelope | The one JSON document a run produces, with the answer, the error when there is one, and the evidence |
| Evidence entry | One record in the envelope for one call, identified by a ref such as `q3` |
| Artifact, `save()` | A file of rows that a script writes through the global `save(name, rows)` instead of returning the rows, when they are larger than the result may be. The host keeps it with the run record, the envelope lists each artifact, and the `artifactBytes` budget limits their total size ([section 7](#7-budgets)) |
| Trace tag | A comment that a host may add to a statement before it sends it, naming the run and the call, so that the database's own logs can be matched to the evidence |
| Level | How much of the adapter contract an adapter implements, from 1 (query) to 3 (change), as its dialect card states ([section 10](#10-conformance-levels-and-the-kit)) |
| Mode | What a run may do to a database: `observe` (read only), `propose` (try a write and roll it back) or `apply` (commit an approved write) |
| Change token | The identifier, such as `chg_1a2b3c4d5e6f7a8b`, that a `propose` gives a rolled-back write, and that a person approves so that a later run in `apply` mode may commit it. It is unrelated to the tokens of restricted columns ([section 11](#11-restricted-columns)) and to the auth tokens of named tools ([section 14](#14-named-tools-and-toolbox-import)) |
| Reading identity, writer | The database identity the read path signs on as, and the separate identity that `propose` and `apply` use |
| Caller, operator, person | The caller starts a run and sets its mode and its approved tokens. The operator configures the host and its sources. A person is a human, as opposed to an agent: only a person approves a change token, and a field note that a person accepted or rejected is protected from runs. One human may play all three parts |
| Guard | The host's check of a statement's text in `observe` mode, before it is sent ([section 8](#8-the-guard-and-read-only-enforcement)) |
| Budget | A limit on what one run may spend, such as statements sent or rows read ([section 7](#7-budgets)) |
| Journal | A host's record of each call's answer in a run, which lets a later run resume or replay it ([section 5](#5-the-envelope-and-evidence)) |
| Ledger | A host's record, across runs, of which change tokens it has applied ([section 6](#6-modes-change-tokens-and-approval)) |
| Conformance kit | The test suite in `src/conformance/` that an adapter runs to prove its level ([section 10](#10-conformance-levels-and-the-kit)) |
| Workspace, `local.sql` | An in-memory SQL engine that belongs to one run, where a script loads rows from several sources and joins them with `local.sql` statements, so the rows need not pass through the model ([section 12](#12-the-workspace)) |
| Catalog content | Three calls that let a script find and look at tables beyond the catalog's structure: `catalog.search(text)` finds tables, columns and notes by name or text, `catalog.sample(table)` returns a few of a table's rows, and `catalog.profile(table)` measures each of a table's columns, such as its count of nulls and distinct values ([section 13](#13-catalog-content-and-field-notes)) |
| Field note | A short text that a run records about one table or column, with the evidence behind it, for later runs to read ([section 13](#13-catalog-content-and-field-notes)) |
| MCP, MCP client | The Model Context Protocol, through which an AI application (the MCP client) calls the tools of a server |
| MCP Toolbox, named tool | MCP Toolbox for Databases is Google's open-source MCP server for databases, configured by `tools.yaml` files. A named tool is a parameterized statement defined in such a file, which a script calls by name ([section 14](#14-named-tools-and-toolbox-import)) |
| Saved script | A script kept by the host under a name, which an agent can run like a tool ([section 15](#15-the-mcp-surface)) |
| Agent skill | A folder of instructions that a coding agent, such as Claude Code, loads to learn a task; the reference host ships one for itself ([section 16](#16-how-an-agent-learns-a-host)) |

**Where a host keeps its data.** A host keeps several things between runs: the run folders with their journals, the ledger of applied change tokens, field notes and saved scripts. Where it keeps them is the host's choice and is not part of this specification. What is normative is behaviour: a host that keeps run records MUST keep a ledger ([section 6](#6-modes-change-tokens-and-approval)), and a host that offers field notes MUST apply the rules of [section 13](#13-catalog-content-and-field-notes) whatever its store is. The reference host keeps everything it writes for a project in a `.nf/` folder beside its configuration file, `nf.yaml`: run folders and the ledger in `.nf/runs/`, notes as one JSON file per note in `.nf/notes/<source>/`, saved scripts in `.nf/scripts/`, and the key for restricted-column tokens in `.nf/token.key`. It writes a `.nf/.gitignore` that keeps run folders and the key out of version control and lets notes and saved scripts be committed with the project, so a team reviews notes as it reviews code. Each folder can be moved by an option, an environment variable or a field of `nf.yaml`, and a project that still has the `notes/` or `scripts/` folders of earlier versions keeps using them with a warning that the default has moved. All of this is informative.

## 2. Conformance

The key words MUST, MUST NOT, REQUIRED, SHALL, SHALL NOT, SHOULD, SHOULD NOT, RECOMMENDED, NOT RECOMMENDED, MAY and OPTIONAL in this document are to be interpreted as described in BCP 14 ([RFC 2119](https://www.rfc-editor.org/rfc/rfc2119) and [RFC 8174](https://www.rfc-editor.org/rfc/rfc8174)) when, and only when, they appear in all capitals. Text that is not a requirement, such as the reference host's defaults and the lists of one engine's routines, is informative.

This draft defines three conformance targets:

- **A conforming script** satisfies [section 3](#3-the-script-contract) and uses only the globals of `spec/script.d.ts`.
- **A conforming adapter** implements `spec/adapter.d.ts`, supplies a card that is valid against `spec/card.schema.json`, and passes every case of the conformance kit up to the level its card states ([section 10](#10-conformance-levels-and-the-kit)).
- **A conforming host** implements the core: the script contract, the bridge, the envelope, the three modes with approval, the budgets, the guard and the identity checks. It MAY also offer any of five optional feature sets: the workspace ([section 12](#12-the-workspace)), catalog content and field notes ([section 13](#13-catalog-content-and-field-notes)), restricted columns ([section 11](#11-restricted-columns)), named tools with the import of MCP Toolbox files ([section 14](#14-named-tools-and-toolbox-import)), and the MCP surface ([section 15](#15-the-mcp-surface)). A host that offers a feature set MUST implement all of it as specified, and a host that does not MUST refuse the set's calls with `REFUSED` unless its section says otherwise.

The reference host offers all five. Catalog content and field notes stay an optional feature set. The project's full benchmark found that agents with them beat agents that write generic code, which keeps them on by default in the reference host, but not that they beat agents writing NormalForm scripts without them, so section 13 does not make them part of the core. That the reference host now accepts a run's notes automatically by default does not change this: field notes are optional whichever acceptance policy a host uses by default. Making the other four optional is a draft proposal, because `spec/script.d.ts` declares their globals unconditionally. No conformance suite for hosts exists: the kit tests adapters, and it exercises the reference host only through its cases that go through a run.

## 3. The script contract

*Normalizes [spec/script.d.ts](../../spec/script.d.ts).*

A script is one ECMAScript module that imports nothing. It exports `meta`, which satisfies `ScriptMeta`, and a default async function that receives the run's arguments and returns the answer. A host MUST accept TypeScript syntax that can be erased without changing the program, and SHOULD refuse other TypeScript syntax, such as an `enum`, with `SCRIPT_SYNTAX` rather than run it with different meaning.

| `meta` field | Requirement |
|---|---|
| `name`, `description` | Required. `name` is kebab-case |
| `whenToUse`, `phases` | Optional, for agents and progress |
| `args` | A JSON Schema that the host MUST check the arguments against before anything is sent, failing with `BAD_ARGS` |
| `returns` | A JSON Schema that the host MUST check the return value against, failing with `RESULT_INVALID` |
| `sources` | `"one"` (the default) or `"many"`. A host MUST refuse a one-source script in a run with several sources, with `TOO_MANY_SOURCES` |
| `budget` | Limits that can only lower the run's limits, never raise them |

The host reads `meta` as JSON, before any source is connected, with the global `args` set to `{}`, so a `meta` cannot depend on the arguments it checks.

**The sandbox.** A host MUST run the script where it has no network, no file system, no imports, no clock and no randomness: `Date.now()`, `new Date()` without an argument and `Math.random()` MUST throw. A host MUST limit the script's memory, its stack and the CPU time it may use between two awaited calls, and MUST end the run with `SCRIPT_MEMORY_LIMIT`, `SCRIPT_STACK_LIMIT` or `SCRIPT_CPU_LIMIT` when one is reached. The values are not normative; the reference host uses 64 MB, a 64 KB stack and 2 seconds. The return value MUST have a JSON form.

**The globals.** The contract file declares every global and its signature. These rules about them are normative:

- **Values are bound, never pasted.** Every `${value}` in a `sql` template becomes a bound parameter. A name enters a statement's text only through `sql.id(...)`, which always quotes it, after folding a plain name as the engine folds an unquoted one.
- **Four portable fragments.** The adapter renders `sql.id`, `sql.limit`, `sql.bucket` and `sql.decimal` in the engine's dialect.
- **A query is lazy.** A statement is sent only when it is awaited, and `.describe()` and `.explain()` run nothing.
- **Rows are strict.** Rows carry a non-enumerable provenance with their evidence `ref`, columns and `truncated` flag. Reading a column that a row does not have MUST throw, which ends the run with `SCRIPT_UNKNOWN_COLUMN` unless the script catches it. A call returns at most 1,000 rows unless `.opts({ limit })` says otherwise.
- **Failures inside `parallel` and `pipeline`.** A call that fails on the database becomes `null` there, while a refusal, a spent budget and a bug in the script still end the run.
- **Clockless budget.** `budget.seconds` gives only its total, and its `spent()` and `remaining()` MUST throw, because the time spent would be a clock.

## 4. The bridge protocol

*Normalizes [spec/bridge.schema.json](../../spec/bridge.schema.json).*

A second language binding of the script API is written against the bridge. The prelude has two functions into the host, which it MUST remove from the global object before the script runs, so that a script can reach the host only through the globals of section 3.

| Function | Operations | Shape |
|---|---|---|
| `__host(op, json)` | `call`, `save`, `note` | Asynchronous. The prelude passes a JSON text, and the host resolves with a JSON text |
| `__hostSync(op, arg)` | `info`, `budget`, `phase`, `log` | Synchronous. The prelude passes a plain string, and the host returns a JSON text or nothing |

`info` gives the run's sources with their cards, the arguments and the named tools. `budget` gives the meters, without the seconds spent. `phase` and `log` get no answer.

A `call` request has a `kind`: `sql`, `catalog`, `describe`, `explain`, `propose`, `apply`, `load` or `tool`. Each kind has its request definition and answer definition in the schema, and every request carries `options` with the current phase and the script's `label` and `limit`. A statement crosses the bridge as `parts`, an array of text strings, bound values (`{ p }`) and fragments (`{ f, args }`), so the host, not the prelude, renders it in the engine's dialect.

A failed or refused call, save or note answers with `errorAnswer`, whose `error` carries a `code`, a `message` and a boolean `stop`. The prelude MUST throw it into the script as a `StopError` when `stop` is true and as a `CallError` otherwise. A host MUST end the run on a `stop` error even when the script catches the exception. A script cannot choose the run's error code: an error the script throws itself is `SCRIPT_ERROR`, whatever its name.

A host MUST treat every message as untrusted, because the prelude runs inside the sandbox with the script, and refuse a malformed one with the code the schema names for it.

## 5. The envelope and evidence

*Normalizes [spec/envelope.schema.json](../../spec/envelope.schema.json).*

Every run that gets as far as reading `meta` MUST produce one envelope that is valid against the schema, even when the script never started. `ok` is true exactly when the script returned, and the envelope then has `result` and no `error`. It also records the script's hash, the run's id and mode, every source with its level, contract version, reading identity and read-only mechanisms, and the changes, artifacts, warnings and budgets.

**Evidence.** A host MUST add an evidence entry for each call that crosses the bridge as a `call`, and one more for each statement that it issues as a call of its own on a call's behalf, which are each column's statement of a profile and the source query of a workspace load. A sample's statement is recorded as the sample call's own entry, of kind `sql`. A helper statement that the host sends while it serves one call, such as the `EXPLAIN` that checks `estimatedRows` before a `sql` call or the read of an `UPDATE`'s rows by key during `propose`, belongs to that call's entry and gets none of its own, although it still counts against the `statements` budget. Entries are numbered in the order the host gives out refs (`q1`, `q2`, ...), and a call that the guard refused before sending it still gets one, which records the refusal and no rows. A `save` and a notes call are not evidence. An entry has the statement as sent and, when it differs, its `portable` form, which is the same on every engine. A host MUST compute journal keys and change tokens from the portable form, so that they depend on neither trace tags nor dialect.

**After the end.** Once an error ends the run, a host MUST refuse every later call with that error's code, sending nothing and adding no entry, and it builds the envelope only after every call in flight has finished.

**Journal, resume and replay.** A host MAY keep a journal of each call's answer. A resumed run then answers from it each call that succeeded before, marking the entry `cached`, but always runs `propose`, `apply`, `catalog.notes`, `catalog.search` and every workspace (`local.sql`) statement again, because a workspace statement's answer depends on the tables the resumed run loads. A resumed run MAY answer a load's source query from the journal, but MUST copy its rows into the workspace again and charge them to the `rows` budget. A replay sends nothing and ends with `REPLAY_MISS` at a call the journal lacks.

**Error codes.** The error codes are normative as names, as to whether they end the run, and as to the class they belong to. The [reference](../reference.md#error-codes) defines each one. A host with a command line SHOULD exit with the class's code:

| Class (exit) | Codes |
|---|---|
| Script failure (1) | `SCRIPT_ERROR`, `SCRIPT_UNKNOWN_COLUMN`, `SCRIPT_CPU_LIMIT`, `SCRIPT_MEMORY_LIMIT`, `SCRIPT_STACK_LIMIT`, `SCRIPT_BAD_STATEMENT`, `BAD_ARTIFACT_NAME`, `RESULT_INVALID`, `INTERNAL` |
| Usage, before the script starts (2) | `USAGE`, `BAD_SCRIPT`, `SCRIPT_SYNTAX`, `BAD_META`, `BAD_ARGS`, `BAD_CONFIG`, `NO_CONFIG`, `NO_SOURCE`, `TOO_MANY_SOURCES`, `BAD_RUN_ID`, `NO_SUCH_RUN`, `ADAPTER_CONTRACT`, `NOT_SEEDED` |
| Query failure (3) | `UNKNOWN_COLUMN`, `UNKNOWN_TABLE`, `SYNTAX`, `TYPE`, `OTHER`, `TIMEOUT`, which do not end the run, and `REPLAY_MISS`, which does |
| Refusal (4) | `REFUSED`, `READ_ONLY`, `DENIED`, `RESTRICTED` |
| Identity (5) | `SIGN_ON_FAILED`, `IDENTITY_UNSAFE`, `IDENTITY_MAY_WRITE`, `AUTH_REQUIRED` |
| Budget (6) | `BUDGET_EXCEEDED`, `ESTIMATE_EXCEEDED`, `TIME_EXCEEDED` |
| Approval (7) | `APPROVAL_REQUIRED`, `CHANGE_DRIFTED` |

Every code in classes 4 to 7 ends the run. `BAD_ARGS` and `SCRIPT_BAD_STATEMENT` can also arise while the script runs, from a bad call option or argument, and they then end the run, even inside `parallel` and `pipeline` and even when the script catches the exception. The reference host's generated error table says otherwise for these two codes, which [section 19](#19-inconsistencies-found) records.

**The error object.** An envelope's `error` has a `code` and a `message`, and MAY have the `ref` of the call that failed, the line of the script (`at.line`), the engine's `sqlstate`, the `position` in the statement and, for an unknown name, `candidates`. It MAY also have `next`, one or two full sentences that tell the agent what to do next, and `see`, which names where the code is explained in full. The schema makes both optional, so that other producers of an envelope may omit them. The reference host always sets them: `next` comes from the place that raised the error when it knows more, such as the configured sources for a source the run lacks, and otherwise from the code's own advice, and `see` is the command `nf guide <CODE>`. It adds `next` when it builds the envelope and never journals it, so a replay of an earlier run shows today's advice. The bridge's `errorAnswer` carries neither field, so a script that catches an error sees its code and message but not the advice. The reference host also assigns each code an owner, the party who fixes it: the script, the operator, the person who approves changes, or the host itself. An agent stops and tells the person when the owner is not the script. The owners are informative.

**Warnings.** The envelope's `warnings` are plain sentences for the caller, and a run that returns may still carry them. Sections 6, 8 and 11 name the warnings a host MUST give. The reference host also warns when a call that set no row limit was cut at the default limit, so that a result built from it may be incomplete; when a call failed on the database, whether or not the script caught the exception; when a field note already existed, could not be written, was left as it is because a person decided on it while the run ran ([section 13](#13-catalog-content-and-field-notes)), or is not a valid note; when an approved change token was not proposed in the run ([section 6](#6-modes-change-tokens-and-approval)); when the commit of an applied change failed and may have taken effect ([section 6](#6-modes-change-tokens-and-approval), where the ledger's handling of that case is normative); when the run uses a folder kept from before the reference host moved its data into `.nf/`; when an MCP Toolbox file has parts that it skips; and when an auth service's keys were fetched over plain HTTP ([section 14](#14-named-tools-and-toolbox-import)). Apart from the rule about a failed commit, those are informative.

## 6. Modes, change tokens and approval

*Normalizes the `propose` and `apply` declarations in `spec/script.d.ts`, the `proposeAnswer` and `applyAnswer` definitions in `spec/bridge.schema.json`, and `changes` in `spec/envelope.schema.json`.*

The caller sets the mode and the approved tokens, and a host MUST NOT let the script change either. The default mode MUST be `observe`.

| Mode | What a host allows |
|---|---|
| `observe` | Reads only, through the guard of [section 8](#8-the-guard-and-read-only-enforcement). `propose` and `apply` are refused with `REFUSED` |
| `propose` | Reads, and `propose(q)`, which runs a write and rolls it back |
| `apply` | Reads, `propose(q)`, and `apply(change)` for a change whose token the caller approved |

**Propose.** `propose` takes one `INSERT`, `UPDATE` or `DELETE` that starts with its verb and has no `RETURNING` clause of its own. A host MUST run it through the adapter's `transaction` on the writer identity, with `RETURNING <target>.*` added so that the change reports only the target table's rows, then roll the transaction back and return a change whose token is `chg_` and 16 hexadecimal digits, with up to three rows before and after. A source with no writer, which is any source below level 3, refuses `propose` with `REFUSED`. `MERGE` is not covered.

**What a token is bound to.** A token MUST be bound to the name of the source the change runs on, the portable statement, its parameters and the number of rows it touches. A `DELETE` MUST also be bound to the rows it removes, and an `UPDATE` of a table with a primary key to its rows before and after the change, which the host finds by the key values the `UPDATE` leaves. An `INSERT` is bound to nothing more, because a sequence gives new ids on every try. An `UPDATE` of a table without a primary key, or one that leaves a key no row held before, is bound only to its rows after the change, and the envelope MUST carry a warning. The derivation of the token is not normative; the reference host's is in the [reference](../reference.md#propose-and-apply).

**Apply.** A host MUST refuse `apply` with `APPROVAL_REQUIRED`, before it sends anything, when the change was not proposed earlier in the same run on the same source, when the caller did not approve its token, or when an `apply` of the same token has already started in this run, whatever its outcome. Otherwise it runs the change again in a transaction and commits only when the rows match the binding, or rolls back and ends the run with `CHANGE_DRIFTED`.

**An approved token the run never proposed.** When a run in `apply` mode returns, a host SHOULD add one warning for each approved token that no `propose` of the run produced, because nothing was applied for it, and a person who mistyped a token, or approved one whose rows have since changed, would otherwise believe that the change was applied. The warning names the token and says that the person who approved it should check it against the token the propose run gave; it does not guess which of the two causes applies, because the run cannot tell them apart. The run still succeeds. A run that fails carries no such warning, because its error already says what happened, and a run in `observe` or `propose` mode does not use approved tokens. The reference host gives this warning; it is a SHOULD rather than a MUST because the envelope schema's description of `warnings` does not yet list it ([section 19](#19-inconsistencies-found)).

**The ledger.** A host that keeps run records MUST also keep a ledger, so that a token applies once across runs. It records the token as applying before the commit attempt, and as rolled back when the change fails before the commit or as applied when the commit succeeds. When the commit itself fails, or its outcome is unknown, the host MUST leave the token recorded as applying and MUST add a warning to the envelope that the commit may have taken effect, so that a person checks the data before the token can apply again. A host MUST refuse, with `APPROVAL_REQUIRED` and before it sends anything, a token whose latest record is applied, or applying with no outcome, because that change may have committed, and MUST refuse every token with the same code when it cannot read its ledger. Kit case `run.ledger` tests this. A host that keeps no run records keeps no ledger, so it refuses a token only within the run that applied it; the reference host does so when it is given no runs folder. Whether such a host may accept the same approved token in a later run is [open question 18](#18-open-questions-for-reviewers). The reference host keeps the ledger as one file of JSON lines in its runs folder, shared by every run in that folder, and, while its runs folder is the default, also reads the ledger of the folder it used before it moved its data into `.nf/`, so that a token applied before the move is not applied again. The ledger is keyed by the token alone, and the token is not bound to which database the source points at, so two databases with the same data and the same source name give the same token: an apply on one blocks the same change on the other, and a token approved for one is accepted by an apply on the other. Whether the token should be bound to the database's identity is [open question 11](#18-open-questions-for-reviewers).
## 7. Budgets

*Normalizes `ScriptMeta.budget` and the `budget` global in `spec/script.d.ts`, `budgetAnswer` in `spec/bridge.schema.json` and `budget` in `spec/envelope.schema.json`. The counting rules come from the [reference](../reference.md#budgets), because no contract file states them.*

A host MUST enforce six limits and MUST end the run with the code shown when one is spent:

| Key | What it counts | Code | Reference default |
|---|---|---|---|
| `statements` | Every statement sent to a source, a `describe`, `explain` or catalog call included, and one for each `notes.propose` and `notes.update` ([section 13](#13-catalog-content-and-field-notes)) | `BUDGET_EXCEEDED` | 200 |
| `rows` | Rows read by calls, and rows copied into the workspace | `BUDGET_EXCEEDED` | 100,000 |
| `seconds` | The run's wall-clock time. Reaching it cancels the statements in flight on the server | `TIME_EXCEEDED` | 120 |
| `estimatedRows` | The optimizer's estimate of one statement, checked before it runs | `ESTIMATE_EXCEEDED` | None |
| `resultBytes` | The size of the return value as JSON | `BUDGET_EXCEEDED` | 1,000,000 |
| `artifactBytes` | Bytes that `save()` writes across the run | `BUDGET_EXCEEDED` | 100,000,000 |

The defaults are informative. `meta.budget` MUST only lower a limit. A call answered from the journal costs nothing.

**Rows across parallel calls.** Each call MUST hold the most rows it may return while it runs, so that calls running at once cannot read past the budget together, and a call that finds too little left MUST wait for the others before it decides. A cut by the call's own limit sets `truncated`, while a cut by the rows budget ends the run.

**Deadlines.** Each statement gets the time left as its deadline, and the adapter cancels it there with `TIMEOUT`. If it is still running shortly after, the host cancels that call alone through `cancel(callId)`.

## 8. The guard and read-only enforcement

*Normalizes `guard` and `features.readOnly` in `spec/card.schema.json`, `Identity` in `spec/adapter.d.ts`, and `sources[].read_only` and `sources[].identity` in `spec/envelope.schema.json`. The lexing rules come from the [reference](../reference.md#the-guard-of-observe-mode), and the threat model from [docs/security.md](../security.md#what-protects-a-run).*

Read-only rests on layers, and a host MUST NOT treat any layer above the identity as the boundary.

1. **The reading identity is the floor.** At sign-on a host MUST refuse, with `IDENTITY_UNSAFE`, an identity that is not `safe`, which means it can bypass the engine's read-only mode, unless the operator allowed an unsafe identity for that source, and every envelope then MUST carry a warning that names the identity's reasons. It MUST refuse an identity that has `canWrite` set with `IDENTITY_MAY_WRITE`, unless the operator allowed a writable reader, and every envelope then MUST carry a warning. A level 1 adapter cannot make its engine refuse a write, so a host MUST refuse its source unless the operator has stated that the account may only read.
2. **The engine refuses writes on the read path.** At level 2 and above, the adapter's `execute` runs each statement where the engine itself refuses a write, by a read-only connection or a read-only transaction, as `features.readOnly` states. The envelope's `read_only` lists the mechanisms that applied.
3. **The guard of observe mode.** In `observe`, a host MUST read each `sql` statement's text before sending it. When the statement calls a routine on the card's `guard.sideEffectRoutines`, or begins with a statement on `guard.sessionStatements`, the host MUST refuse it with `READ_ONLY` and record the refusal as the call's evidence. While it reads, it MUST skip string literals, including an engine's other forms of string such as PostgreSQL's dollar-quoted strings, and comments, and MUST treat white space and name characters as the engine does, because any difference lets a call hide. It MUST NOT skip quoted names: a quoted name that matches a listed routine exactly counts as a call of it, because an engine runs `"pg_try_advisory_lock"(1)` as it runs the unquoted call. Names match as the card schema defines.

The guard reads only text, so it cannot see a routine that a view, a user function or an extension calls, and its lists are never complete. It catches what the read-only transaction does not undo, such as a session lock or a call to another server. An adapter MAY refuse statements itself in every mode, as the reference Db2 for i adapter does for `SET`, because commitment control does not undo it. The card's lists are the engine's defaults. The engines' lists in the [reference](../reference.md#the-guard-of-observe-mode) are informative.

4. **A source's block list.** A host MAY let the configuration give a source a block list, with statements and routines written as `guard.sessionStatements` and `guard.sideEffectRoutines` are. A host that does MUST check every statement a script sends on that source against it, in every mode and in `propose` too, with the guard's rules for reading text and matching names, and MUST refuse a match with `READ_ONLY` before sending it. The block list adds to the card's lists and never removes from them. On an engine whose read path does not stop a program, such as Db2 for i, the identity's authority is what limits a `CALL`, and the block list is how an operator refuses the commands an agent must not run. *Draft proposal: no contract file describes the configuration.*

## 9. The adapter contract and dialect card

*Normalizes [spec/adapter.d.ts](../../spec/adapter.d.ts), contract 1.1, and [spec/card.schema.json](../../spec/card.schema.json).*

An adapter MUST implement these members of `Adapter`:

| Member | Requirement |
|---|---|
| `name`, `card`, `identity` | The source's name, its card, and who it signed on as, with `safe` and `canWrite` |
| `execute(text, params, { maxRows, timeoutMs, callId })` | Runs one statement on the read path. It returns at most `maxRows` rows, sets `truncated` when there were more, and cancels the statement at `timeoutMs` with `TIMEOUT` |
| `describe(text)`, `explain(text, params)` | Return the columns, or the estimate and plan, without running |
| `catalog.schemas`, `tables`, `columns`, `keys` | Return rows of the contract's shapes |
| `fragments.bucket`, `fragments.decimal` | Render the fragments that are not plain substitution |
| `cancel(callId?)` | Stops that call's statement only, or everything in flight when no id is given |
| `close()` | Releases the connections |
| `transaction(fn, { commit, timeoutMs })` | Optional; present at level 3. Runs on the writer, which signs on only now, and commits only when `commit` is true and `fn` resolves |
| `extensions` | Optional engine-specific calls, each named `<engine>/<call>`, which no host or script may require |

**Errors.** Every error an adapter throws MUST have the shape `AdapterError`, with one of nine codes: `UNKNOWN_COLUMN`, `UNKNOWN_TABLE`, `SYNTAX`, `READ_ONLY`, `DENIED`, `TYPE`, `TIMEOUT`, `SIGN_ON_FAILED` and `OTHER`. `position` is 1-based and counted in Unicode code points, which the adapter converts from its engine's unit. `candidates` lists real names when the engine or catalog gives them.

**Wire forms.** An adapter MUST convert every value to the wire form that `adapter.d.ts` gives its portable type, so that a script sees the same value on every engine. The forms that matter most for portability are that a `decimal` arrives as a string with the column's scale, such as `"10.10"`, never as a float; that an `integer` beyond 2^53 − 1 arrives as a decimal string; and that a `date` arrives as `"YYYY-MM-DD"`.

**Column origin (contract 1.1).** An adapter whose card states `features.columnOrigin` MUST fill `Column.origin` on every result column of `execute` that is a plain reference to a stored table column, whenever the engine reports one. Restricted columns depend on it ([section 11](#11-restricted-columns)).

**The dialect card.** The card is data that an agent reads as `source(name).card` and that the host reads to render fragments, run its guard and decide which calls to offer. It states the contract version, engine, level, parameter style, quoting and case folding, row-limit form, seven `features`, the two `guard` lists and free-text `notes` on the dialect's traps. Contract 1.1 adds the optional `features.columnOrigin` and `exposing`. The card MUST be valid against the schema, which kit case `card.schema` checks.

## 10. Conformance levels and the kit

*Normalizes `level` in `spec/card.schema.json` and the cases of `src/conformance/index.ts`, which the [reference](../reference.md#the-conformance-suite) describes.*

A card states one of three levels. Each level includes the ones below it.

| Level | Name | What the adapter adds |
|---|---|---|
| 1 | Query | `execute` with bound parameters, a row limit and a deadline, the common errors, the wire forms, the fragments and the catalog |
| 2 | Check | `describe`, `explain`, `cancel(callId)`, and an engine that refuses writes on the read path with `READ_ONLY` |
| 3 | Change | `transaction`, so that `propose` and `apply` work |

An adapter conforms at a level when the kit's cases up to that level pass against the seeded shop, a fixed data set whose expected values the kit carries. Each of the 25 cases names the card field or adapter function behind it:

| Level | Cases |
|---|---|
| 1 | `card.schema`, `card.contract`, `execute.parameters`, `execute.maxRows`, `execute.deadline`, `errors.common`, `wire.forms`, `fragments`, `catalog.schemas`, `catalog.tables`, `catalog.columns`, `catalog.keys`, `run.revenue`, `guard.routines`, `guard.sessionStatements` |
| 2 | `describe.columns`, `describe.noRun`, `explain`, `readOnly.writes`, `cancel.byCall`, `errors.position` |
| 3 | `transaction.rollback`, `transaction.commit`, `run.proposeApply`, `run.ledger` |

One rule of the kit is normative for level 2: the engine MUST refuse a write with `READ_ONLY`, and a `DENIED` fails the case, because it shows only that the account lacks a privilege. A card whose `features.readOnly` is `identity` therefore cannot conform above level 1.

Because the kit sends writes, it MUST stop with `NOT_SEEDED`, having sent only reads, when the database does not hold the seeded shop. A host SHOULD record whether a connector's level was proven by a kit report for that package and version or only declared, as the envelope's `connector.level` does. The kit does not test `columnOrigin` or `exposing`, so it does not prove an adapter's support for restricted columns.

## 11. Restricted columns

*Normalizes `Column.origin`, `features.columnOrigin` and `exposing` in `spec/adapter.d.ts` and `spec/card.schema.json`. The rule comes from the [reference](../reference.md#restricted-columns) and the guarantee from [docs/security.md](../security.md#restricted-columns). This is an optional feature set of a host.*

An operator may list columns of a source as restricted. A host that offers this feature MUST refuse to connect a source with restricted columns whose card does not state `features.columnOrigin`, and a listed column that the catalog lacks, with `BAD_CONFIG`.

**Tokens.** The host MUST replace every value it reads from a restricted column with a token before the rows reach the script, the evidence, the journal, the workspace or any file of the run. A token is `tok_` and 26 lower-case base32 characters. Equal values MUST get equal tokens on every source and in every run under the same key, so that a script can join, group and count on them, and `NULL` stays `NULL`. A host SHOULD derive it as the reference host does, from HMAC-SHA256 over the JSON text of the value under a project key it never prints, so that hosts sharing a key produce the same tokens.

**Exposed statements.** A statement is exposed when its text, outside string literals and comments, names a table that holds a restricted column, names any view of the source, names a relation on the card's `exposing.relations`, calls a routine on `exposing.routines`, or is a statement on `exposing.statements`. In every mode, a host MUST refuse an exposed statement with `RESTRICTED`, passing none of its rows on, when any of its result columns has no origin. The one exception is the statements that a host builds for `catalog.profile`, which may count over a table that holds a restricted column because they return no value of it. A host MUST recognise them only by a mark that it sets on the host when it builds them, which nothing a script sends can set, and MUST still refuse such a statement with `RESTRICTED` when it is exposed for any reason other than naming that table, such as naming a view, or when one of its result columns has a restricted column as its origin. A host MUST replace the engine's message of a failed exposed statement with its code and SQLSTATE, because some engines quote the offending value. On such a source, a change token MUST be keyed with the project's key, the before sample MUST be tokenized, and the after sample of an exposed change MUST be withheld with a warning.

**The guarantee and its limit.** This paragraph, the list after it and the closing paragraph follow [docs/security.md](../security.md#restricted-columns), with "the host" in place of `nf`, the reference host's file names marked as such, and two PostgreSQL details left to that page: how the reference host compares names longer than PostgreSQL's 63-byte limit, and how it finds the restricted columns of a change written through a view or a table with rules. **What is guaranteed.** No value that the host reads from a restricted column, as a result column whose origin is that column or as a restricted column of a proposed change's sample, reaches the script, an evidence entry, a journal line, the envelope or any file of the run folder as it is. The host replaces each such value with its token on the host, at the one point where a statement's rows arrive, before anything else sees them. This holds for what the host passes through, not for what a script computes: the next paragraph shows how a script can rebuild the values itself and return them. A statement that names a table holding a restricted column, any view of the source or a statistics view such as `pg_stats`, or that calls a routine able to read a table named in a string, such as `query_to_xml`, or that runs SQL its own text does not show, such as `EXECUTE` of a prepared statement or a `DO` block, may return only plain references to table columns, so an expression, a cast, a count or a whole row of such a table is refused with `RESTRICTED`. An engine's error message on such a statement is replaced by its code and SQLSTATE, both when the statement runs and when an approved change is applied, and a proposed change's after sample is withheld when its statement is exposed in the same way. A proposed change's token, which is bound to the raw rows the change touches, is keyed with the project's key on a source with restricted columns, so that the token cannot be used to confirm a guessed value. `catalog.sample` passes through the same step as any statement, and `catalog.profile` measures a restricted column only by its row count, share of nulls and distinct count, so it returns neither a value nor a token of it. A profile's statements are the only ones that may count over a restricted table, and the host recognises them by a mark that it sets on the host when it builds them, which no script can set; a profile of a view is refused. The rule works the same way in every run mode. The evidence for this guarantee is the reference host's own test suite, not a proof: its PostgreSQL tests of restricted columns (`test/pg/restricted.test.ts` and `test/pg/restricted-long-names.test.ts` in the project's repository) try each known way of reading a restricted value, and after each attempt search the envelope, the journal and the whole run folder for every raw value.

**What is not guaranteed.** Restricted columns are not a confidentiality control against the script. A script that sets out to read the values can do so, and it then holds them in its result, the envelope and the run folder:

- **Exact recovery through joins and filters.** The rule checks only the columns a statement returns, so a statement may filter, join or order on any expression over the column as long as it returns plain column references. One statement can therefore recover every value exactly, for example by joining each customer to a table of numbers on `ascii(substr(c.name, k.id, 1))` and returning only the ids, from which the script rebuilds each name character by character. A count of the rows `WHERE email LIKE 'a%'` leaks less, but by the same route. The host does not prevent this.
- **Counts from a profile.** `catalog.profile` tells a script how many rows a restricted table has, and how many distinct values and nulls a restricted column holds, which a script cannot ask for with its own `count(*)`. This draft allows it because a count is not a value, but it is something about the values that the profile reveals.
- **Tokens are linkable.** Equal values get equal tokens on every source and in every run that uses the same key, which is what lets a script join on them. Anyone who holds the key file (`.nf/token.key` on the reference host) and a candidate value can compute its token, so keep the key as private as the database's password, and delete it to give every value a new token.
- **Names that the host cannot see.** The rule reads only the text of the statement. A function of your own, a trigger, or an extension's function other than those the card lists that reads a restricted table does not name the table in the statement, so its result is not checked. A copy of the column in another table, an inherited table or a partition is protected only when that table's column is listed too, so list the column on every table that holds it.
- **What a statement does while it runs.** The host checks a result's columns when its rows arrive, so a statement refused with `RESTRICTED` has still run on the engine. In `observe` mode the guard refuses routines that reach another server, such as `dblink`, and routines whose effect outlives the statement, such as the session lock `pg_try_advisory_lock`, before anything is sent. In `propose` and `apply` mode nothing does, so a statement there could send values to another server through such a routine, or encode them in a session's state, for example as the keys of advisory locks, which a later statement reads back from `pg_locks` as plain numbers. Do not grant the reading identity routines that reach outside the database.
- **Values already on disk.** A run folder written before the column was restricted keeps the raw values it journaled, and a replay of that run answers from that journal. A resumed run does tokenize the rows it reuses.
- **Another source on the same database.** The list belongs to one source. A second source in the configuration (`nf.yaml` on the reference host) that reaches the same tables without the list, or a source from an MCP Toolbox file, which cannot have the list because the configuration cannot name it, returns the raw values, and so do the named tools that run on such a source.

**The hard boundary is the database's own column privileges.** When an agent must not learn anything about a column, revoke the reading identity's `SELECT` on that column, or give it a view without the column. Restricted columns keep raw values out of the model's context and out of the run folders when a script uses the column as intended, by selecting it, joining or grouping on its tokens, or filtering on it, which suits columns that an agent may work with but has no reason to read. They do not stop a script that is written to extract the values.

## 12. The workspace

*Normalizes `local`, `Workspace` and `LoadedTable` in `spec/script.d.ts`, `loadRequest` and `loadAnswer` in `spec/bridge.schema.json`, and the evidence kind `load` in `spec/envelope.schema.json`. The isolation settings come from [docs/security.md](../security.md#the-workspace). This is an optional feature set of a host.*

The workspace is an in-memory SQL engine of the run's own, where a script joins rows from several sources without the rows passing through the model. A host that offers it MUST open it on the first `local` call, delete it when the run ends, and give it no access to files, URLs or extensions. The contract names DuckDB, and this draft keeps DuckDB as the workspace's engine and dialect, because scripts write SQL for it.

- **Loading.** `local.table(name, query)` with a query the script has not awaited MUST run the query as a `sql` call and copy its rows into the workspace on the host side, so they never enter the sandbox, and MUST end the run with `BUDGET_EXCEEDED` rather than load a result the rows budget cut. `local.table(name, rows)` loads rows the script holds, but MUST refuse rows that are, unchanged, a result cut at its limit. Every loaded row counts against the `rows` budget.
- **Evidence.** A load is an entry of kind `load` on the source `local`, whose `from` gives the ref of the call whose rows filled the table. When the script built or changed the rows, `from` is absent.
- **Read-only in every mode.** A host MUST run a `local.sql` statement only when the engine's own parser classifies it as one `SELECT`, and refuse every other statement with `READ_ONLY` in every mode. `propose` MUST refuse a workspace statement with `REFUSED`, because the workspace has no writer.
- **Types and tokens.** Each column gets its workspace type from its portable type, as the reference [lists](../reference.md#workspace). A restricted column arrives as tokens, of type `VARCHAR`.

## 13. Catalog content and field notes

<!-- STATUS: decided by the full benchmark of 5 December 2026; the set stays optional, and the reference host offers it by default. -->

*Normalizes `catalog.search`, `catalog.sample`, `catalog.profile`, `catalog.notes`, `notes.propose`, `notes.update` and `notes.delete` in `spec/script.d.ts`, the `catalogRequest`, `noteRequest` and `noteAnswer` definitions in `spec/bridge.schema.json`, `notes` in `spec/envelope.schema.json`, and [spec/note.schema.json](../../spec/note.schema.json).*

Catalog content and field notes are an OPTIONAL feature set of a host. A host MAY offer catalog content, field notes, or both, and if it offers either, it MUST behave as this section specifies. The project's full benchmark of 5 December 2026 met the criterion fixed before it ran: agents with catalog content and field notes beat agents that write generic code on the private-schema set, so the reference host keeps them on by default. The same run found no measurable gain over agents that write NormalForm scripts without catalog content and notes, so this draft does not make the set part of the core, and it stays optional whichever acceptance policy below a host uses by default. The [results](../../bench/results/README.md) give the numbers.

**When a host does not offer them.** A host without field notes MUST answer `catalog.notes` with no rows, refuse `notes.propose`, `notes.update` and `notes.delete` with `REFUSED`, and search no notes, as the reference host does when a run has no notes folder. A host without catalog content MUST refuse `catalog.search`, `catalog.sample` and `catalog.profile` with `REFUSED`, which is a draft proposal, because the reference host cannot switch catalog content off.

**Search.** `catalog.search(text)` MUST return, from every source of the run, the tables and columns of the source's default schema whose name contains `text`, and the accepted notes about any schema of the source whose text contains it, all compared without regard to case: at most 50 rows, tables first, then columns, then notes, with `truncated` set when there were more. It is one evidence entry of kind `catalog`, costs one statement against the `statements` budget however many catalog reads it needs, and its rows count against the `rows` budget. Blank text is refused with `BAD_ARGS`.

**Sample.** `catalog.sample(table, n)` MUST look the table up in the catalog, refuse one it does not know with `BAD_ARGS`, and send `SELECT *` with the engine's row-limit form for `n` rows (1 to 100, default 10), quoting the catalog's names so that the script's text never enters the statement. It is a `sql` call, so the guard, the budgets and restricted columns apply to it.

**Profile.** `catalog.profile(table)` MUST return one `ProfileRow` per column, each measured by one statement that the host builds and records as a `sql` entry whose ref the row carries. A column whose values engines cannot compare gets only its rows and nulls, a restricted column only its rows, nulls and distinct count, and a column whose statement fails keeps its error code while the run goes on.

**Field notes.** A note records what a run learned about one table or column, such as what a status code means or how to filter on it, with its evidence, as a document valid against `spec/note.schema.json`. Notes are the agent's working memory about a database: a script proposes, updates and deletes them, and later runs read the accepted ones. A note is guidance that a later run checks against the data, not ground truth. Each note has a status: `proposed` (written and not yet accepted), `accepted` (served to later runs), `rejected` (a person turned it down) or `stale` (its subject's columns changed since it was written). `accepted_by` records who accepted it: a person's name, or `auto:` followed by the id of the run whose note the host accepted on that run's behalf. A note is a person's when a person accepted it, which means its `accepted_by` does not start with `auto:`, or when a person rejected it. A host that offers field notes MUST follow these rules:

- **Proposing.** `notes.propose`, `notes.update` and `notes.delete` are allowed in every mode, because they write only the notes store and never a database. The host MUST end the run with `BAD_ARGS` for an unknown table or column, an empty text or one over 2,000 characters, evidence that is not a non-empty list of finished, successful calls of this run on the note's source, or an id that names no note of the source. Each `notes.propose` and `notes.update` MUST cost one unit of the `statements` budget, because the host reads the subject's columns to check it, and so that a looping script cannot fill the store; a `notes.delete` reads nothing and costs nothing.
- **Writing.** The host applies a run's note changes only when the run returns, in the order the script made them, and lists the ids of the notes it wrote or kept in the envelope. An id is `note_` and 16 hexadecimal digits of a digest of the note's source, subject, text and columns digest, so a repeated proposal finds the existing note; a proposal whose id is held by a note that now says something else gets another id. An update keeps the note's id, source and subject, and writes the new text, evidence, run and columns digest, so a note's `run` names the latest run that confirmed it; a delete removes the note, and a host need keep no record of it beyond the run's journal. A run that fails changes no notes, and a replay changes none.
- **Accepting.** The operator sets, per source, whether a run's notes are accepted on the run's behalf. Under `auto`, the default of the reference host, the host writes a proposal or an update as accepted, with `accepted_by` set to `auto:` and the run's id and `accepted_at` set to when it wrote the note, so the next run reads it at once; under `manual` it writes both as `proposed`, and only a person, or a policy the operator runs outside the run, may accept one. Only a person may reject a note, and a host MUST NOT let a person's name start with `auto:`, so that no person's acceptance can pass for the agent's. On the reference host the setting is `notes.accept: auto` or `notes.accept: manual` on the source in `nf.yaml`, and a source from an MCP Toolbox file takes `auto`. A team that wants a person to check every note before any run reads it sets `manual`, because under `auto` a run's note reaches later runs at once.
- **A person's decision.** A host MUST end the run with `REFUSED` when a script updates or deletes a note that a person accepted or rejected, and MUST check again when it writes the run's changes, because a person may have decided on the note while the run ran: a change that fails this check is skipped rather than written, the envelope carries a warning that names the note and the reason, and the run's result stands. Under `auto`, a host MUST NOT write again a note with the subject and text of one a person rejected. Under `manual` such a proposal may be written as `proposed`, which no run sees until a person accepts it.
- **Reading.** `catalog.notes(table)` MUST return only accepted notes that are not stale, the table's own first, with who accepted each. A proposed, rejected or stale note MUST NOT be served.
- **Staleness.** Whenever a host reads a proposed or accepted note, it MUST compute `columns_digest` from the subject's current `catalog.columns` rows, as the note schema defines, and mark the note stale when it differs. A stale note stays stale even if the columns change back, and cannot be accepted. An update, or a new proposal with the same text, brings it back on the current columns, except a stale note that a person accepted. Under `auto` a run MUST NOT change that note, so a proposal of its text becomes a note of its own; under `manual`, a proposal on the columns the note was checked against replaces it as `proposed`, for a person to review again.

## 14. Named tools and Toolbox import

*Normalizes `tools` and `ToolCall` in `spec/script.d.ts`, the `tools` list of `infoAnswer` and `toolRequest` in `spec/bridge.schema.json`, and the evidence kind `tool` in `spec/envelope.schema.json`. The mapping from a `tools.yaml` comes from the [reference](../reference.md#mcp-toolbox-files), because no contract file covers it. This is an optional feature set of a host.*

A named tool is a parameterized statement that a configuration defines and a script calls as `tools.<name>({ ... })`. The reference host reads them from MCP Toolbox `tools.yaml` files, unchanged, with their sources, toolsets and auth services. A host without named tools offers none, so reading any tool throws, as it does for a name the run does not offer.

A host that offers named tools MUST:

- **Run a tool as a `sql` call**, with an evidence entry of kind `tool`, under the guard, the budgets and restricted columns. A tool's statement MUST be a single read, checked when the file loads.
- **Check parameters before sending**, against their declared types and constraints such as `allowedValues` and `maxValue`, and refuse an unknown or missing parameter with `BAD_ARGS`.
- **Fill parameters from the run's identity.** A parameter bound to an auth service's claim takes its value from a token that the host verified before the script started. The script MUST NOT see the token or its claims, or be able to pass a value for such a parameter, which may not be optional or have a default, so that a call without a token cannot act as somebody. A journaled tool call MUST be keyed with the values the claims filled, so that a resume under another identity never serves the first identity's rows.
- **Write template parameters as checked names.** A value that Toolbox would paste into the statement's text MUST be accepted only as the name of a table of the source, or of a column of a table the call reads, and written as a quoted name.
- **Enforce or refuse every check the file declares.** A declared check that the host cannot enforce, such as a `secure` parameter or tool-level scopes in the reference host, MUST stop the load with `BAD_CONFIG` rather than be dropped. Kinds the host does not use, such as prompts, MAY be skipped with a warning.

A tool-level filter does not confine a script. A script also has `sql` and `catalog` on the tool's source, so it can send a `SELECT` without the filter that a claim-filled parameter applies. In Toolbox a tool is a client's only path to the data, and a filter by the signed-in user keeps each user to their own rows; under Normal Form only the reading identity's grants or row-level security can do that.

The reference host imports `postgres` sources and `postgres-sql` tools only. A proposal to Toolbox, drafted and not sent, goes the other way: Toolbox would run scripts itself, as tool types under `kind: tool`, with a top-level `kind: script` left open.

## 15. The MCP surface

*No contract file covers the MCP surface; it comes from the [reference](../reference.md#the-mcp-server) and [docs/security.md](../security.md#the-mcp-server). This is an optional feature set of a host.*

A host that serves MCP clients MUST offer four fixed tools, and MAY add one tool for each named tool and saved script:

| Tool | Arguments | Behaviour |
|---|---|---|
| `guide` | `topic` (optional) | Returns, as Markdown, what an agent needs to write a script for this server: how to write and run one, each source with what its engine supports, what the server allows (its modes, limits, named tools and saved scripts), every script global and the error codes with what to do next. With a topic, such as a global, an error code or `envelope`, it returns that part in full. An unknown topic is refused with `USAGE`. Its content is not normative; this is a draft proposal |
| `run` | `script` (required), `args`, `mode`, `source` | Runs the script and returns its envelope as JSON text. `source` names the default source; the run gets the other sources too only when the script's `meta.sources` is `"many"` |
| `describe` | `source`, `tables`, `statement` (all optional) | Without `statement`, returns TypeScript row types for the tables. With it, describes the statement without running it |
| `search` | `text` (required) | When the host offers catalog content, runs one `catalog.search` and also lists the named tools and saved scripts whose name or description holds the text. A host without catalog content searches only tool and script names and descriptions; this is a draft proposal |

These rules are normative:

- **Every call that starts a run is one run.** A call of `search`, `describe`, `run`, a named tool or a saved script that passes the server's argument checks is one run, with the same guard, budgets, restricted columns and run record as any other, and its result is marked as an error when the run did not succeed. A call of `guide` starts no run, so it has no run record, budget or envelope. With a topic it reads nothing and returns fixed text. Without a topic it reads the configuration and, on the reference host, signs on to each source of the server with the source's reading identity, under the identity checks of [section 8](#8-the-guard-and-read-only-enforcement), to read the adapter's dialect card, the engine's version and whether the source has a write path. That sign-on happens outside any run, so no guard, budget, `seconds` limit or run record covers it, although it sends no statement of the caller's. Whether a self-description may connect to a database outside a run is [open question 17](#18-open-questions-for-reviewers). Among the calls that start a run, the one exception to the budgets is `describe` without a statement, which reads only the catalog and whose cost grows with the number of tables rather than with the question: its run MAY have no limit on `statements`, `rows` or `resultBytes`, but MUST keep the `seconds` budget.
- **The server never applies a change.** `run` allows `observe`, and `propose` only when the operator allows it. `apply` MUST be refused with `REFUSED`, because an agent that could apply a token it had just proposed would approve its own change. A saved script's tool runs in `observe` mode only.
- **Identity comes from the server's environment**, verified once when it starts, and a claim-filled parameter is left out of the tool's input schema.
- **Names do not clash.** A named tool or saved script that would take the name of another tool, a fixed tool's included, stops the server with `BAD_CONFIG`.
- **A refusal before any run has the shape of an envelope's error.** A call that the server refuses before a run starts, such as an unknown tool, arguments that fail the tool's input schema, an empty script, an unknown source or a mode the server does not allow, MUST be returned as an MCP tool error whose text is the JSON `{ "error": { "code", "message", "next", "see" } }`, with no run behind it. The codes are `USAGE` for an unknown tool, `BAD_ARGS` for a bad argument, `NO_SOURCE` for an unknown source, `REFUSED` for `apply`, or for `propose` on a server that allows only `observe`, and `INTERNAL` for a fault in the host. So an agent reads the same fields, and follows the same `next`, whether a run failed or never started. This rule is a draft proposal, because no contract file describes the MCP surface.

The reference host also sends the MCP `instructions` field, at most 2,000 characters, which a client gives its model: call `guide` first, write one script per question, return only what the question asks for, follow `error.next` but never work around a refusal or raise a budget to pass a limit, never apply a change but stop after `propose` and give the person its token, and report the answer with the run id. A client that cannot load an agent skill gets the skill's main rules this way. This is informative.

A saved script is a script file whose leading comment declares its arguments in `@param` lines, as the [reference](../reference.md#saved-scripts) describes.

## 16. How an agent learns a host

*Informative. No contract file covers this section, and it places no requirement on a host.*

An agent that is given a host has to learn the script API, the sources and what the run allows before it writes its first script. The reference host offers three ways, which build on each other:

- **The host describes itself.** `nf guide` on the command line, and the `guide` tool through MCP, print the same Markdown for the configuration at hand, for which the reference host signs on to each source with its reading identity, outside any run, unless `nf guide` is given `--offline` or a topic: the sources and what each engine supports, the modes and limits in effect, the named tools and saved scripts, every global of `spec/script.d.ts` and the error codes. A topic prints one part in full, and `nf guide --all` prints the whole script contract within a fixed size, so that an agent with nothing but a shell can learn the surface from the host's own output.
- **Errors say what to do next.** Every error the host reports, from a run, from the command line or from an MCP refusal, carries `next` and `see` ([section 5](#5-the-envelope-and-evidence)), so an agent that fails recovers from the error itself rather than from a manual.
- **An agent skill.** The reference host ships an agent skill, `skills/normalform/`, which a coding agent loads to learn when to use the host and how: one script per question, answering with only the columns and rows the question asks for, reading the envelope, keeping field notes, and the safety rules that only a person applies a change and that a refusal is never worked around. Using the host through its skill is the recommended way to give a coding agent a host. The project's evaluation of agents therefore measures a database agent that has the skill and the host, not an agent that meets the host cold. An MCP client that cannot load a skill gets its main rules from the server's `instructions` ([section 15](#15-the-mcp-surface)).

Whether a host other than the reference host should offer a self-description, and in what form, is [open question 12](#18-open-questions-for-reviewers).

## 17. Versioning of the contracts

Only the adapter contract has a version today. A card's `contract` is `MAJOR.MINOR`, currently 1.1, and the envelope records it for each source. A host MUST refuse an adapter whose major version it does not support with `ADAPTER_CONTRACT`, and MUST accept any minor version of a major it supports, because a minor version only adds optional members; contract 1.1 added `Column.origin`, `features.columnOrigin` and `exposing`, so a 1.0 adapter is still accepted.

The script contract, the bridge, the envelope and the note have no version field. This draft proposes, without changing the files, that the specification carry its own version, which names the versions of the six files, and that within a major version a change to any of them be additive. Removing or renaming a field, or adding a value to a closed enum such as the evidence `kind`, would need a new major version. The changes behind draft 0.2 were additive in this sense: `notes.update` and `notes.delete` in `spec/script.d.ts`, and the optional `action` and `id` of the bridge's note request, so that a note request from before them is unchanged.

## 18. Open questions for reviewers

1. **Optional feature sets.** Is a core host plus five optional feature sets the right shape? Should the `info` answer tell a script which sets the host offers, so that it need not discover them by a `REFUSED`?
2. **The script language.** Should a host have to accept TypeScript with erasable syntax, or only plain JavaScript? A host in Go would need its own type stripping.
3. **The workspace engine.** Should the workspace stay DuckDB in the contract, or should it get its own dialect card in the `info` answer, so that a host could embed another engine?
4. **Change tokens across hosts.** Should a token proposed on one host be valid on another, which would make the token's derivation normative? Today only its format and its bindings are.
5. **The error code for an explicit cancel.** `adapter.d.ts` does not say which code a statement stopped by `cancel(callId)` fails with. The kit and both adapters use `TIMEOUT`; should contract 1.2 say so?
6. **`MERGE` in `propose`.** One `MERGE` can insert, update and delete. Is there a token binding for it that reviewers would accept?
7. **A host conformance suite.** Should a host suite replay recorded bridge exchanges, or run fixed scripts and compare envelopes?
8. **Toolbox interoperability.** Nothing in `spec/` describes the Toolbox import or the MCP surface. Should the mapping from `tools.yaml` become a contract file, and could a Toolbox host that runs scripts conform with named tools and no direct `sql`?
9. **Restricted columns.** Should the feature refuse every statement that names a restricted table and leave only the workspace path, so that it holds against a script written to extract values, at the cost of most legitimate scripts?
10. **Versioning.** Should the envelope and the bridge carry a version field, and should a host announce the specification's version or each file's?
11. **Binding a change token to its database.** A token is bound to the source's name, the statement, its parameters and the rows it touches, but not to which database the source points at, so two databases with the same data give the same token, and the ledger, keyed by the token alone, lets an apply on one block the same change on the other ([section 6](#6-modes-change-tokens-and-approval)). One option binds the token and the ledger to the database's identity, such as its host, port and database name. The other keeps tokens bound to content only and documents the limit. The project has not decided; which would reviewers expect?
12. **A host's self-description.** Should the specification require a host to describe itself to an agent, as the `guide` tool and `nf guide` do ([section 16](#16-how-an-agent-learns-a-host)), and if so, should the description have a fixed structure that a client could parse, or stay free Markdown?
13. **The advice in an error.** `next` and `see` are optional in the envelope, absent from the bridge's `errorAnswer`, and the MCP refusal of section 15 requires them. Should they be required wherever an error is reported, and should `see` name a host-neutral document rather than the reference host's `nf guide <CODE>`? Should a script that catches an error receive `next` too?
14. **Warnings as data.** Warnings are plain sentences, so a caller can detect one, such as the approved-token warning of section 6, only by its text. Should a warning carry a code beside its sentence?
15. **Who may accept a note.** Section 13 lets a host accept a run's notes on its behalf (`auto`) and protects only a person's decisions. Is a run's own acceptance, recorded as `auto:<run id>`, the right default for a working memory that later runs read as guidance, or should the specification name `manual` as the default and leave `auto` to the operator?
16. **The note's store.** Section 13 specifies notes as documents and leaves the store to the host. Should the specification say how notes move between hosts, for example as one file per note named by its id, which is what the reference host commits with a project?
17. **A self-description that connects.** The `guide` tool without a topic, and `nf guide` without `--offline`, sign on to every source with its reading identity to read each dialect card, outside any run and therefore outside its budgets, guard and run record ([section 15](#15-the-mcp-surface)). Should the specification allow that, require a self-description to work from the configuration alone, or make the sign-on a run of its own with a record?
18. **Approval without a ledger.** A host that keeps no run records keeps no ledger ([section 6](#6-modes-change-tokens-and-approval)), so nothing stops the same approved token from being applied again in a later run. The binding to the rows then refuses a `DELETE` or keyed `UPDATE` whose rows have changed, but an `INSERT` is bound to no rows and would be inserted again. Should a host that keeps no ledger be required to refuse `apply` mode altogether, or is the binding enough?

## 19. Inconsistencies found

These are the places where the contract files disagree with the code on `main`, with [docs/reference.md](../reference.md), with each other, or where the reference host disagrees with itself. This draft follows the code on `main` in each case. It changes the contract files in only one place, the description of the `accepted` status in `spec/note.schema.json`, and lists everything else here for a later change.

**A contract file against the code.**

1. `rowsAnswer.truncated` in `spec/bridge.schema.json` says it is true when the statement had more rows than the call's limit "or than the row budget left" allowed. The reference's budget section says that a result cut by the `rows` budget ends the run instead, and `src/runtime/run.ts` stops the run with `BUDGET_EXCEEDED` in that case, so the host never answers such a call with rows.
2. `DialectCard` in `spec/script.d.ts` lacks `contract`, `guard`, `exposing`, `extensions` and `features.columnOrigin`, and types `identifiers.quote` as any string. The reference and `spec/card.schema.json` say that a script reads the full card as `source(name).card`, and the bridge's `info` answer carries the full card, so a script receives fields its declared type lacks.
3. `status: stale` in `spec/note.schema.json` is described as "the subject's columns no longer match columns_digest", which reads as a state that ends when the columns match again. The code and the reference keep a stale note stale even if its columns change back.
4. `id` in `spec/note.schema.json` accepts any non-empty string, while the code makes a note's id a digest, and both `notes` in `spec/envelope.schema.json` and `noteAnswer` in `spec/bridge.schema.json` require `note_` and 16 hexadecimal digits.
5. Two other descriptions in `spec/note.schema.json` still describe notes as only a person's to accept. The schema's own description says "A run proposes a note, and a person accepts or rejects it", although under `auto` the host accepts a run's note on its behalf. `run` is described as "the id of the run that proposed the note", although `notes.update` rewrites it with the id of the updating run. This draft changed only the `accepted` clause of `status`, which said "a person accepted it", to cover both a person and the host acting for a run.
6. `guard.sideEffectRoutines` in `spec/adapter.d.ts` says the bridge refuses a statement that calls a listed routine "outside string literals, quoted identifiers and comments", which reads as if a quoted name were never a call. The code's guard counts a quoted name that matches a listed routine exactly, as in `"pg_advisory_lock"(1)`, and it must, because PostgreSQL runs such a call inside a read-only transaction and a session lock taken that way outlives it. [Section 8](#8-the-guard-and-read-only-enforcement) follows the code.
7. The description of `warnings` in `spec/envelope.schema.json` does not list the warning for an approved token that the run never proposed ([section 6](#6-modes-change-tokens-and-approval)), which the code gives. The reference lists it from a separate source, because `nf guide --all` prints the schema's descriptions and was within a few bytes of its 40,000-byte limit, so a longer description would have pushed a whole topic out of that output.
8. `catalog.search` in `spec/script.d.ts` says "It sends no statement of its own", which can be read as costing nothing. The code charges each search one statement against the `statements` budget, as the reference and [section 13](#13-catalog-content-and-field-notes) say; the declaration means that the search sends no SQL of its own.

**A schema against another schema or the kit.**

9. `spec/card.schema.json` accepts a card of level 2 or 3 whose `features.readOnly` is `identity`, and a card of level 3 whose `features.returning` is false. The kit and the reference require `connection` or `transaction` at level 2, and `run.proposeApply` needs `returning` at level 3, so the schema accepts cards that cannot reach their stated level.
10. Every schema's `$id` begins `https://github.com/normalform-dev/normalform/spec/`, but the repository is `normalform-dev/nf`, so the identifiers do not point at these files.

**The reference host against itself.** The code may be wrong here, so this draft changes no code and lists each one as an open question for the project.

11. A `BAD_ARGS` or `SCRIPT_BAD_STATEMENT` that the bridge raises during a call, such as for `.opts({ label: 5 })` or `.opts({ limit: -1 })`, ends the run even inside `parallel`, as a test against `main` confirmed. The reference's generated table of error codes and `nf guide <CODE>` say that these codes do not end the run inside `parallel` and that the call returns `null` there, because the generator takes that column from the list of codes that always stop a run, which leaves out these two. The reference's hand-written table of causes says they do end the run.

## 20. Changes since draft 0.1

- [Section 1](#1-scope-and-terms) defines every term the later sections use, including run, run record, mode, change token, caller, operator, person, trace tag, level, portable type, artifact, workspace and catalog content, names the outside documents a reviewer needs beside this page, and says that where a host keeps its data is the host's choice, with the reference host's `.nf/` folder as an informative example.
- [Section 5](#5-the-envelope-and-evidence) describes the error object with its `next` and `see` fields, the owner of each code, and the envelope's warnings, and says that `BAD_ARGS` and `SCRIPT_BAD_STATEMENT` raised during a call end the run.
- [Section 6](#6-modes-change-tokens-and-approval) adds the warning for an approved token that the run never proposed, binds a token to its source's name as the code does, says that a ledger refusal uses `APPROVAL_REQUIRED` and that a failed commit leaves the token recorded as applying with a warning, and records that a token and the ledger are not bound to the database.
- [Section 13](#13-catalog-content-and-field-notes) defines a note's statuses and who accepted it, says how an update is accepted under each policy and that field notes stay optional whatever the default policy, says that a proposal or update costs one statement and that a change a person decided on during the run is skipped with a warning, and corrects `catalog.search`, which searches notes of every schema and counts its rows against the `rows` budget.
- [Section 15](#15-the-mcp-surface) adds the fixed `guide` tool, which starts no run but without a topic signs on to each source outside any run, the shape of a refusal before any run, and the server's instructions, and its rule that each tool call is one run now covers only the calls that start one.
- [Section 16](#16-how-an-agent-learns-a-host) is new. It describes how an agent learns a host, and records the project's decision that an agent skill is the recommended way to use a host with a coding agent.
- Sections 16 to 18 of draft 0.1 are now sections 17 to 19, with new open questions 11 to 18 and new inconsistencies 5, 7, 8 and 11. Draft 0.1's eighth inconsistency, that the reference's table of exit codes put a call option of the wrong type under exit 2, is gone, because that table no longer says so.
