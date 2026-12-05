# Phase 1 design decisions

This note fixes the decisions that the parts of phase 1 share, so that they can be built in parallel. The contract itself is in [spec/adapter.d.ts](../../spec/adapter.d.ts), version 1.0. [ROADMAP.md](../ROADMAP.md) says what phase 1 delivers and what its gate is, and [V1-LOG.md](../V1-LOG.md) records why each decision went the way it did.

## Contract version

The runtime supports contract major version 1. When a source connects, the runtime reads `card.contract`. If the field is missing, is not `MAJOR.MINOR`, or names a major version other than 1, the run stops before the script starts, with the new code `ADAPTER_CONTRACT` and exit code 2. The message names the source and both versions. The envelope's `sources[]` entry records the contract version.

## The guard: side-effect routines and session statements

In `observe` mode the bridge checks each `sql` call against the card's `guard` lists before the call reaches the adapter. It checks no call in `propose` or `apply` mode, and it checks neither `catalog` nor `describe`.

- The bridge scans the statement with a small lexer that skips single-quoted strings (with `''` escapes and PostgreSQL's `E'...'`), quoted identifiers in the card's quote character, `--` and `/* */` comments (which PostgreSQL lets nest), and dollar-quoted strings (`$$...$$` and `$tag$...$tag$`). Dollar quoting is recognized only when `card.parameters.style` is `"numbered"`, because only PostgreSQL-style engines have it. If a later engine needs a different rule, a card field replaces this one.
- A routine call is a name, optionally `schema.`-qualified, followed by `(` after optional white space or comments, or any name after a `.`, because PostgreSQL reads `(arg).fname` as `fname(arg)` (attribute notation). Names compare in the card's folded case. A quoted name compares exactly. The lexer skips only PostgreSQL's white space (space, tab, line feed, carriage return, form feed and vertical tab) and reads every other character above 0x7F as a name character, as PostgreSQL's scanner does.
- A refused statement fails with the code `READ_ONLY` and exit 4 (refused), and the message `<routine> is on the source's list of routines with side effects, which observe mode refuses`. The bridge records the refusal as evidence with no statement sent.
- The PostgreSQL card lists the routines that reach outside the statement. Each entry is checked against the live server: the bridge must refuse it, and the list leaves out a routine that the read-only transaction already refuses on its own. `sessionStatements` holds `DO` on PostgreSQL, because a `DO` block's body is a dollar-quoted string that the guard skips, so a listed routine could run inside it. A `SET` needs no entry, because the rollback undoes it.

## Cancel by call

The runtime passes each call's evidence ref (`q1`, `q2`, ...) as `ExecuteOptions.callId`. When a call reaches its deadline, the runtime calls `cancel(callId)`. A halt of the whole run still calls `cancel()` with no argument. The PostgreSQL adapter keeps a map from call id to backend process id while the statement runs.

## Error positions

PostgreSQL reports `position` in characters of the server encoding, which are code points under UTF-8, so the PostgreSQL adapter passes it through unchanged. Its tests cover a statement with characters outside the Basic Multilingual Plane before the error. The runtime never uses a position as a JavaScript string index.

## The ledger of applied tokens

Hosts keep a ledger, so a second run cannot apply the same approved token again. That matters most for `INSERT`, whose token is not bound to rows.

- The ledger is `ledger.jsonl` in the runs directory. A run with no runs directory (`runsDir: null`, as in the library tests) keeps no ledger.
- Before `apply` commits, it appends `{"token", "run", "source", "state": "applying", "at"}`. After the commit or rollback, it appends `"applied"` or `"rolled_back"`.
- `apply` refuses a token whose latest line is `applying` or `applied`, with `APPROVAL_REQUIRED` and the message `change <token> was already applied in run <id>`. A token whose latest line is `rolled_back` may be tried again.
- An `applying` line with no line after it means a crash between the two writes. The token stays refused, because the change may have committed. A person clears it by editing the file, and `docs/reference.md` says so.

## Schemas

- `spec/card.schema.json` describes `DialectCard`, including `contract`, `guard` and `extensions`.
- `spec/bridge.schema.json` describes the messages between the script's prelude and the host: each call's request (kind and arguments) and its answer or error.
- `spec/note.schema.json` describes a field note: its id, source, subject (a table or column), text, the evidence refs behind it, its status (`proposed`, `accepted`, `rejected` or `stale`), the run that proposed it, who accepted it and when, and a digest of the subject's columns, so that a change to those columns makes the note stale.
- The unit tests validate the PostgreSQL and fake cards, every bridge message that the unit tests send, and an example note against these schemas.

## The conformance kit

- `src/conformance/` exports `runConformance({ connect, seed?, level?, allowWritableReader? })`. It returns a report with the level the adapter reached, each case with pass or fail, and for each failure the card field or adapter function behind it.
- The suite runs against the seeded shop database (`examples/seed.mjs` generates its rows). The kit carries the oracle values, such as Central's 2025 revenue of 1,463,915.10, so it needs only a connection.
- The cases are grouped by level. A case at a level the card does not claim is skipped and does not count against the adapter.
- `nf adapter test <source>` runs the suite against a source in `nf.yaml`, prints the report as JSON, and writes it to `.nf/conformance/<source>.json`. The envelope reports a connector's level as `proven` when that file exists, matches the connector's package name and version, and shows the level the card states; otherwise it reports `declared`.
- The fake adapter of the unit tests passes at the level its card states, and so does the PostgreSQL adapter, at level 3.

## Custom connectors

- `packages/adapter-kit` is a package named `@normalform/adapter-kit`. It holds the contract types and `defineAdapter`, and nothing from the runtime. It is never published to npm. It is built and packed with `npm pack` for the tests.
- `defineAdapter({ card, execute, describe?, explain?, cancel?, catalog?, transaction?, close? })` returns an `Adapter`. It reads at most `maxRows + 1` rows, keeps the deadline and calls `cancel` when it exists, maps SQLSTATE classes to the common error codes, converts values to the wire forms, infers a column's type from its values when the driver gives none, and reads the catalog from `INFORMATION_SCHEMA` when `catalog` is absent.
- A source with `type: module` names its connector in `module:`, either as a path relative to `nf.yaml` or as a package name resolved from the folder that holds `nf.yaml`. Its other fields are passed to the connector's default export, `connect(options)`.
- A level 1 connector cannot enforce read-only, so its source must set `readOnlyAccount: true`. Without it the run stops with `BAD_CONFIG`.
- The example connector is `examples/connectors/sqlite`, built on `node:sqlite`. It opens the database read-only, describes through prepared statements, and states the level the kit proves. The gate test packs it, installs the tarball into a temporary project outside the repository, and loads it through `type: module`.

## The baseline benchmark

- The harness is in `bench/` and drives one model through three arms: A, one SQL statement per tool call; B, generic code mode with a single `execute_sql` function; and the `nf` baseline, which has `nf run`, the catalog and `describe`.
- The datasets are BIRD Mini-Dev's PostgreSQL questions and a private-schema set such as BEAVER, loaded into PostgreSQL. A script downloads them into `bench/data/`, which git ignores.
- The measures for each arm are accuracy (execution match against the gold SQL), model turns, input and output tokens, statements sent, statements refused and cost.
- Before a full run, the harness prints its cost estimate from a dry run of a few questions. The estimate and the actual spend go into `V1-LOG.md`. The results file is `bench/results/baseline-<date>.json`, and it is committed whatever it shows.
