# Write a connector

A connector lets `nf` run scripts against a database that Normal Form does not ship an adapter for. By the end of this page you will have run the revenue script against a SQLite file through the example connector, and you will know how to write and load a connector for your own database.

A connector is a JavaScript module whose default export, `connect(options)`, returns an adapter: the object that runs statements and reads the catalog for one source. Scripts do not change, because they only see `sql`, `catalog` and the envelope. The package `@normalform/adapter-kit` gives you `defineAdapter()`, which turns one function that runs a statement into a full adapter. It reads at most the rows a call may return, keeps each statement's deadline, maps errors to the common codes, converts values to the forms scripts expect, and reads the catalog from `INFORMATION_SCHEMA` when you supply none.

We'll do this in two parts: first install and run the SQLite example, then write a connector of your own.

## What you need

- Node.js 22.18 or later, and npm.
- A checkout of this repository with `npm ci` run in it. The adapter kit is not published to npm, so you pack it from the checkout.
- A project folder outside the repository for your `nf.yaml`. This page uses `~/shop-project`.

## Run the SQLite example

### Pack the kit and the connector

Build the `nf` command and pack the two packages from the repository root:

```bash
mkdir -p ~/shop-project
npm run build
(cd packages/adapter-kit && npm pack --pack-destination ~/shop-project)
(cd examples/connectors/sqlite && npm pack --pack-destination ~/shop-project)
```

`~/shop-project` now holds `normalform-adapter-kit-0.1.0.tgz` and `nf-connector-sqlite-0.1.0.tgz`. Packing the kit builds it first.

### Install them in your project

Install both tarballs together, so that npm finds the kit the connector depends on:

```bash
cd ~/shop-project
npm init -y
npm install ./normalform-adapter-kit-0.1.0.tgz ./nf-connector-sqlite-0.1.0.tgz
```

### Create the database

Write the example shop into a SQLite file, and make the file read-only:

```bash
node <repo>/examples/connectors/sqlite/seed.mjs shop.db
chmod 444 shop.db
```

Replace `<repo>` with the path of your checkout. The connector reports a file that this process can write as an identity that may write, and `nf` refuses such an identity unless the source sets `allowWritableReader`.

### Add the source

Create `nf.yaml`:

```yaml
sources:
  shop:
    type: module
    module: nf-connector-sqlite
    file: ./shop.db
    readOnlyAccount: true
```

`module` names the installed package, and `nf` resolves it from the folder that holds `nf.yaml`, as an `import` in a file of that folder would. Every other field except `type` goes to the connector, which reads `file` relative to that folder. The example connector states conformance level 1, so its source must set `readOnlyAccount: true`. Because `node:sqlite` cannot interrupt a running statement, the connector runs each statement in a child process, which it kills when the statement reaches its deadline or is cancelled.

The connector runs only `SELECT`, `WITH` and `VALUES`, alone or after `EXPLAIN` or `EXPLAIN QUERY PLAN`. It refuses every other statement, such as `PRAGMA`, `ATTACH` or `VACUUM INTO`, from its text alone, before SQLite compiles it, because SQLite applies many `PRAGMA` settings while it compiles them.

### Run the revenue script

Make `nf` a shortcut for the command you built, then run the script from the repository against the new source:

```bash
alias nf="node <repo>/dist/src/cli/main.js"
nf run <repo>/examples/scripts/revenue.ts --args '{"year": 2025}'
```

The envelope's `result.byRegion.Central` is `"1463915.10"`, the same figure PostgreSQL gives, and `sources[0]` shows `"engine": "sqlite"` and `"level": 1`. On some versions of Node 22, a line about SQLite being experimental appears on stderr; stdout still carries only the envelope.

## Write your own connector

### Start a package

A connector is an ES module package that depends on the kit and on your database's driver. `nf` loads it as Node imports a package, so its `package.json` names the entry file in `exports` (an `import` or `default` condition, or a plain path) or in `main`:

