# JDBC through Mapepire

This page builds the JDBC bridge that `nf` uses to reach a database through its JDBC driver, adds such a database to `nf.yaml`, and runs a first query. The example is PostgreSQL through its JDBC driver (pgjdbc), because the sample database from the [quickstart](../quickstart.md) is all it needs.

The bridge is `nf`'s build of the Mapepire server, a Java program that loads a JDBC driver and answers SQL requests. A `mapepire` source runs it in single mode: `nf` starts the bridge as a child process on your machine, sends it requests over standard input and output, and stops it when the run ends, so the bridge opens no network port and holds one connection. An engine profile tells `nf` the database's dialect and how to keep reads read-only.

| | |
|---|---|
| Source type | `type: mapepire` with an `engine` |
| Driver | The database's JDBC driver, which the bridge loads |
| Engines | `postgresql`, which exercises the path that other JDBC databases will take |
| Level | 3 for `postgresql` with a writer identity |
| Status | Experimental. To read PostgreSQL itself, use the native [`type: postgres`](postgres.md) |

Two things are not available yet. A database needs an engine profile before it can be a `mapepire` source, and only `postgresql` has one, so reach any other database for now through a [connector](../connectors.md), a JavaScript module that you write. `nf` also cannot connect to a Mapepire server that you start yourself with a JDBC connection; it always starts its own bridge in single mode.

## What you need

- `nf` built as the [quickstart](../quickstart.md#build-nf) describes, in a clone of this repository.
- Java 8 or later, which `java -version` shows, and Maven 3, which `mvn -version` shows.
- git with read access to `github.com/normalform-dev/nf-jdbc-bridge`, the repository of `nf`'s Mapepire server.
- For this page's example, the quickstart's sample database, which `npm run db:up && npm run db:seed` starts.

## Set up the identity

A `mapepire` source signs on with the identities its engine expects. For `postgresql`, these are the same two roles as for a [PostgreSQL source](postgres.md#set-up-the-identity): a reader that holds only `SELECT`, and a writer for changes. The sample database already has them, as `nf_reader` and `nf_writer`.

## Add the source

### Build the bridge

Build the Mapepire server and fetch the JDBC drivers:

```bash
scripts/build-mapepire.sh
```

The script writes `mapepire-server.jar` and the drivers that the tests use, `postgresql.jar` among them, to `.nf/mapepire` in the repository, where `nf` looks for them. The script is not in the installed `nf` package. To use the jars with an installed `nf`, run the script in a clone with `NF_MAPEPIRE_DIR` set to a folder outside `node_modules`, such as `~/.nf/mapepire`, and set the same variable when you run `nf`.

### Add a postgresql source

Add the source to `nf.yaml` in the repository's root folder, attaching the bridge and the database's driver:

```yaml
sources:
  shop_jdbc:
    type: mapepire
    engine: postgresql
    jar: .nf/mapepire/mapepire-server.jar
    driver: .nf/mapepire/postgresql.jar
    host: 127.0.0.1
    port: 54329
    database: shop
    user: nf_reader
    password: ${NF_READER_PASSWORD:-nf-reader-dev}
    writer:
      user: nf_writer
      password: ${NF_WRITER_PASSWORD:-nf-writer-dev}
```

`jar` is the bridge and `driver` is the JDBC driver that the bridge loads, each a path relative to the folder that holds `nf.yaml`. `nf` starts Java with both on the classpath, so the driver jar is what decides which database the bridge can reach. You can leave both out while they are in `.nf/mapepire`, because `nf` looks there by default. `nf` builds the JDBC URL from `host`, `port` and `database`, or takes it from `url`. Set `java` to the Java executable if it is not on the `PATH`. The [reference](../reference.md#fields) lists every field. [examples/mapepire/nf.yaml](../../examples/mapepire/nf.yaml) holds this source.

## Check the connection

Ask `nf` to start the bridge, sign on and judge the reader:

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

`"ok": true` means that the bridge started and signed on. The first command takes a few seconds longer than on a `postgres` source, because `nf` starts Java.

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

The reader runs with autocommit off, and `nf` rolls back after every statement, so each statement runs alone in a transaction that is undone. The engine profile adds what its database needs: for `postgresql`, a session that starts read-only and the same refusals as a `postgres` source. [Security](../security.md) describes each layer.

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
| `password authentication failed` | Set the variable that `password` reads, such as `NF_READER_PASSWORD` |

## Next steps

- [Write a connector](../connectors.md) reaches a database that has no engine profile.
- [Security](../security.md) explains what a run cannot do.
