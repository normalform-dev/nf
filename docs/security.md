# Security

This page explains what keeps a Normal Form run from changing a database, what it does not protect against, how to set up the two database identities, and how `nf` handles the tokens of MCP Toolbox auth services.

## What protects a run

| Protection | What it does |
|---|---|
| The reading identity | Every read runs as a role that holds only `SELECT`. This is the floor: if every other layer failed, the database would still refuse the write |
| A read-only session and transaction | The read path signs on with `default_transaction_read_only` on, and runs every statement alone in its own `BEGIN TRANSACTION READ ONLY`, which it then rolls back. A setting a statement changes is rolled back with it |
| Identity checks at sign-on | `nf` refuses to read as a superuser or as a member of `pg_execute_server_program`, `pg_read_server_files` or `pg_write_server_files`, because those roles can run programs or touch server files even in a read-only transaction. It also refuses a reading identity that holds `INSERT`, `UPDATE`, `DELETE` or `TRUNCATE` on a table or `CREATE` on a schema or the database, unless the source sets `allowWritableReader` |
| The guard of observe mode | In `observe` mode, `nf` reads each statement before it sends it and refuses one that calls a routine whose effect outlives the read-only transaction, such as `dblink`, `pg_terminate_backend` or the session lock `pg_advisory_lock`, or a routine that runs SQL text given as a string, such as `query_to_xml`. It also refuses a `DO` block, whose body it does not read. It skips string literals, quoted names and comments, so a name in a string does not trigger it. The [reference](reference.md#the-guard-of-observe-mode) lists every routine |
| The run mode | A run starts in `observe` unless the caller asks for more, and the script cannot change the mode. Only `propose` and `apply` use the writer identity, which signs on the first time one of them needs it. A run that only reads never signs on as the writer. The envelope names the writer in `sources[].writer` when it was used |
| Approval | `apply` commits only a change that was proposed in the same run and whose token the caller passed with `--approve`. Each token applies once per run: a second `apply()` of it is refused even when the script starts both at once, and a token whose apply failed cannot be tried again in that run. Across runs, a [ledger](reference.md#the-ledger-of-applied-tokens) in the runs directory records each token that a run applied, or may have applied, and later runs refuse it. `propose` adds `RETURNING <target>.*` itself, naming the target table by its alias when the statement gives it one, and refuses a statement with its own `RETURNING` clause, so the token covers whole rows of the target table and nothing else. The token is bound to the statement and its parameters, and also to the rows. A `DELETE` is bound to the rows it removes. An `UPDATE` of a table with a primary key is bound to its rows before and after the change, unless it changes primary key values, as [what it does not protect against](#what-it-does-not-protect-against) explains. `apply` checks those rows inside its transaction and rolls back if they differ |
| The sandbox | The script runs in QuickJS with no network, no file system, no clock and no randomness, within 64 MB of memory, a 64 KB stack (roughly 340 nested calls of a simple function), and 2 seconds of CPU between calls. The script can read the total of its time budget but not the time spent, which would be a clock |
| Budgets | Limits on statements, rows, time, estimated rows, result size and saved bytes stop a runaway script |
| The workspace | `local` is an in-memory DuckDB that holds only the tables the run loaded. It cannot read files, URLs or extensions, and it runs only a single `SELECT` per statement, in every mode. [The workspace](#the-workspace) below explains both |
| Review of field notes | A note that a script proposes starts with the status `proposed`, and no later run sees it until a person accepts it with `nf notes accept`. An agent's note may be wrong, or may repeat instructions that a row of data planted, and an accepted note reaches every later run as a fact about the database, so a person checks it first. A note also stops being served once its table's columns change, because what it says may no longer hold. Because a script may propose notes in every mode, `observe` included, `nf` limits a note's text to 2000 characters, and each proposal counts one statement against the run's budget, so a looping script cannot fill the notes folder. The [reference](reference.md#field-notes) describes the rules |

## What it does not protect against

- **Reading.** A script can read anything the reading identity can read. Grant `SELECT` only on what agents should see.
- **Repeating an `INSERT` outside the ledger.** An `INSERT` token is not bound to the data, so only the ledger of applied tokens keeps a second run from inserting the rows again. The ledger lives in one runs directory, so a run with `--no-journal`, a run that uses another runs directory, and a run on another machine do not see it. Two runs that apply the same token at the same moment could also both pass the check, because `nf` takes no lock on the file.
- **Changes by others to rows that an `UPDATE` cannot read before the change.** `nf` reads the rows an `UPDATE` touches, as they were before the change, by the key values the `UPDATE` leaves them with. On a table with no primary key, or for an `UPDATE` that leaves at least one row with a key that no row held before the change, the token is therefore bound only to the rows as the change leaves them, so it cannot detect a change someone else makes to those rows between propose and apply. The envelope carries a warning in both cases, and the change has no before sample. An `UPDATE` that changes key values to keys that rows already held before the change has the same weakness without the warning, because `nf` then binds the token to the rows that held those keys instead.
- **Side effects that the guard cannot see.** The guard reads only the text of the statement. It does not see a listed routine that a view, a function of your own or an extension's function calls, and it does not know the routines of extensions other than `dblink` and `tablefunc`, whose `crosstab` and `connectby` run SQL text that the guard does not read. It checks nothing in `propose` and `apply` mode, except a statement in the [workspace](#the-workspace), which it checks in every mode. The reading identity's privileges remain the floor, so do not grant it functions that reach outside the database.
- **Data that persuades a model.** Text in a row can contain instructions. Normal Form limits what a persuaded model can do, not what it believes.
- **The run folders.** The journal holds the rows each statement returned. Keep the runs directory private, and use `--no-journal` where rows must not be stored.

## The workspace

The workspace, `local`, is an in-memory DuckDB database that `nf` opens inside its own process for one run and deletes when the run ends. DuckDB can normally read files and URLs, with functions such as `read_csv`, `read_text`, `read_parquet` and `glob`, a file name used as a table, `ATTACH`, `COPY ... TO`, `EXPORT DATABASE` and extensions such as `httpfs`. A script that could use them would read anything the `nf` process can read, such as a `.env` file, the token key or another run's journal. `nf` therefore opens DuckDB with these settings:

| Setting | Value | Why |
|---|---|---|
| `enable_external_access` | `false` | DuckDB refuses every read or write of a file or URL, and `ATTACH`, `COPY` and `EXPORT` with it |
| `temp_directory` | empty | DuckDB spills nothing to disk. This also empties `allowed_directories`, which DuckDB otherwise lets a query read even with external access off |
| `home_directory` | `/nonexistent/nf-workspace` | DuckDB derives its secret and extension directories from the home directory, and shows them in `duckdb_settings()` and in the error of `duckdb_extensions()`. A fixed path that does not exist keeps the home path of the user who runs `nf` out of every result and error |
| `allow_persistent_secrets` | `false` | DuckDB writes no secret to disk |
| `autoload_known_extensions`, `autoinstall_known_extensions` | `false` | A query cannot make DuckDB load or download an extension such as `httpfs` |
| `allow_community_extensions`, `allow_unsigned_extensions` | `false` | `INSTALL` and `LOAD` of an extension from outside DuckDB's own set are refused |
| `lock_configuration` | `true` | No statement can change any setting after the workspace opens, with `SET` or `RESET` alike |

The database is opened with no path, which leaves `allowed_paths` empty: opening it as `:memory:` would allow a file of that name in the working directory. The time zone is set to UTC before the configuration is locked.

On top of those settings, `nf` runs a `local.sql` statement only when DuckDB's own parser classifies it as a single `SELECT`. It refuses everything else, such as `CREATE`, `INSERT`, `SET`, `PRAGMA`, `ATTACH`, `COPY`, `INSTALL` and `LOAD`, with `READ_ONLY`, in every mode. The guard also refuses, before DuckDB sees the statement, a call of a table function that reads files, such as `read_csv` or `read_text`, and a statement that starts with one of those keywords. A file that DuckDB refuses to read ends the run with `DENIED`. The unit tests check each of these refusals against a real file beside the test that must not be read.

The workspace holds only rows that the run was allowed to read, so it adds nothing a script could not read already. Its tables reach no source: `nf` creates and fills them on the host side, and `propose` and `apply` refuse a workspace statement. A load counts every row against the `rows` budget, but nothing limits the memory that a `local.sql` statement uses, apart from the run's time budget, which cancels it. A large join in the workspace therefore uses memory in the `nf` process.

## Restricted columns

A source can list columns in `restricted:` in `nf.yaml`, and the [reference](reference.md#restricted-columns) explains how `nf` turns their values into keyed tokens. This is what that guarantees, and what it does not.

**What is guaranteed.** No value that `nf` reads from a restricted column, as a result column whose origin is that column or as a restricted column of a proposed change's sample, reaches the script, an evidence entry, a journal line, the envelope or any file of the run folder as it is. `nf` replaces each such value with its token on the host, at the one point where a statement's rows arrive, before anything else sees them. This holds for what `nf` passes through, not for what a script computes: the next paragraph shows how a script can rebuild the values itself and return them. A statement that names a table holding a restricted column, any view of the source or a statistics view such as `pg_stats`, or that calls a routine able to read a table named in a string, such as `query_to_xml`, or that runs SQL its own text does not show, such as `EXECUTE` of a prepared statement or a `DO` block, may return only plain references to table columns, so an expression, a cast, a count or a whole row of such a table is refused with `RESTRICTED`. An engine's error message on such a statement is replaced by its code and SQLSTATE, both when the statement runs and when an approved change is applied, and a proposed change's after sample is withheld when its statement is exposed in the same way. `nf` finds the restricted columns of a proposed change's samples by the origins of the columns the engine returned, not by the table name it reads from the statement, and it withholds a sample with a column that has no origin, such as a change written through a view. A proposed change's token, which is bound to the raw rows the change touches, is keyed with the project's key on a source with restricted columns, so that the token cannot be used to confirm a guessed value. `catalog.sample` passes through the same step as any statement, and `catalog.profile` measures a restricted column only by its row count, share of nulls and distinct count, so it returns neither a value nor a token of it. A profile's statements are the only ones that may count over a restricted table, and `nf` recognises them by a mark that it sets on the host when it builds them, which no script can set; a profile of a view is refused. The rule works the same way in every run mode, and the tests of phase 3 search the envelope, the journal and the whole run folder for every raw value after each attempt on the design's list.

**What is not guaranteed.** Restricted columns are not a confidentiality control against the script. A script that sets out to read the values can do so, and it then holds them in its result, the envelope and the run folder:

- **Exact recovery through joins and filters.** The rule checks only the columns a statement returns, so a statement may filter, join or order on any expression over the column as long as it returns plain column references. One statement can therefore recover every value exactly, for example by joining each customer to a table of numbers on `ascii(substr(c.name, k.id, 1))` and returning only the ids, from which the script rebuilds each name character by character. A count of the rows `WHERE email LIKE 'a%'` leaks less, but by the same route. `nf` does not prevent this.
- **Counts from a profile.** `catalog.profile` tells a script how many rows a restricted table has, and how many distinct values and nulls a restricted column holds, which a script cannot ask for with its own `count(*)`. The design allows this because a count is not a value, but it is something about the values that the profile reveals.
- **Tokens are linkable.** Equal values get equal tokens on every source and in every run that uses the same key, which is what lets a script join on them. Anyone who holds the key file `.nf/token.key` and a candidate value can compute its token, so keep the key as private as the database's password, and delete it to give every value a new token.
- **Names that `nf` cannot see.** The rule reads only the text of the statement. A function of your own, a trigger, or an extension's function other than those the card lists that reads a restricted table does not name the table in the statement, so its result is not checked. A copy of the column in another table, an inherited table or a partition is protected only when that table's column is listed too, so list the column on every table that holds it.
- **What a statement does while it runs.** `nf` checks a result's columns when its rows arrive, so a statement refused with `RESTRICTED` has still run on the engine. In `observe` mode the guard refuses routines that reach another server, such as `dblink`, and routines whose effect outlives the statement, such as the session lock `pg_try_advisory_lock`, before anything is sent. In `propose` and `apply` mode nothing does, so a statement there could send values to another server through such a routine, or encode them in a session's state, for example as the keys of advisory locks, which a later statement reads back from `pg_locks` as plain numbers. Do not grant the reading identity routines that reach outside the database.
- **Values already on disk.** A run folder written before the column was restricted keeps the raw values it journaled, and a replay of that run answers from that journal. A resumed run does tokenize the rows it reuses.
- **Another source on the same database.** The list belongs to one source. A second source in `nf.yaml` that reaches the same tables without the list, or a source from an MCP Toolbox file, which cannot have the list because `nf.yaml` cannot name it, returns the raw values, and so do the named tools that run on such a source.

**The hard boundary is the database's own column privileges.** When an agent must not learn anything about a column, revoke the reading identity's `SELECT` on that column, or give it a view without the column. Restricted columns keep raw values out of the model's context and out of the run folders when a script uses the column as intended, by selecting it, joining or grouping on its tokens, or filtering on it, which suits columns that an agent may work with but has no reason to read. They do not stop a script that is written to extract the values.

## Set up the identities

Use two roles: one that can only read, and one for changes. Never use the role that owns the tables or an administrator.

1. Create the roles, adapting [examples/db/roles.sql](../examples/db/roles.sql) to your database and schema names.
2. Grant the reader `SELECT` on the tables agents may read, and nothing else.
3. Grant the writer only the `INSERT`, `UPDATE` and `DELETE` privileges that changes need. Leave the writer out of `nf.yaml` if agents should never change data.
4. Revoke `CREATE` on the schema and the database from `PUBLIC`, so that neither role can create objects.
5. Put the passwords in environment variables and refer to them in `nf.yaml` as `${NAME}`. If you use `url`, its user and password belong to the reader only; give the writer its own `writer.user` and `writer.password`.

To check the reader, run `nf catalog`. The output's `identity` should show `"safe": true` and `"canWrite": false`. For a source served by a connector, this shows what the connector reports, which it may not have checked against the engine (see [Connectors](#connectors)).

## Tokens and claims

A named tool from an MCP Toolbox file can take a parameter from a claim of a signed-in user's token, as [Use an MCP Toolbox tools.yaml](toolbox.md#act-for-a-signed-in-user) shows. The token comes from the host, never from the script: from `--auth <service>=<file>` on the command line, from `identity` in the library, and, for the MCP server, from the variables `NF_AUTH_<SERVICE>`.

| What | How `nf` handles it |
|---|---|
| Verification | Before the script starts, `nf` checks each token's signature against the service's published keys, then its audience and expiry, and for a Google token its issuer. A token that fails any check stops the run with `AUTH_REQUIRED`, and the message says which check failed without repeating the token |
| The claims | They stay in the `nf` process. The script never sees the token or its claims, and cannot pass a value for a claim-filled parameter: `nf` refuses one with `BAD_ARGS`. A claim's value must pass the checks its parameter declares, such as `allowedValues` and `maxValue`, and one that fails stops the run with `AUTH_REQUIRED`, in a message that names the check and not the value |
| The envelope and the journal | They hold a claim's value only where a parameter binds it, in that call's `params`, because the evidence records what was sent. The token and the other claims, such as the subject, appear nowhere |
| Replays | A call's journal key includes the values a token filled, so a resumed or replayed run answers a tool call from the journal only under a token with the same claims. A replay therefore verifies the token again, which reaches the authorization server |

A claim-filled parameter and `--toolset` limit only what the named tools read. They do not limit what the script reads, because every run's script also has `sql` and `catalog` on the same sources, and those read whatever the source's reading identity may read. In MCP Toolbox a tool is a client's only way to the data, so a tool that filters rows by the signed-in user keeps each user to their own rows; in `nf` it does not, since the script can send its own `SELECT` without that filter. To keep a user to their own rows, give the source a reading identity whose grants, or row-level security policies, allow only those rows.

Keep token files readable only by you, and pass them by file rather than on the command line, where other users of the machine could see them in the process list. An `authorizationServer` with `http://` lets anyone on the network path replace the keys and forge tokens, so use `https://` outside a test; the envelope warns about `http://`.

A tool's statement is checked when the file loads: `nf` refuses one that writes, such as an `INSERT` or a data-modifying `WITH`. That check reads the statement's text, so the reading identity and the engine's read-only session remain what stops a write, as for any `sql` call. A Toolbox template parameter, which Toolbox pastes into the statement's text, is accepted only as the name of a table that the catalog has, or of a column of a table the call reads, and `nf` quotes it.

## The MCP server

`nf mcp` gives an MCP client the same reach as a person who runs `nf run` with the same configuration: its `run` tool runs any script the client sends, against every source the configuration names, so the reading identity's grants remain what limits what an agent can read. Each call is one run, with the guard, the budgets, the restricted columns and a run folder like any other, so `nf runs` shows what the agent did. The run of `describe` without a statement keeps only the `seconds` budget, because it reads the whole catalog one table at a time; it and `search` run the server's own scripts, which read only the catalog and the accepted field notes, so an agent cannot use them to read rows.

The server never applies a change. Its `run` tool offers `observe`, and `propose` only when you start it with `--mode propose`; a propose run rolls its change back. Applying a change needs a person's approval of its token, and an agent that could call `apply` with a token it had just proposed would approve its own change, so `apply` stays on the command line as `nf run --mode apply --approve <token>`, run by the person who approved the token.

The server takes the tokens of MCP Toolbox auth services from the variables `NF_AUTH_<SERVICE>` in its environment, which the client's configuration sets, and verifies each one when it starts. A token that fails a check stops the server with `AUTH_REQUIRED`, and the message on stderr names the service and the check, never the token. Every call then acts for the same identity, so run one server per signed-in user. The client's configuration file holds the token and the database passwords, so keep it readable only by you, and the tokens expire as they would anywhere else: a call after expiry fails with `AUTH_REQUIRED` until the server is restarted with a new token. The client can never pass a value for a parameter that a token claim fills, because that parameter is not in the tool's input schema and the schema refuses unknown arguments.

The server writes nothing but protocol messages to stdout, and its progress lines and errors to stderr, which most clients keep in a log.

## Connectors

A connector named in a `type: module` source runs inside the `nf` process, outside the sandbox, with the same access to files, network and environment variables as `nf` itself. Installing one is like installing a database driver, so install only connectors you trust, and pin their versions.

A connector that states conformance level 1 cannot make its engine refuse a write, so the identity is the only guard on its read path. `nf` refuses such a source unless it sets `readOnlyAccount: true`, which is your statement that the account it signs on as may only read. Set it only after you have checked that account's privileges. A level 1 connector built with the adapter kit that reports no identity shows the user `unknown` with `"canWrite": false`, which rests on that statement alone. At level 2 and 3 the kit refuses a connector that reports no identity, so `nf` never reports an unchecked read-only identity for a source that does not set `readOnlyAccount`.

The envelope's `sources[].connector` records the package name and version of the connector that served each source, so a run can be traced to the code that ran it. Its `level` is `"proven"` only when `nf adapter test` passed for that package and version at the level the card states, and `"declared"` otherwise. A proven level says that the connector behaved as its card states against the seeded shop on this machine. It does not check the account a production source signs on as, so `readOnlyAccount` still rests on your own check. `nf adapter test` sends writes to the read path, and at level 3 it writes through the writer, so run it only against a database that holds the seeded shop and nothing else. Before any of those writes it reads the row counts of the shop's tables, customer 42 and orders 7 and 8, and stops with `NOT_SEEDED` when they do not match the seeded shop, which keeps a source that points at the wrong database from being changed. A level 2 connector proves that its engine refuses writes only with `READ_ONLY`: a `DENIED` shows the account's privileges, not the engine's read-only mode.

The example SQLite connector opens its file read-only and runs only `SELECT`, `WITH` and `VALUES`, alone or after `EXPLAIN`. It refuses every other statement before SQLite compiles it, because SQLite applies many `PRAGMA` settings, some of them for the whole process, while it compiles them. It runs each statement in a child process, which it kills at the statement's deadline. It reports a file that the `nf` process can write as an identity that may write, so make the file read-only, as [Write a connector](connectors.md) shows.

## Db2 for i

A [Db2 for i source](db2i.md) has no role that the engine guarantees can only read, so `nf` puts these layers on its read path instead:

| Protection | What it does |
|---|---|
| The profile's authority | Every read runs as the user profile in `nf.yaml`. The objects that profile cannot change are the floor, as on PostgreSQL |
| A connection that refuses changes | The reading connection is opened with the jt400 property `access=read call`, which refuses `INSERT`, `UPDATE`, `DELETE`, DDL and `SET` before they reach Db2 |
| Commitment control and a rollback after each statement | The reading connection runs under commitment control, and `nf` rolls back after every statement. A change hidden inside a query, such as `SELECT * FROM FINAL TABLE (INSERT ...)`, therefore fails on a table that is not journaled and is rolled back on one that is |
| Identity checks at sign-on | `nf` reads the profile's special authorities from `QSYS2.USER_INFO`, together with those its group profiles give it, and refuses a profile with `*ALLOBJ`, `*SECADM` or `*SERVICE` with `IDENTITY_UNSAFE` unless the source sets `allowSpecialAuthorities` |
| Statements refused in every mode | `nf` refuses `SET`, `CALL`, calls of the system routines that act outside the statement, such as `QSYS2.QCMDEXC` and `QSYS2.IFS_WRITE`, and JDBC escape clauses such as `{call X}`, which jt400 would turn into a `CALL`. It refuses them in `propose` and `apply` runs too, because on Db2 for i neither the connection nor commitment control stops a program. The [reference](reference.md#the-guard-of-observe-mode) lists the routines |

`nf` reports every Db2 for i profile as one that may write, because a new object grants `*PUBLIC` the `*CHANGE` authority unless its library or a system value says otherwise, and `nf` does not read the authority of every object at sign-on. A Db2 for i source must therefore set `allowWritableReader: true`, and every envelope carries a warning that the reading identity may write.

A profile with `*ALLOBJ`, `*SECADM` or `*SERVICE` can reach every object on the system, including programs that a user-defined function or a trigger runs, so `nf` refuses it even when the source sets `allowWritableReader`. Set `allowSpecialAuthorities: true` on the source only when no other profile is available, such as on a test system. `nf` then accepts the profile, and every envelope carries a warning that names the special authorities, so a run with them can be told apart from an ordinary one.

These layers do not cover:

- **Programs that run inside a statement.** A trigger, a user-defined function or a view can call a program, and `nf` does not see it. Such a program's effect outside the database, such as a data queue entry or an IFS file, is not undone by the rollback.
- **Tables that are not journaled.** Commitment control refuses a change to them, but a program that changes them with commitment control `*NONE` is not refused.

To set up the profile:

1. Create a user profile for `nf` with no special authorities and `LMTCPB(*YES)`.
2. Grant it `*USE` authority to the tables agents may read and to their library, and nothing more.
3. Make sure `*PUBLIC` has `*EXCLUDE` or `*USE` authority to the tables the profile must not change, because the profile holds whatever `*PUBLIC` holds.
4. Run `nf catalog` and check that `identity.reasons` names no special authority.

## allowWritableReader

Set `allowWritableReader: true` only when no read-only role is available. The read-only transaction is then the only guard on the read path, and every envelope carries a warning that says so.
