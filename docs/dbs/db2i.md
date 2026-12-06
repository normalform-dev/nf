# Db2 for i

This page connects `nf` to Db2 for i on an IBM i and runs a first query there. You choose where the Mapepire server runs, add the IBM i to `nf.yaml` as a source, and check that `nf` accepts the user profile.

`nf` reaches Db2 for i through Mapepire, a server that holds a JDBC connection over the IBM Toolbox for Java driver (jt400). Either `nf` starts its own Mapepire server on your machine, or it connects to a Mapepire server that already runs on the IBM i.

| | |
|---|---|
| Source type | `type: mapepire` with `engine: db2i` |
| Driver | jt400, in `nf`'s Mapepire server on your machine or in the Mapepire server on the IBM i |
| Level | 2: reads, describes and explains. Db2 for i has no `RETURNING` clause on `UPDATE` and `DELETE`, which proposing a change needs |
| Status | Native: the Db2 for i adapter is built into `nf` |

## What you need

- `nf` built as the [quickstart](../quickstart.md#build-nf) describes, in a clone of this repository.
- An IBM i whose database host server is running, which you can start with `STRHOSTSVR SERVER(*DATABASE)`.
- A user profile and its password on that IBM i.
- For example 1, the JDBC driver on your machine: Java 8 or later (`java -version`), Maven 3 (`mvn -version`), and git with read access to `github.com/normalform-dev/nf-jdbc-bridge`.
- For example 2, the Mapepire server on the IBM i: the server running, which listens on port 8076 unless its administrator chose another.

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

Then follow one of the two examples below. Both add the same IBM i as the source `ibmi`, and they differ only in where the Mapepire server runs.

### Example 1: connect with the JDBC driver on your machine

In this example, `nf` starts its own Mapepire server as a Java process on your machine, and that server loads the jt400 driver and opens the connection to the IBM i. Nothing needs to run on the IBM i besides the database host server.

Build the server and fetch the driver:

```bash
scripts/build-mapepire.sh
```

The script writes `mapepire-server.jar` and `jt400.jar` to `.nf/mapepire` in the repository. Add the source to `nf.yaml`, replacing `ibmi.example.com`:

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
    jar: .nf/mapepire/mapepire-server.jar
    driver: .nf/mapepire/jt400.jar
```

`jar` and `driver` name the two files that the script wrote, relative to the folder that holds `nf.yaml`. This example sets them to make the files visible, but you can leave both out when `nf.yaml` is in the repository, because `nf` looks in `.nf/mapepire` by default.

### Example 2: connect to the Mapepire server on the IBM i

In this example, a Mapepire server already runs on the IBM i, and `nf` connects to it over a secure WebSocket with mapepire-js. You build nothing and need no Java on your machine. Add the source to `nf.yaml`, replacing `ibmi.example.com`:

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

The `server` map is what chooses this way, and a source with `server` cannot also set `jar` or `driver`. `host` must be a name that the server's certificate lists. When a public certificate authority did not sign the certificate, save it as a PEM file and set `ca` under `server` to its path, relative to the folder that holds `nf.yaml`:

```yaml
    server:
      port: 8076
      ca: certs/ibmi.pem
```

In both examples, `library` is the library that unqualified table names refer to. `allowWritableReader: true` is required, because `nf` cannot prove that a Db2 for i profile may only read, as [Security](../security.md#db2-for-i) explains. The [reference](../reference.md#fields) lists the other fields.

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

To run the example scripts, load the sample shop into its own library with `node examples/mapepire/seed-ibmi.mjs`, which also needs `DB2i_HOST` set. It drops and recreates the four shop tables in `NFSCRATCH`, so point `NF_IBMI_LIBRARY` at a library that holds nothing you want to keep.

## How nf keeps reads safe

The reading connection refuses `INSERT`, `UPDATE`, `DELETE`, DDL and `SET` sent as SQL. Every statement runs under commitment control, and `nf` rolls back after each one. A `CALL`, including `QSYS2.QCMDEXC`, runs with the profile's authority, so the profile is the command surface. To keep agents away from particular statements or routines, list them under the source's `block`, as [Security](../security.md#db2-for-i) shows.

## Limits and differences

- Unquoted names fold to upper case, and a result column whose name has no lower-case letter arrives in lower case, so `SELECT name AS region` gives the key `region`.
- `GROUP BY` takes expressions, not positions. Use `sql.limit(n)` to limit rows.
- `explain()` gives no row estimate, so the `estimatedRows` budget does not apply.
- `nf` refuses `SET` and JDBC escape clauses such as `{fn UCASE(x)}` in every mode.
- Through the Mapepire server on the IBM i, `describe()` gives no `scale` for a decimal column. A statement that passes its deadline is cancelled with `QSYS2.CANCEL_SQL`, and one that does not stop for the cancel runs on after the run ends.

## Troubleshooting

| What you see | Fix |
|---|---|
| `sources.ibmi.jar: ... does not exist` | Run `scripts/build-mapepire.sh`, or set `jar` and `driver` to where the jars are |
| `Password is incorrect` | Set `DB2i_PASS` again |
| `Hostname/IP does not match certificate's altnames` | Set `host` to the name after `DNS:` in the message |
| `self-signed certificate` | Save the server's certificate as a PEM file and set `server.ca` |
| `IDENTITY_UNSAFE` | The profile has `*ALLOBJ`, `*SECADM` or `*SERVICE`. Use another profile |

## Next steps

- [Security](../security.md#db2-for-i) explains each layer and how to block commands.
- [Answer a question](../guides/answer-a-question.md) writes and checks a script of your own.
- [JDBC through Mapepire](jdbc.md) explains the bridge that `nf` starts on your machine.
