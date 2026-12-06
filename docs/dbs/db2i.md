# Db2 for i

`nf` connects to Db2 for i with its own adapter, which talks to the Mapepire server on the IBM i over a secure WebSocket.

| | |
|---|---|
| Source type | `type: mapepire` with `engine: db2i` |
| Level | 2: reads, describes and explains. Db2 for i has no `RETURNING` on `UPDATE` and `DELETE`, which proposing a change needs |
| Status | Native |

## What you need

- `nf` built as the [quickstart](../quickstart.md#build-nf) describes.
- The Mapepire server running on the IBM i, by default on port 8076.
- A user profile and its password on that IBM i.

## Set up the identity

`nf` reads as the profile in `nf.yaml`, and that profile's authority limits what a `CALL`, a CL command or a system service can do. Set up a profile for `nf` alone:

1. Create it with no special authorities and `LMTCPB(*YES)`.
2. Grant it `*USE` on the tables agents may read and on their library, and nothing more.
3. Give `*PUBLIC` `*EXCLUDE` or `*USE` on tables the profile must not change, because the profile holds whatever `*PUBLIC` holds.

`nf` refuses a profile with `*ALLOBJ`, `*SECADM` or `*SERVICE` unless the source sets `allowSpecialAuthorities: true`, which is for test systems only.

## Add the source

Put the profile in the environment, or in a `.env` file in the project:

```bash
export DB2i_USER=NFREADER
read -rs DB2i_PASS && export DB2i_PASS
```

Add the source to `nf.yaml`, replacing `ibmi.example.com`:

```yaml
sources:
  ibmi:
    type: mapepire
    engine: db2i
    host: ibmi.example.com
    user: ${DB2i_USER}
    password: ${DB2i_PASS}
    library: NFSCRATCH
    allowWritableReader: true
    server:
      port: 8076
      ca: certs/ibmi.pem
```

| Field | What it does |
|---|---|
| `host` | The IBM i. It must be a name that the server's certificate lists |
| `library` | The library that unqualified table names refer to |
| `allowWritableReader` | Required, because `nf` cannot prove that a Db2 for i profile only reads. [Security](../security.md#db2-for-i) explains why |
| `server.port` | The port the Mapepire server listens on |
| `server.ca` | The server's certificate as a PEM file, relative to `nf.yaml`. Leave it out when a public certificate authority signed the certificate |

To get the certificate and the names it lists, run `openssl s_client -connect ibmi.example.com:8076 -showcerts </dev/null`. The [reference](../reference.md#fields) lists the other fields.

## Check the connection

```bash
nf sources --check
```

The source shows `"ok": true`:

```json
{
  "name": "ibmi",
  "type": "mapepire",
  "engine": "db2i",
  "level": 2,
  "check": {
    "ok": true,
    "identity": { "user": "NFREADER", "safe": false, "can_write": true, "reasons": ["a Db2 for i profile may change any table whose authority allows it (*PUBLIC is *CHANGE by default)"] },
    "warnings": ["source ibmi: the reading identity NFREADER may write; only the engine's read-only transaction guards the read path"]
  }
}
```

Every Db2 for i profile shows `"can_write": true` and this warning. The source accepts it because it sets `allowWritableReader`.

## Run a first query

```bash
nf run - <<'EOF'
export const meta = { name: "first-query", description: "The system nf signed on to" } satisfies ScriptMeta;
export default async function () {
  return await sql`SELECT HOST_NAME, TOTAL_JOBS_IN_SYSTEM FROM QSYS2.SYSTEM_STATUS_INFO_BASIC`;
}
EOF
```

The envelope's `result` holds the system's name and job count. `sources[].job` names the database job the reader runs in.

## How nf keeps reads safe

- The reading connection refuses `INSERT`, `UPDATE`, `DELETE`, DDL and `SET`.
- Every statement runs under commitment control, and `nf` rolls back after each one.
- A `CALL`, including `QSYS2.QCMDEXC`, runs with the profile's authority. To block statements or routines, list them under the source's `block`, as [Security](../security.md#db2-for-i) shows.

## Limits

- Unquoted names fold to upper case, and a result column whose name has no lower-case letter arrives in lower case, so `SELECT name AS region` gives the key `region`.
- `GROUP BY` takes expressions, not positions. Use `sql.limit(n)` to limit rows.
- `explain()` gives no row estimate, so the `estimatedRows` budget does not apply.
- `describe()` gives no `scale` for a decimal column.
- `nf` refuses `SET` and JDBC escapes such as `{fn UCASE(x)}`.
- A statement past its deadline is cancelled with `QSYS2.CANCEL_SQL`. One that ignores the cancel runs on after the run ends.

## Troubleshooting

| What you see | Fix |
|---|---|
| `ECONNREFUSED` or a timeout | Start the Mapepire server, or fix `server.port` |
| `Password is incorrect` | Set `DB2i_PASS` again |
| `Hostname/IP does not match certificate's altnames` | Set `host` to the name after `DNS:` in the message |
| `self-signed certificate` | Set `server.ca` |
| `IDENTITY_UNSAFE` | Use a profile without `*ALLOBJ`, `*SECADM` or `*SERVICE` |

## Next steps

- [Security](../security.md#db2-for-i) explains each layer and how to block commands.
- [Answer a question](../guides/answer-a-question.md) writes and checks a script of your own.
