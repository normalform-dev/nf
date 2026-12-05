# Security

This page explains what keeps a Normal Form run from changing a database, what it does not protect against, and how to set up the two database identities.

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

## Set up the identities

Use two roles: one that can only read, and one for changes. Never use the role that owns the tables or an administrator.

1. Create the roles, adapting [examples/db/roles.sql](../examples/db/roles.sql) to your database and schema names.
2. Grant the reader `SELECT` on the tables agents may read, and nothing else.
3. Grant the writer only the `INSERT`, `UPDATE` and `DELETE` privileges that changes need. Leave the writer out of `nf.yaml` if agents should never change data.
4. Revoke `CREATE` on the schema and the database from `PUBLIC`, so that neither role can create objects.
5. Put the passwords in environment variables and refer to them in `nf.yaml` as `${NAME}`. If you use `url`, its user and password belong to the reader only; give the writer its own `writer.user` and `writer.password`.

To check the reader, run `nf catalog`. The output's `identity` should show `"safe": true` and `"canWrite": false`. For a source served by a connector, this shows what the connector reports, which it may not have checked against the engine (see [Connectors](#connectors)).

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
