# NormalForm (`nf`)

NormalForm lets an agent answer a question about a SQL database by writing one short TypeScript script instead of sending one statement per turn. The `nf` command runs the script in a sandbox, checks every database call it makes, and prints one JSON document, the evidence envelope, that holds the answer together with every statement that produced it.

This repository is phase 0 of the [roadmap](docs/ROADMAP.md): the shared runtime and a PostgreSQL adapter. The design it implements is in [docs/design/guide.md](docs/design/guide.md).

## How it works

A script asks for rows with the `sql` tag, combines them in ordinary TypeScript, and returns a result. Every call leaves the sandbox through one checkpoint, the bridge, which enforces the run's mode and budgets and records the call as evidence.

```mermaid
sequenceDiagram
  participant A as Agent
  participant N as nf (sandbox and bridge)
  participant P as PostgreSQL (read-only identity)
  A->>N: nf run revenue.ts --args '{"year":2025}'
  N->>P: SELECT ... (in a read-only transaction)
  P-->>N: rows
  N->>P: SELECT ... (a second statement, in parallel)
  P-->>N: rows
  N-->>A: envelope: result, evidence, budget
```

Four terms recur in this README:

- **Run mode.** The person or program that starts a run chooses `observe` (read only, the default), `propose` (try a write and roll it back) or `apply` (commit a change whose token was approved). The script cannot change it.
- **Envelope.** The JSON document a run prints. It holds the result or the error, each statement with its row count, the sources and the identities the run signed on as, and how much of each budget the run spent. Every error in it says in `next` what to do about it and names in `see` the `nf guide` command that explains its code, and its warnings name any result that was cut at the default limit of 1000 rows.
- **Budgets.** Limits on statements, rows, seconds, estimated rows, the size of the result and the bytes saved to files. A run that reaches one stops.
- **Source.** A database the script may use, defined in `nf.yaml`.

## Quickstart

In this section you start a local PostgreSQL with sample data and run the example revenue script against it.

### What you need

- Node.js 22.18 or later (`node --version`).
- Podman or Docker with the compose plugin (`podman compose version` or `docker compose version`).

### Build nf

Install the dependencies and build:

```bash
npm install && npm run build
```

To check the build, print the version:

```bash
npx nf --version
```

It prints:

```json
{
  "version": "0.1.0"
}
```

### Start the sample database

Start the PostgreSQL container, then load the sample shop data:

```bash
npm run db:up && npm run db:seed
```

The seed prints `{"regions":5,"customers":2000,"orders":20000,"order_lines":60000}`. The container listens on `127.0.0.1:54329` and has two roles: `nf_reader`, which can only read, and `nf_writer`, which `nf` signs on as only when a run proposes or applies a change.

### Run a script

Run the revenue script for 2025 with the example configuration:

```bash
npx nf run examples/scripts/revenue.ts --config examples/nf.yaml --args '{"year":2025}'
```

On stderr, `nf` prints the name of each phase the script enters, then one line per statement:

```text
▸ Aggregate
  q2 · shop · top 5 customers · 5 rows · 32 ms
  q1 · shop · revenue by region and month · 60 rows · 68 ms
```

On stdout it prints the envelope, which starts like this. The run id, the hash, the path and the timings differ on every run, and `...` marks where this listing leaves fields out:

```json
{
  "ok": true,
  "script": {
    "name": "revenue-by-region",
    "sha256": "bfe3fc05ac7b320f9e155ac1dff5dba49b053ca2d4e5be7403d1b68ceca085ce",
    "path": ".../.nf/runs/run_dc91f2d6533d/script.ts"
  },
  "run": {
    "id": "run_dc91f2d6533d",
    "mode": "observe",
    "elapsed_ms": 147,
    "resumed_from": null,
    "replay": false
  },
  "sources": [
    {
      "name": "shop",
      "engine": "postgresql",
      "version": "17.12 (Debian 17.12-1.pgdg13+1)",
      "level": 3,
      "contract": "1.1",
      "identity": {
        "user": "nf_reader",
        "can_write": false
      },
      "read_only": [
        "identity",
        "transaction"
      ]
    }
  ],
  "result": {
    "year": 2025,
    "byRegion": {
      "Central": "1463915.10",
      "East": "1619740.69",
      "North": "1300494.52",
      "South": "1530335.57",
      "West": "1587669.66"
    },
    ...
```

