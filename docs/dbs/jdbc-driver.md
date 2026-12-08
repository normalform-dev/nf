# Any database through its JDBC driver

A `type: jdbc` source lets `nf` read any database that has a JDBC driver, using the driver jar you supply. At the end of this page you will have a MySQL database connected through MySQL's own JDBC driver and answering a script. The same steps work for another database once you change the driver and the URL.

This way to connect is experimental. It is meant for trying `nf` against a database that has no native adapter, and its setup and behaviour may change.

## How it works

`nf` starts [nf-jdbc-bridge](https://github.com/normalform-dev/nf-jdbc-bridge), a small Java process, with your driver jar on its classpath. It sends the bridge one statement at a time over standard input and output, and the bridge runs each statement through the driver:

```mermaid
sequenceDiagram
    participant nf
    participant Bridge as nf-jdbc-bridge (java)
    participant Driver as Your JDBC driver
    participant DB as Database
    nf->>Bridge: connect, read-only
    Bridge->>Driver: DriverManager.getConnection(url)
    nf->>Bridge: dbinfo
    Bridge->>Driver: DatabaseMetaData
    Bridge-->>nf: product, version, quoting, functions
    nf->>Bridge: SELECT ...
    Bridge->>Driver: execute
    Driver->>DB: query
    Bridge-->>nf: rows
```

`nf` does not know the database in advance. When it signs on, it reads the driver's metadata to learn the product and version, how names are quoted and folded, whether tables sit in schemas or in catalogs, and which functions the driver lists. That goes on the source's dialect card, which a script reads with `source(name).card`.

Because JDBC has no portable way to make a database refuse writes or to ask what an account may do, a `jdbc` source is **read-only by your statement, not by the database**. It runs at [conformance level 1](../README.md#databases), which means `nf` reads but does not describe, explain or propose changes, and `nf` accepts it only when you set `readOnlyAccount: true`. [Security](../security.md#jdbc-sources) says what that means.

## What you need

- `nf` built in a clone of this repository, as the [quickstart](../quickstart.md#build-nf) describes.
- Java 8 or later (`java -version`) and Maven 3 (`mvn -version`).
- The JDBC driver jar for your database, from the vendor or from Maven Central.
- An account on the database that may only read. For the example, the local MySQL that [MCP Toolbox sources](toolbox.md#mysql) shows how to start, seeded with the shop and its read-only account `nf_reader`.

## Build the bridge

The bridge is built by the same script as the [Mapepire](jdbc.md) source's, because nf-jdbc-bridge is a fork of the Mapepire server, which is why its files carry that name. From the root of your `nf` clone, run:

```bash
scripts/build-mapepire.sh
```

The script writes the bridge to `.nf/mapepire/mapepire-server.jar` in the clone. To use an installed `nf`, set `NF_MAPEPIRE_DIR` to a folder such as `~/.nf/mapepire`, both when you run the script and when you run `nf`.

## Get the driver

Download MySQL's driver, Connector/J, into a `drivers` folder beside `nf.yaml`:

```bash
mvn dependency:copy -Dartifact=com.mysql:mysql-connector-j:9.1.0 -DoutputDirectory=drivers -Dmdep.stripVersion=true
```

You now have `drivers/mysql-connector-j.jar`. Maven needs no project for this command. For another database, use its driver's Maven coordinates, or download the jar from the vendor's site and copy it into `drivers`.

## Add the source

Add the source to `nf.yaml`:

```yaml
sources:
  shop_mysql:
    type: jdbc
    url: jdbc:mysql://127.0.0.1:53306/shop
    driver: drivers/mysql-connector-j.jar
    user: nf_reader
    password: ${NF_MYSQL_READER_PASSWORD:-nf-reader-dev}
    readOnlyAccount: true
```

Change `url` to your driver's JDBC URL, including any TLS settings your database needs, and `user` and `password` to your read-only account. `nf.yaml` fills in `${NAME:-default}` from the environment, so set `password: ${MY_DB_PASSWORD}` to keep the password out of the file.

`readOnlyAccount: true` is your statement that this account may only read. `nf` cannot check it: an account that may write still shows `"can_write": false`, and a write it sends is undone only if the database rolls it back. Check the account's grants first, for example with `SHOW GRANTS` on MySQL. A driver that needs more than one jar takes a list, such as `driver: [drivers/a.jar, drivers/b.jar]`. The [reference](../reference.md#fields) lists every field.

## Check it works

Check the connection:

```bash
nf sources --check
```

The source shows `"ok": true`, the engine the driver reported, and level 1:

```json
{
  "name": "shop_mysql",
  "type": "jdbc",
  "engine": "mysql",
  "level": 1,
  "check": {
    "ok": true,
    "identity": { "user": "nf_reader@192.168.127.1", "safe": true, "can_write": false, "reasons": [] },
    "warnings": []
  }
}
```

Run a first query:

```bash
nf run - <<'EOF'
export const meta = { name: "first-query", description: "Count the shop's orders through JDBC" } satisfies ScriptMeta;
export default async function () {
  return await sql`SELECT COUNT(*) AS orders FROM orders`;
}
EOF
```

The envelope's `result` is `[{"orders": 20000}]`.

## Limits

- Parameters are `?` markers.
- `nf` refuses a statement with a JDBC escape such as `{fn ...}`, a backslash inside a string literal, a `/* */` comment, a `#` or `//` outside a string, a `--` not followed by a space, or a dollar-quoted string (`$$...$$`), because databases read these differently and `nf` could misread the statement. Write comments as `-- ` with a space.
- `explain` gives no row estimate, and `propose` and `apply` are not available.
- `sql.limit` and `sql.bucket` render `nf`'s best guess for the product: `LIMIT` for MySQL, SQLite and similar, `TOP` for SQL Server, and `FETCH FIRST` for the rest. Write the database's own SQL when a guess is wrong.
- A database whose driver reports no schemas or catalogs, such as SQLite, shows every table in one schema named `default`.
- `nf` turns autocommit off and rolls back after every statement, so a database or driver without transactions may fail to sign on.
- Each source starts its own Java process, which adds a few seconds to the first statement.

## Troubleshooting

| What you see | Fix |
|---|---|
| `sources.<name>.readOnlyAccount: a jdbc source cannot make the database refuse a write` | Sign on as a read-only account and set `readOnlyAccount: true` |
| `sources.<name>.driver: ... does not exist` | Fix the path to the driver jar; it is relative to the folder that holds `nf.yaml` |
| `sources.<name>.jar: ... does not exist` | Run `scripts/build-mapepire.sh`, or set `jar` |
| `No suitable driver found for jdbc:...` | The URL does not match the driver, or an old driver needs `driverClass` set to its class name |
| `the nf-jdbc-bridge jar is older than the jdbc source` | Run `scripts/build-mapepire.sh` again, or point `jar` at a newer build |

## Next steps

- [Security](../security.md#jdbc-sources) says what a `jdbc` source protects and what it leaves to the account.
- [JDBC through Mapepire](jdbc.md) covers the `mapepire` source type, which uses the same bridge with built-in profiles for PostgreSQL and Db2 for i.
- [Write a connector](../connectors.md) when you want a database to reach level 2 or 3.
