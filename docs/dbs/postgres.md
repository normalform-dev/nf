# PostgreSQL

This page connects `nf` to a PostgreSQL database of your own and runs a first query against it. You create a role that can only read, add the database to `nf.yaml` as a source, and check that `nf` accepts the role. To try `nf` on a sample database first, follow the [quickstart](../quickstart.md), which starts one in a container.

`nf` reaches PostgreSQL with its own adapter, through node-postgres, so it needs nothing besides Node.js.

| | |
|---|---|
| Source type | `type: postgres` |
| Driver | node-postgres, built into `nf` |
| Level | 3 with a writer identity, which reads, describes, explains and proposes changes. 2 without one, which reads, describes and explains |
| Status | Native: the PostgreSQL adapter is built into `nf` |

## What you need

- `nf` built as the [quickstart](../quickstart.md#build-nf) describes.
- A PostgreSQL database that this machine can reach, which `psql -h <host> -d <database>` shows.
- A role that can create roles and grant privileges on that database, or an administrator who runs the SQL below for you.

## Set up the identity

`nf` reads as a role that holds only `SELECT`, and proposes changes as a second role. Never use the role that owns the tables, or a superuser.

Create the two roles, replacing `sales` with your database and the passwords with your own:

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

Grant the reader only the tables that agents may read, and leave out `nf_writer` if agents should never change data. [examples/db/roles.sql](../../examples/db/roles.sql) is the version the sample database uses, with default privileges for tables created later.

## Add the source

Save an `nf.yaml` at the top of your project, replacing `db.example.com` and `sales` with your own:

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

Each `${NAME}` takes its value from an environment variable, so put the passwords there before you run `nf`, or in a `.env` file in the project, which `nf` reads for the variables the shell does not set. `nf` looks for `nf.yaml` in the current folder and each parent up to the top of the git repository, so commands run inside the project need no `--config`. The [reference](../reference.md#fields) lists the other fields, such as `url`, `poolSize` and `statementTimeoutMs`.

## Check the connection

Ask `nf` to sign on and judge the reading role:

```bash
nf sources --check
```

The source's entry shows the role and the level:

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

`"ok": true` means that `nf` signed on, and `"safe": true` with `"can_write": false` means that the role holds no write privilege, so a run accepts it.

## Run a first query

List the tables that the reader can see:

```bash
nf catalog
```

Then run a script from standard input:

```bash
nf run - <<'EOF'
export const meta = { name: "first-query", description: "Who nf signs on as, and where" } satisfies ScriptMeta;
export default async function () {
  return await sql`SELECT current_user AS reader, current_database() AS database, version() AS version`;
}
EOF
```

The envelope's `result` holds one row with `nf_reader`, your database's name and the server's version, and `evidence` holds the statement that ran.

## How nf keeps reads safe

Every read runs as the reader, in a session that starts read-only, and alone in a read-only transaction that `nf` rolls back. In `observe` mode, `nf` also refuses a statement that calls a routine whose effect outlives the transaction, such as `dblink` or `pg_advisory_lock`. A change runs as the writer only in `propose` or `apply` mode, and commits only when a person approves its token. [Security](../security.md#what-protects-a-run) describes each layer.

## Limits and differences

PostgreSQL is the engine that the quickstart, the guides and the example scripts use, so every feature of `nf` works on it as those pages show. `nf` refuses to read as a superuser, or as a member of `pg_execute_server_program`, `pg_read_server_files` or `pg_write_server_files`, in every case.

## Troubleshooting

| What you see | Fix |
|---|---|
| `connect ECONNREFUSED` | Start the database, or fix `host` and `port` |
| `password authentication failed for user "nf_reader"` | Set the variable that `password` reads |
| `database "sales" does not exist` | Fix `database` |
| `IDENTITY_MAY_WRITE` | The reader holds `INSERT`, `UPDATE`, `DELETE` or `TRUNCATE` on a table, or `CREATE` on a schema or the database. Revoke it |
| `IDENTITY_UNSAFE` | The reader is a superuser or a member of a server-file role. Use a role without them |

[Troubleshooting](../troubleshooting.md) covers the errors that every source shares.

## Next steps

- [Answer a question](../guides/answer-a-question.md) writes and checks a script of your own.
- [Change data](../guides/change-data.md) proposes a change as the writer, which a person approves.
- [Security](../security.md) explains what a run cannot do, and what it does not protect against.