The run worked if `ok` is `true`, Central's revenue is `1463915.10`, and the exit code is `0`. In `sources`, `level` 3 means the source can also propose and apply changes, because `nf.yaml` gives it a writer, `contract` is the version of the adapter contract that the PostgreSQL adapter implements, and `read_only` lists what kept the run from writing: an identity that holds no write privilege, and a read-only transaction around each statement. The [reference](docs/reference.md#the-envelope) describes every field.

## Write and run your own script

A script exports a `meta` object and a default function. This one counts orders by status:

```ts
export const meta = {
  name: "orders-by-status",
  description: "How many orders have each status",
} satisfies ScriptMeta;

export default async function () {
  const rows = await sql<{ status: string; n: number }>`
    SELECT status, COUNT(*) AS n FROM orders GROUP BY status ORDER BY status`;
  return rows.map((r) => ({ status: r.status, orders: r.n }));
}
```

Values in `${...}` are sent as parameters, never pasted into the SQL text. The globals a script can use (`sql`, `catalog`, `parallel`, `propose`, `tools` and the rest) are declared in [spec/script.d.ts](spec/script.d.ts). One of them, `local`, is the run's [workspace](docs/reference.md#workspace), where a script joins rows from several databases without the rows passing through the script. Before it writes a query, a script can find its way around an unfamiliar database with the [catalog content](docs/reference.md#catalog-content) calls: `catalog.search("cust")` finds the tables, columns and accepted field notes whose name or text contains a word, `catalog.sample("orders", 5)` returns a few rows of a table, and `catalog.profile("orders")` measures each column's nulls, distinct values, range and most common values.

Create a `scripts` folder in the repository and save the script in it as `scripts/orders-by-status.ts`:

```bash
mkdir -p scripts
```

Run the script with the example configuration:

```bash
npx nf run scripts/orders-by-status.ts --config examples/nf.yaml
```

The envelope's `result` holds one entry per status:

```json
  "result": [
    {
      "status": "open",
      "orders": 4022
    },
    {
      "status": "returned",
      "orders": 4084
    },
    {
      "status": "shipped",
      "orders": 11894
    }
  ],
```

### Check a script with TypeScript

`nf types` writes one TypeScript interface per table, such as `OrdersRow`, so that `tsc` can check the fields a script reads. Generate the types from the database's catalog:

```bash
npx nf types --config examples/nf.yaml --scripts scripts
```

The command writes `examples/.nf/types/`, beside `examples/nf.yaml`, with the interfaces and a `tsconfig.json` that includes the scripts in `scripts/`. Each interface carries a comment that gives the table's qualified name, its kind, its estimated row count, its primary key, its foreign keys, such as `customer_id -> public.customers.id`, and the accepted [field notes](docs/reference.md#field-notes) about it. Each field carries a comment with the column's type in the database, how its value arrives in the script, for example `numeric(12,2) -> a decimal string such as "10.10"`, whether it may be null, and its accepted notes; a column that `nf.yaml` lists under `restricted` says `restricted: arrives as a keyed token` instead of how its value arrives. An editor shows these comments when you hover over a field. Type-check the scripts:

```bash
npx tsc -p examples/.nf/types/tsconfig.json
```

A script that writes ``sql<OrdersRow>`SELECT * FROM orders` `` and then reads `r.statuss` fails this check with `Property 'statuss' does not exist on type 'OrdersRow'`. `tsc` cannot see a misspelled column inside the SQL text. The database finds that one: `.describe()` checks a statement without running it, and a run that sends it stops with `UNKNOWN_COLUMN` and a list of the real column names.

## Propose and apply a change

A write takes two runs with a decision between them. First, propose it. The example script adds one to the quantity of every order line for one product:

```bash
npx nf run examples/scripts/checks.ts --config examples/nf.yaml --mode propose --args '{"case":"change"}'
```

The writer runs the `UPDATE` in a transaction and rolls it back, so nothing changes. The envelope reports the 149 rows it would touch, a sample of them before and after, and a token such as `chg_79f9765ba7cf2353`. The token depends on the current contents of those rows, so yours differs.

After a person approves the change, apply it with the token from your own propose run:

```bash
npx nf run examples/scripts/checks.ts --config examples/nf.yaml --mode apply --approve <your-token> --args '{"case":"change","apply":true}'
```

An approved token applies its change once. A second run with the same token stops with exit code 7, because the rows have changed and the change now gets a different token, and because the runs directory keeps a ledger of the tokens that runs applied, which also stops a second run from repeating an `INSERT`.

## Use your own database

