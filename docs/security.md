# Security

This page explains what keeps a Normal Form run from changing a database, what it does not protect against, and how to set up the two database identities.

## What protects a run

| Protection | What it does |
|---|---|
| The reading identity | Every read runs as a role that holds only `SELECT`. This is the floor: if every other layer failed, the database would still refuse the write |
| A read-only transaction | Every statement runs in its own `BEGIN TRANSACTION READ ONLY`, which is rolled back afterwards. A setting a statement changes is rolled back with it |
| Identity checks at sign-on | `nf` refuses to read as a superuser or as a member of `pg_execute_server_program`, `pg_read_server_files` or `pg_write_server_files`, because those can run programs or touch server files even in a read-only transaction. It also refuses a reading identity that can write, unless the source sets `allowWritableReader` |
| The run mode | A run starts in `observe` unless the caller asks for more. Only `propose` and `apply` reach the writer identity, and the script cannot change the mode |
| Approval | `apply` commits only a change whose token the caller passed with `--approve`. The token is bound to the statement, its parameters, and for `UPDATE` and `DELETE` the rows it returns, and it applies once per run |
| The sandbox | The script runs in QuickJS with no network, no file system, no clock and no randomness, within 64 MB of memory and 2 seconds of CPU between calls |
| Budgets | Limits on statements, rows, time, estimated rows and result size stop a runaway script |

## What it does not protect against

- **Reading.** A script can read anything the reading identity can read. Grant `SELECT` only on what agents should see.
- **Repeating an `INSERT` across runs.** An `INSERT` token is not bound to the data, so a caller that starts a second run with the same approved token inserts the rows again.
- **Data that persuades a model.** Text in a row can contain instructions. Normal Form limits what a persuaded model can do, not what it believes.
- **The run folders.** The journal holds the rows each statement returned. Keep the runs directory private, and use `--no-journal` where rows must not be stored.

## Set up the identities

Use two roles: one that can only read, and one for changes. Never use the role that owns the tables or an administrator.

1. Create the roles, adapting [examples/db/roles.sql](../examples/db/roles.sql) to your database and schema names.
2. Grant the reader `SELECT` on the tables agents may read, and nothing else.
3. Grant the writer only the `INSERT`, `UPDATE` and `DELETE` privileges that changes need. Leave the writer out of `nf.yaml` if agents should never change data.
4. Revoke `CREATE` on the schema and the database from `PUBLIC`, so that neither role can create objects.
5. Put the passwords in environment variables and refer to them in `nf.yaml` as `${NAME}`.

To check the reader, run `nf catalog`. The output's `identity` should show `"safe": true` and `"canWrite": false`.

## allowWritableReader

Set `allowWritableReader: true` only when no read-only role is available. The read-only transaction is then the only guard on the read path, and every envelope carries a warning that says so.
