# Db2 for i

This page connects `nf` to Db2 for i on an IBM i with `nf`'s native Db2 for i adapter, and runs a first query there. You set up a user profile for `nf`, add the IBM i to `nf.yaml` as a source, and check that `nf` accepts the profile.

| | |
|---|---|
| Source type | `type: mapepire` with `engine: db2i` |
| Adapter | `nf`'s native Db2 for i adapter, which connects to the Mapepire server on the IBM i over a secure WebSocket |
| Level | 2: reads, describes and explains. Db2 for i has no `RETURNING` clause on `UPDATE` and `DELETE`, which proposing a change needs |
| Status | Native: the Db2 for i adapter is built into `nf` |

## What you need

- `nf` built as the [quickstart](../quickstart.md#build-nf) describes.
- An IBM i with the Mapepire server running on it. The server listens on port 8076 unless its administrator chose another.
- A user profile and its password on that IBM i.

## Set up the identity

`nf` reads as the user profile in `nf.yaml`, and that profile's authority is what limits a `CALL`, a CL command or a system service. Set up a profile for `nf` alone:

1. Create a user profile with no special authorities and `LMTCPB(*YES)`.
2. Grant it `*USE` authority to the tables agents may read and to their library, and nothing more.
3. Make sure `*PUBLIC` has `*EXCLUDE` or `*USE` authority to the tables the profile must not change, because the profile holds whatever `*PUBLIC` holds.

`nf` refuses a profile with `*ALLOBJ`, `*SECADM` or `*SERVICE` unless the source sets `allowSpecialAuthorities: true`, which is meant for test systems only.

## Add the source

Put the profile in your shell's environment, replacing `NFREADER` with your own:

```bash
export DB2i_USER=NFREADER
read -rs DB2i_PASS && export DB2i_PASS
```

You can instead put `DB2i_USER` and `DB2i_PASS` in a `.env` file in the project, which `nf` finds as it finds `nf.yaml`. Keep `.env` out of the repository.

Add the IBM i to `nf.yaml` as the source `ibmi`, replacing `ibmi.example.com` with your system's name:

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
```

`library` is the library that unqualified table names refer to. `allowWritableReader: true` is required, because `nf` cannot prove that a Db2 for i profile may only read, as [Security](../security.md#db2-for-i) explains. Set `server.port` to the port the server listens on. The [reference](../reference.md#fields) lists the other fields.

`host` must be a name that the server's certificate lists. When a public certificate authority did not sign the certificate, save it as a PEM file and set `ca` under `server` to its path, relative to the folder that holds `nf.yaml`:

```yaml
    server:
      port: 8076
      ca: certs/ibmi.pem
```

`openssl s_client -connect ibmi.example.com:8076 -showcerts </dev/null` prints the server's certificate in PEM form and the names it lists.

## Check the connection

Ask `nf` to sign on and judge the profile:

```bash
nf sources --check
```

The source's entry shows the profile and the level:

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

`"ok": true` means that `nf` signed on. Every Db2 for i profile shows `"can_write": true` and this warning, and the source accepts it because it sets `allowWritableReader`.

## Run a first query

Run a script from standard input:

```bash
nf run - <<'EOF'
export const meta = { name: "first-query", description: "The system nf signed on to" } satisfies ScriptMeta;
export default async function () {
  return await sql`SELECT HOST_NAME, TOTAL_JOBS_IN_SYSTEM FROM QSYS2.SYSTEM_STATUS_INFO_BASIC`;
}
EOF
```

The envelope's `result` holds one row with the system's name and job count. `sources[].job` names the database job the reader runs in, which `WRKACTJOB` shows while the run lasts.

## How nf keeps reads safe

The reading connection refuses `INSERT`, `UPDATE`, `DELETE`, DDL and `SET` sent as SQL. Every statement runs under commitment control, and `nf` rolls back after each one. A `CALL`, including `QSYS2.QCMDEXC`, runs with the profile's authority, so the profile is the command surface. To keep agents away from particular statements or routines, list them under the source's `block`, as [Security](../security.md#db2-for-i) shows.

## Limits and differences

- Unquoted names fold to upper case, and a result column whose name has no lower-case letter arrives in lower case, so `SELECT name AS region` gives the key `region`.
- `GROUP BY` takes expressions, not positions. Use `sql.limit(n)` to limit rows.
- `explain()` gives no row estimate, so the `estimatedRows` budget does not apply.
- `describe()` gives no `scale` for a decimal column.
- `nf` refuses `SET` and JDBC escape clauses such as `{fn UCASE(x)}` in every mode.
- A statement that passes its deadline is cancelled with `QSYS2.CANCEL_SQL`, and one that does not stop for the cancel runs on after the run ends.

## Troubleshooting

| What you see | Fix |
|---|---|
| `ECONNREFUSED` or a timeout | Check that the Mapepire server runs on the IBM i and that `server.port` is the port it listens on |
| `Password is incorrect` | Set `DB2i_PASS` again |
| `Hostname/IP does not match certificate's altnames` | Set `host` to the name after `DNS:` in the message |
| `self-signed certificate` | Save the server's certificate as a PEM file and set `server.ca` |
| `IDENTITY_UNSAFE` | The profile has `*ALLOBJ`, `*SECADM` or `*SERVICE`. Use another profile |

## Next steps

- [Security](../security.md#db2-for-i) explains each layer and how to block commands.
- [Answer a question](../guides/answer-a-question.md) writes and checks a script of your own.