Create two roles on your database, one that can only read and one for writes, by adapting [examples/db/roles.sql](examples/db/roles.sql). Then write an `nf.yaml` that names them, with passwords taken from the environment:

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
```

Save it at the top of your project and commit it. `nf` finds it from any subfolder of the repository, and `--config` names another file. `nf mcp` is the exception: register it with `--config` and the file's absolute path, as [docs/mcp.md](docs/mcp.md) shows. Replace `db.example.com`, `sales` and the role name with your own. Leave out `writer` to keep the source read-only. `nf` refuses to sign on as a superuser or as a reading role that can write, and [docs/security.md](docs/security.md) explains why.

If an agent may join or group on a column but should never see its values, such as an email address, list it under the source as `restricted: [public.customers.email]`. The script then gets keyed tokens in place of its values, and `nf` refuses with `RESTRICTED` a statement that would return the column inside an expression. The [reference](docs/reference.md#restricted-columns) explains the rule, and [docs/security.md](docs/security.md#restricted-columns) says what it does not prevent: a script written to extract the values can rebuild them through filters and joins on the column, so only the database's column privileges keep them from a script you do not trust.

To read Db2 for i on an IBM i, use a source of `type: mapepire` with `engine: db2i`, which [docs/db2i.md](docs/db2i.md) sets up.

If your team already has an MCP Toolbox `tools.yaml`, pass it with `--tools-file tools.yaml` instead of writing an `nf.yaml`. Its PostgreSQL sources become sources, and a script calls its tools as `tools.<name>({ ... })`, as [docs/toolbox.md](docs/toolbox.md) shows.

## Next steps

- [examples/scripts/README.md](examples/scripts/README.md) lists more than 25 example scripts, ordered from a first query to proposing a change, each with the question it answers and the features it uses, and [examples/recover](examples/recover) holds a failing script and its fix for each error code a script can cause.
- [docs/reference.md](docs/reference.md) lists every command, option, `nf.yaml` field, budget, exit code and error code. Its [field notes](docs/reference.md#field-notes) section explains how a script proposes a note about a table or column, and how a person accepts it with `nf notes` so that later runs see it.
- [docs/security.md](docs/security.md) explains what keeps a run read-only and how to set up the identities.
- [docs/db2i.md](docs/db2i.md) connects `nf` to Db2 for i on an IBM i and runs the revenue script there.
- [docs/mcp.md](docs/mcp.md) adds `nf` to an MCP client such as Claude Code or Claude Desktop with `nf mcp`, so that an agent can search the catalog, read row types and run scripts as tools.
- [docs/toolbox.md](docs/toolbox.md) runs the tools of an existing MCP Toolbox `tools.yaml` from a script, with parameters filled from a signed-in user's token.
- [docs/connectors.md](docs/connectors.md) shows how to run `nf` against another database through a connector, with a SQLite example, and how `nf adapter test` checks that a connector reaches the level its card states.
- To keep a script that answered a question well, save it with `nf scripts save <name> --from-run <run id>`, which you can find with `nf runs`, and run it again later with `nf run --script <name> --args '{...}'`. The reference's [Saved scripts](docs/reference.md#saved-scripts) section describes the file and its `@param` lines.
- `nf guide` prints, for your `nf.yaml`, how to run a script, each source with the SQL its portable fragments become there, every global a script can use and every error code with what to do next. `nf guide <topic>`, such as `nf guide local`, prints one part in full, and every command has `--help`.
- `nf sources --check` signs on to every source in `nf.yaml` and tells you whether a run would accept its identity, before any script runs.
- `nf run --sql-commenter` tags each statement with its run id and evidence ref, so that a database administrator can find a run's statements in the server's views and logs. See [Trace tags](docs/reference.md#trace-tags).
- To run scripts from your own program instead of the command line, import the package, as [Use nf as a library](docs/reference.md#use-nf-as-a-library) shows.
- [docs/spec/README.md](docs/spec/README.md) is the draft specification of Normal Form, written for people who would implement a host or an adapter or review the design.
- [docs/ROADMAP.md](docs/ROADMAP.md) describes the phases after this one.

## Development

The unit tests need nothing running:

```bash
npm test
```

The integration tests need the compose database, and they reseed it:

```bash
npm run test:pg
```

The baseline benchmark in [bench/](bench/README.md) compares how a model answers database questions with one SQL statement per tool call, with generic code mode, and with `nf`. It needs its own datasets and an Anthropic API key, and its README explains how to load the data and run it. [bench/RERUN.md](bench/RERUN.md) walks someone outside the project through a rerun from a fresh clone, a comparison with the committed results, and the pull request that submits them.
