# JDBC through Mapepire

This page builds the JDBC bridge that `nf` uses for databases it reaches through a JDBC driver, adds such a database to `nf.yaml`, and runs a first query. The example is PostgreSQL through its JDBC driver (pgjdbc), because the sample database from the [quickstart](../quickstart.md) is all it needs.

A `mapepire` source makes `nf` start its own build of the Mapepire server as a Java process on your machine. That server loads the database's JDBC driver and answers `nf` over standard input and output, so it opens no port. An engine profile tells `nf` the database's dialect and how to keep reads read-only.

| | |
|---|---|
| Source type | `type: mapepire` with an `engine` |
| Driver | The engine's JDBC driver, loaded by `nf`'s Mapepire server |
| Engines | `db2i`, which reaches Db2 for i with the IBM Toolbox for Java driver (jt400) on your machine, and `postgresql`, which tests the JDBC path |
| Level | That of the engine: 2 for `db2i`, and 3 for `postgresql` with a writer identity |
| Status | Experimental. The native ways to reach these databases are [Db2 for i](db2i.md), through the Mapepire server on the IBM i, and [`type: postgres`](postgres.md) |

No other engine has a profile yet, so another JDBC database cannot be a `mapepire` source. Reach it through a [connector](../connectors.md) instead.

## What you need

- `nf` built as the [quickstart](../quickstart.md#build-nf) describes, in a clone of this repository.
- Java 8 or later, which `java -version` shows, and Maven 3, which `mvn -version` shows.
- git with read access to `github.com/normalform-dev/nf-jdbc-bridge`, the repository of `nf`'s Mapepire server.
- For this page's example, the quickstart's sample database, which `npm run db:up && npm run db:seed` starts.

## Set up the identity

A `mapepire` source signs on with the identities its engine expects. For `postgresql`, these are the same two roles as for a [PostgreSQL source](postgres.md#set-up-the-identity): a reader that holds only `SELECT`, and a writer for changes. The sample database already has them, as `nf_reader` and `nf_writer`. For `db2i`, set up a user profile as the [Db2 for i page](db2i.md#set-up-the-identity) describes.

## Add the source

### Build the bridge

Build the Mapepire server and fetch the JDBC drivers:

```bash
scripts/build-mapepire.sh
```

The script writes `mapepire-server.jar`, `jt400.jar` and `postgresql.jar` to `.nf/mapepire` in the repository, where `nf` looks for them. The script is not in the installed `nf` package. To use the jars with an installed `nf`, run the script in a clone with `NF_MAPEPIRE_DIR` set to a folder outside `node_modules`, such as `~/.nf/mapepire`, and set the same variable when you run `nf`.

### Add a postgresql source

Add the source to `nf.yaml`:

```yaml
sources:
  shop_jdbc:
    type: mapepire
    engine: postgresql
    host: 127.0.0.1
    port: 54329
    database: shop
    user: nf_reader
    password: ${NF_READER_PASSWORD:-nf-reader-dev}
    writer:
      user: nf_writer
      password: ${NF_WRITER_PASSWORD:-nf-writer-dev}
```

`nf` builds the JDBC URL from `host`, `port` and `database`, or takes it from `url`. When the jars are somewhere else, set `jar` and `driver` to their paths, and `java` to the Java executable if it is not on the `PATH`. The [reference](../reference.md#fields) lists every field. [examples/mapepire/nf.yaml](../../examples/mapepire/nf.yaml) holds this source and a `db2i` source.

### Add a db2i source

A `db2i` source reaches an IBM i whose database host server is running, which you can start with `STRHOSTSVR SERVER(*DATABASE)`. Nothing else needs to run on the IBM i, because the jt400 driver in `nf`'s server on your machine opens the connection. Put the profile in `DB2i_USER` and `DB2i_PASS` as the [Db2 for i page](db2i.md#add-the-source) shows, and add the source, replacing `ibmi.example.com`:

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

`jar` and `driver` name the files that the build script wrote, relative to the folder that holds `nf.yaml`, and you can leave both out when `nf.yaml` is in the repository. A source cannot set both these fields and `server`, which connects to the Mapepire server on the IBM i instead. Everything else about the profile, the connection check and the limits is as the [Db2 for i page](db2i.md) describes, except that through this bridge `describe()` gives a decimal column's `scale`.

With the jars built, `node examples/mapepire/seed-ibmi.mjs` loads the sample shop onto the IBM i, so that the example scripts run there. The script reads the host from `DB2i_HOST` and the library from `NF_IBMI_LIBRARY`, which defaults to `NFSCRATCH`, and it drops and recreates the four shop tables in that library, so choose one that holds nothing you want to keep.

## Check the connection

Ask `nf` to start the server, sign on and judge the reader:

```bash
nf sources --check
```

The source's entry shows the engine and the level:

```json
{
  "name": "shop_jdbc",
  "type": "mapepire",
  "engine": "postgresql",
  "level": 3,
  "check": {
    "ok": true,
    "identity": { "user": "nf_reader", "safe": true, "can_write": false, "reasons": [] },
    "warnings": []
  }
}
```

`"ok": true` means that the server started and signed on. The first command takes a few seconds longer than on a `postgres` source, because `nf` starts Java.

## Run a first query

Run a script from standard input:

```bash
nf run - <<'EOF'
export const meta = { name: "first-query", description: "Count the shop's orders through JDBC" } satisfies ScriptMeta;
export default async function () {
  return await sql`SELECT COUNT(*) AS orders FROM orders`;
}
EOF
```

The envelope's `result` holds `{"orders": 20000}`, the same count as on the `postgres` source.

## How nf keeps reads safe

The reader runs with autocommit off, and `nf` rolls back after every statement, so each statement runs alone in a transaction that is undone. The engine profile adds what its database needs: for `postgresql`, a session that starts read-only and the same refusals as a `postgres` source. For `db2i`, see [the Db2 for i page](db2i.md#how-nf-keeps-reads-safe). [Security](../security.md) describes each layer.

## Limits and differences

- Parameters are `?` markers, so on `postgresql` the `jsonb` operators `?`, `?|` and `?&` cannot be written. Use `jsonb_exists`, `jsonb_exists_any` and `jsonb_exists_all`.
- `nf` refuses dollar-quoted strings and JDBC escape clauses such as `{fn ...}`, because the driver rewrites them before the database sees them.
- Each source starts its own Java process, which `nf` stops when the run ends.

## Troubleshooting

| What you see | Fix |
|---|---|
| `sources.shop_jdbc.jar: ... does not exist` | Run `scripts/build-mapepire.sh`, or set `jar` and `driver` to where the jars are |
| `the Mapepire server could not start` | Install Java, or set `java` to its path |
| `build-mapepire.sh: Maven 3 is needed` | Install Maven 3 and put `mvn` on the `PATH` |
| `password authentication failed` | Set the variable that `password` reads |

## Next steps

- [Db2 for i](db2i.md) connects to an IBM i with `nf`'s native Db2 for i adapter.
- [Write a connector](../connectors.md) reaches a database that has no engine profile.
- [Security](../security.md) explains what a run cannot do.
