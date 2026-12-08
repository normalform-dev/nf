# Security

`nf` puts its safety in the connection, not in instructions to the agent. Every source is read-only unless its config says `readOnly: false`, and the database or its driver refuses the write. This page says what that protects on each driver and how to lock a source down further.

## What read-only does

| Driver | How `nf` enforces it | What gets through |
|---|---|---|
| `postgres` | Runs each statement inside `BEGIN TRANSACTION READ ONLY` and rolls it back. Sends one statement at a time, so `COMMIT; UPDATE ...` fails | Nothing that writes. Functions that act outside the database (such as `dblink`) depend on the user's grants |
| `db2i` | Opens the connection with the JDBC property `access=read only`, which refuses every statement but a query, including `CALL` | A query can call `QSYS2.QCMDEXC`, which runs any CL command the user profile is allowed to run |
| `command` | Does nothing itself; `readOnly` is not allowed | Whatever the client and the database user allow |

A refused write fails with the database's error and exit code 1:

```console
$ nf sql shop --json "UPDATE orders SET status = 'x' WHERE id = 1"
nf: error: cannot execute UPDATE in a read-only transaction [SQLSTATE 25006]
```

## What read-only does not protect

- **The credentials.** The agent's shell can read `nf.yaml` and `.env`. If the database user can write, an agent set on writing can connect with those credentials some other way. `readOnly` guards against mistakes, not against intent.
- **Db2 for i system commands.** `QSYS2.QCMDEXC` gets past `access=read only`, as described above.
- **Stopped calls on IBM i.** When `nf` is killed (a timeout or Ctrl-C), the statement keeps running on the IBM i. PostgreSQL stops it when it notices the connection is gone.
- **What `nf` keeps on disk.** `.nf/<source>/` beside `nf.yaml` holds the text of every statement run through `nf` and, after `nf learn`, profiled values: column ranges and the top values of low-cardinality columns. The log never stores row values or parameter values, and keeps an error's message only for SQLSTATE class 42, but a literal written into the SQL text is stored as written. The `.nf` folder ignores itself in git; delete it to remove everything `nf` has learned. `nf learn`, `nf about` and `nf path` query the source on a read-only connection of their own, even when the source sets `readOnly: false`.
- **SQL in command sources.** A `command` source can't bind parameters, so a script that puts user input into its SQL must quote it.

## Lock a source down

To make a source read-only regardless of what the agent does, give it a database user that can only read:

1. **PostgreSQL:** create a role with `SELECT` on the tables the agent needs and nothing else. Leave `readOnly` at its default as a second layer.
2. **Db2 for i:** use a user profile without `*ALLOBJ` or `*SECADM` special authority and with only `*USE` authority to the libraries the agent queries. This is the only way to close the `QCMDEXC` gap.
3. **Command sources:** add the client's read-only flag, such as `sqlite3 -readonly` or `duckdb -readonly`, and connect as a user granted only `SELECT` where the database has users (MySQL and others).
4. **Secrets:** keep passwords in `.env` or the environment, never in `nf.yaml`, and leave `.env` out of version control.

> **Warning:** a source with `readOnly: false` commits each statement as soon as it runs. There is no dry run. Give an agent a writable source only where your agent harness asks you before it runs each command.

## Allowing writes

Set `readOnly: false` on a source whose user may write:

```yaml
sources:
  shop_admin:
    driver: postgres
    url: postgres://writer:${WRITER_PASSWORD}@db.example.com:5432/shop
    readOnly: false
```

Keep it as a separate source from the read-only one, so the agent has to name it to write.