```json
{
  "name": "nf-connector-warehouse",
  "version": "0.1.0",
  "type": "module",
  "exports": { ".": "./index.js" },
  "dependencies": { "@normalform/adapter-kit": "0.1.0" }
}
```

### Supply execute

Write `index.js`. The smallest connector supplies a card and one function that runs a statement and returns its columns and rows:

```js
import { CONTRACT_VERSION, defineAdapter } from "@normalform/adapter-kit";
import { connectToWarehouse } from "warehouse-driver";

export default async function connect(options) {
  const client = await connectToWarehouse(options.url);
  return defineAdapter({
    name: options.name,
    card: {
      contract: CONTRACT_VERSION, engine: "warehouse", version: client.serverVersion, level: 1,
      parameters: { style: "question" }, identifiers: { quote: '"', unquotedFold: "upper" }, limit: "fetch-first",
      catalog: "INFORMATION_SCHEMA",
      features: { describe: false, describeExpressionTypes: false, exactDecimal: true, rowEstimate: false, returning: false,
        readOnly: "identity", concurrentStatements: true },
      guard: { sideEffectRoutines: [], sessionStatements: [] },
      notes: ["What an agent should know about this dialect, a few lines."],
    },
    defaultSchema: "SALES",
    async execute(text, params, { signal }) {
      const result = await client.query(text, params, { signal });
      return { columns: result.fields.map((f) => ({ name: f.name, nativeType: f.typeName })), rows: result.rows };
    },
    close: () => client.end(),
  });
}
```

`connect` receives the source's fields from `nf.yaml`, plus `name` (the source name) and `configDir` (the folder that holds `nf.yaml`). Return rows as arrays in the order of `columns`, or as objects. Return an iterator instead of an array when the driver can stream, so that the kit stops reading once a call has all the rows it may return. Pass `signal` to the driver when it accepts one: the kit aborts it at the statement's deadline. A column with no `nativeType` gets its type from its first value.

The [`defineAdapter` options](../packages/adapter-kit/src/index.ts) also take `describe`, `explain`, `cancel`, `catalog`, `transaction`, `fragments`, `identity` and `mapError`. Each function you add raises the level your card may state:

| Level | Adds | The kit needs |
|---|---|---|
| 1 | Queries, with a row limit, a deadline, the common errors and the catalog | `execute` |
| 2 | Checks: `describe()`, `explain()`, a read-only mode the engine enforces, and cancel | `describe`, `explain` and `cancel` |
| 3 | Changes: `propose` and `apply` | `transaction` |

`defineAdapter` throws when the card states a level its functions do not reach. State the level your connector really reaches. At level 2 and 3 it also needs `identity`, which reports the account the connector signed on as and whether that account may write, because nothing else confirms that the account may only read. At level 1 you may leave `identity` out: the kit then reports the user `unknown` with no write privilege, which the source's `readOnlyAccount: true` confirms. Give `fragments` for `sql.bucket` and `sql.decimal` when your engine does not accept the standard SQL defaults, and `mapError` when its errors carry no SQLSTATE. The [SQLite connector](../examples/connectors/sqlite/index.js) shows all of them.

### Load it by path

While you develop a connector, name it by its path instead of installing it:

```yaml
sources:
  warehouse:
    type: module
    module: ./adapters/warehouse.js
    url: ${WAREHOUSE_URL}
    readOnlyAccount: true
```

A path starts with `./`, `../` or `/`, and `nf` reads it relative to the folder that holds `nf.yaml`. Values can name environment variables, as they can for any source.

## Check it works

Read the catalog of the new source:

```bash
nf catalog --source warehouse
```

The output shows your card, the identity and the tables of the default schema. A connector that cannot be found or loaded stops the command with `BAD_CONFIG`, and one whose `connect` throws stops it with `SIGN_ON_FAILED`.

## Next steps

- [docs/reference.md](reference.md#nfyaml) lists the `nf.yaml` fields of a module source.
- [docs/security.md](security.md#connectors) explains what a connector can do in the `nf` process, and what `readOnlyAccount` asserts.
