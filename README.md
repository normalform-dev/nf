# Normal Form

Normal Form lets an agent answer a question about a SQL database by writing one short TypeScript script instead of sending one statement per turn. The `nf` command runs the script in a sandbox, checks every database call it makes, and prints one JSON document, the evidence envelope, that holds the answer together with every statement that produced it.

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
- **Envelope.** The JSON document a run prints: the result or the error, each statement with its row count, the sources and identities used, and how much of each budget was spent.
- **Budgets.** Limits on statements, rows, seconds, estimated rows and result size. A run that reaches one stops.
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

`npx nf --version` now prints `{"version": "0.1.0"}`.

### Start the sample database

Start the PostgreSQL container, then load the sample shop data:

```bash
npm run db:up && npm run db:seed
```

The seed prints `{"regions":5,"customers":2000,"orders":20000,"order_lines":60000}`. The container listens on `127.0.0.1:54329` and creates two roles: `nf_reader`, which can only read, and `nf_writer`, which is used only to propose and apply changes.

### Run a script

Run the revenue script for 2025 with the example configuration:

```bash
npx nf run examples/scripts/revenue.ts --config examples/nf.yaml --args '{"year":2025}'
```

Progress goes to stderr, one line per statement. The envelope goes to stdout and starts like this:

```json
{
  "ok": true,
  "run": { "id": "run_2f0b93fa15fd", "mode": "observe", "elapsed_ms": 155, "resumed_from": null, "replay": false },
  "sources": [{ "name": "shop", "engine": "postgresql", "level": 3, "identity": { "user": "nf_reader", "can_write": false }, "read_only": ["identity", "transaction"] }],
  "result": {
    "year": 2025,
    "byRegion": { "Central": "1463915.10", "East": "1619740.69", "North": "1300494.52", "South": "1530335.57", "West": "1587669.66" },
    ...
```

The run worked if `ok` is `true` and Central's revenue is `1463915.10`. The exit code is `0`.

## Write a script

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

Save it as `scripts/orders-by-status.ts`. Values in `${...}` are sent as parameters, never pasted into the SQL text. The globals a script can use (`sql`, `catalog`, `parallel`, `propose` and the rest) are declared in [spec/script.d.ts](spec/script.d.ts).

To have TypeScript reject a misspelled column before anything is sent, generate row types from the database's catalog, then type-check:

```bash
npx nf types --config examples/nf.yaml --scripts scripts
```

```bash
npx tsc -p .nf/types/tsconfig.json
```

The first command writes `.nf/types/` with one interface per table, such as `OrdersRow`, so a script can write ``sql<OrdersRow>`SELECT * FROM orders` ``.

## Propose and apply a change

A write takes two runs with a decision between them. First, propose it. The example script adds one to the quantity of every order line for one product:

```bash
npx nf run examples/scripts/checks.ts --config examples/nf.yaml --mode propose --args '{"case":"change"}'
```

The writer runs the `UPDATE` in a transaction and rolls it back, so nothing changes. The envelope reports the 149 rows it would touch, a before and after sample, and a token such as `chg_e481d326e26db016`.

After a person approves the change, apply it with that token:

```bash
npx nf run examples/scripts/checks.ts --config examples/nf.yaml --mode apply --approve chg_e481d326e26db016 --args '{"case":"change","apply":true}'
```

An approved token applies its change once. A second run with the same token stops with exit code 7, because the rows have changed and the change now gets a different token.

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

Replace `db.example.com`, `sales` and the role name with your own. Leave out `writer` to keep the source read-only. `nf` refuses to sign on as a superuser or as a role that can write, and [docs/security.md](docs/security.md) explains why.

## Next steps

- [docs/reference.md](docs/reference.md): every command, option, `nf.yaml` field, budget, exit code and error code.
- [docs/security.md](docs/security.md): what keeps a run read-only, and how to set up the identities.
- [docs/ROADMAP.md](docs/ROADMAP.md): the phases after this one.

## Development

The unit tests need nothing running. The integration tests need the compose database, and they reseed it:

```bash
npm test
```

```bash
npm run test:pg
```
