# JDBC through Mapepire

`nf` can reach a database through its JDBC driver. It starts a bridge, [nf-jdbc-bridge](https://github.com/normalform-dev/nf-jdbc-bridge), as a Java process on your machine and talks to it over standard input and output. The bridge is a fork of the Mapepire server.

This is a very experimental way to connect. It explores one standard way for `nf` to reach any database that has a JDBC driver, and today it is tested only on PostgreSQL. Expect its setup and behaviour to change.

| | |
|---|---|
| Source type | `type: mapepire` with an `engine` |
| Engines | `postgresql` only |
| Level | 3 with a writer identity |
| Status | More experimental. For PostgreSQL itself, use the native [`type: postgres`](postgres.md) |

Not available yet:

- **Other databases.** Each database needs an engine profile, and only `postgresql` has one. Use a [connector](../connectors.md) instead.
- **A Mapepire server you run yourself.** `nf` always starts its own bridge.

## What you need

- `nf` built in a clone of this repository, as the [quickstart](../quickstart.md#build-nf) describes.
- Java 8 or later and Maven 3.
- Read access to [nf-jdbc-bridge](https://github.com/normalform-dev/nf-jdbc-bridge), which is private.
- For the example, the quickstart's sample database (`npm run db:up && npm run db:seed`). It already has the reader and writer roles that a [PostgreSQL source](postgres.md#set-up-the-identity) needs.

## Build the bridge

```bash
scripts/build-mapepire.sh
```

The script writes the bridge, `mapepire-server.jar`, and the JDBC drivers, such as `postgresql.jar`, to `.nf/mapepire`.

To use an installed `nf`, set `NF_MAPEPIRE_DIR` to a folder such as `~/.nf/mapepire`, both when you run the script and when you run `nf`.

## Add the source

Add the source to `nf.yaml`:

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

| Field | What it does |
|---|---|
| `jar` | The bridge. Defaults to `.nf/mapepire/mapepire-server.jar` |
| `driver` | The JDBC driver that the bridge loads |
| `host`, `port`, `database` | Build the JDBC URL. Set `url` instead to give it whole |
| `java` | The Java executable, if it is not on the `PATH` |

Paths are relative to the folder that holds `nf.yaml`. The [reference](../reference.md#fields) lists every field.

## Check the connection

```bash
nf sources --check
```

The source shows `"ok": true` and level 3:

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

## Run a first query

```bash
nf run - <<'EOF'
export const meta = { name: "first-query", description: "Count the shop's orders through JDBC" } satisfies ScriptMeta;
export default async function () {
  return await sql`SELECT COUNT(*) AS orders FROM orders`;
}
EOF
```

The envelope's `result` is `{"orders": 20000}`.

## How nf keeps reads safe

`nf` runs each statement in its own transaction and rolls it back. For `postgresql`, the session also starts read-only and refuses what a `postgres` source refuses. [Security](../security.md) describes each layer.

## Limits

- Parameters are `?` markers, so the `jsonb` operators `?`, `?|` and `?&` cannot be written. Use `jsonb_exists`, `jsonb_exists_any` and `jsonb_exists_all`.
- `nf` refuses dollar-quoted strings and JDBC escapes such as `{fn ...}`, because the driver rewrites them.
- Each source starts its own Java process, which adds a few seconds to the first statement.

## Troubleshooting

| What you see | Fix |
|---|---|
| `sources.shop_jdbc.jar: ... does not exist` | Run `scripts/build-mapepire.sh`, or fix `jar` and `driver` |
| `the Mapepire server could not start` | Install Java, or set `java` |
| `build-mapepire.sh: Maven 3 is needed` | Install Maven 3 and put `mvn` on the `PATH` |
| `password authentication failed` | Set `NF_READER_PASSWORD` |
