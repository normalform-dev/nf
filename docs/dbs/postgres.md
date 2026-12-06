# PostgreSQL

`nf` connects to PostgreSQL with its own adapter, built on node-postgres, so it needs nothing besides Node.js. To try `nf` on a sample database first, follow the [quickstart](../quickstart.md).

| | |
|---|---|
| Source type | `type: postgres` |
| Level | 3 with a writer identity, which can propose changes. 2 without one |
| Status | Native |

## What you need

- `nf` built as the [quickstart](../quickstart.md#build-nf) describes.
- A PostgreSQL database that this machine can reach.
- A role that can create roles and grant privileges, or an administrator who runs the SQL below.

## Set up the identity

`nf` reads as a role that holds only `SELECT`, and proposes changes as a second role. Never use the table owner or a superuser.

Create both roles, replacing `sales` and the passwords:

```sql
CREATE ROLE nf_reader LOGIN PASSWORD '<reader password>' NOSUPERUSER NOCREATEDB NOCREATEROLE;
CREATE ROLE nf_writer LOGIN PASSWORD '<writer password>' NOSUPERUSER NOCREATEDB NOCREATEROLE;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON DATABASE sales FROM PUBLIC;
GRANT CONNECT ON DATABASE sales TO nf_reader, nf_writer;
GRANT USAGE ON SCHEMA public TO nf_reader, nf_writer;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO nf_reader;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO nf_writer;
```

- Grant the reader only the tables that agents may read.
- Leave out `nf_writer` if agents should never change data.
- [examples/db/roles.sql](../../examples/db/roles.sql) also sets default privileges for tables created later.

## Add the source

Save `nf.yaml` at the top of your project, replacing `db.example.com` and `sales`:

```yaml
sources:
  sales:
    type: postgres
    host: db.example.com
    port: 5432
    database: sales
    user: nf_reader
    password: ${NF_READER_PASSWORD}
    ssl: true
    writer:
      user: nf_writer
      password: ${NF_WRITER_PASSWORD}
```

- `${NAME}` reads an environment variable. `nf` also reads a `.env` file in the project.
- `nf` finds `nf.yaml` in the current folder or a parent, up to the top of the git repository.
- The [reference](../reference.md#fields) lists the other fields, such as `url`, `poolSize` and `statementTimeoutMs`.

## Check the connection

```bash
nf sources --check
```

The source shows `"ok": true`, and `"safe": true` means the reader cannot write:

```json
{
  "name": "sales",
  "type": "postgres",
  "engine": "postgresql",
  "level": 3,
  "check": {
    "ok": true,
    "identity": { "user": "nf_reader", "safe": true, "can_write": false, "reasons": [] },
    "warnings": []
  }
}
```

## Run a first query

`nf catalog` lists the tables the reader can see. Then run a script:

```bash
nf run - <<'EOF'
export const meta = { name: "first-query", description: "Who nf signs on as, and where" } satisfies ScriptMeta;
export default async function () {
  return await sql`SELECT current_user AS reader, current_database() AS database, version() AS version`;
}
EOF
```

The envelope's `result` holds `nf_reader`, the database's name and the server's version.

## How nf keeps reads safe

- Every read runs as the reader, in a read-only transaction that `nf` rolls back.
- In `observe` mode, `nf` refuses routines whose effect outlives the transaction, such as `dblink` or `pg_advisory_lock`.
- A change runs as the writer only in `propose` or `apply` mode, and commits only when a person approves it.
- `nf` refuses a reader that is a superuser or a member of `pg_execute_server_program`, `pg_read_server_files` or `pg_write_server_files`.

[Security](../security.md#what-protects-a-run) describes each layer.

## Troubleshooting

| What you see | Fix |
|---|---|
| `connect ECONNREFUSED` | Start the database, or fix `host` and `port` |
| `password authentication failed for user "nf_reader"` | Set `NF_READER_PASSWORD` |
| `database "sales" does not exist` | Fix `database` |
| `IDENTITY_MAY_WRITE` | Revoke the reader's `INSERT`, `UPDATE`, `DELETE`, `TRUNCATE` or `CREATE` |
| `IDENTITY_UNSAFE` | Use a role that is not a superuser or a member of a server-file role |

[Troubleshooting](../troubleshooting.md) covers errors that every source shares.

## Next steps

- [Answer a question](../guides/answer-a-question.md) writes and checks a script of your own.
- [Change data](../guides/change-data.md) proposes a change that a person approves.
