# Quickstart

By the end of this page you will have built `nf`, started a local PostgreSQL with a sample shop in it, and answered your first question with a script: what each region of the shop sold in 2025. You will build `nf` and start the database, check that `nf` can sign on to it, and then read the guide that `nf` prints for agents and run the script.

## What you need

- Node.js 22.18 or later, which `node --version` shows.
- Podman or Docker with the compose plugin, which `podman compose version` or `docker compose version` shows.
- A clone of this repository. Run every command on this page from its top folder.

## Build nf

Install the locked dependencies and build:

```bash
npm ci && npm run build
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

## Start the sample database

Start the PostgreSQL container, then load the sample shop into it:

```bash
npm run db:up && npm run db:seed
```

The seed prints what it loaded:

```json
{"regions":5,"customers":2000,"orders":20000,"order_lines":60000}
```

The container listens on `127.0.0.1:54329` and has two roles. `nf_reader` can only read, and `nf` signs on as `nf_writer` only when a run proposes or applies a change.

## Read the configuration

`nf` learns which databases a script may use from `nf.yaml`. The repository's example is `examples/nf.yaml`, which defines one source, `shop`:

```yaml
sources:
  shop:
    type: postgres
    host: ${NF_PGHOST:-127.0.0.1}
    port: ${NF_PGPORT:-54329}
    database: ${NF_PGDATABASE:-shop}
    user: nf_reader
    password: ${NF_READER_PASSWORD:-nf-reader-dev}
    # The write path, for propose and apply. Remove it and the source is read-only (level 2).
    writer:
      user: nf_writer
      password: ${NF_WRITER_PASSWORD:-nf-writer-dev}
runsDir: ../.nf/runs
# The example scripts are this project's saved scripts, kept beside this file rather than in .nf/scripts.
scriptsDir: scripts
```

Each `${NAME:-default}` takes its value from an environment variable, or from the default after `:-` when the variable is not set, so the file works with the container as it is. To use another database on the same server, such as a copy of the shop that `node scripts/test-db.mjs shop_mine` creates and seeds, set `NF_PGDATABASE=shop_mine` before you run `nf`. The `writer` block gives the source a second identity for changes, `runsDir` tells `nf` to keep a folder for each run in `.nf/runs` at the top of the repository, and `scriptsDir` makes the example scripts in `examples/scripts/` the project's saved scripts. Without these two fields, `nf` would keep runs and saved scripts in the `.nf/` folder beside `nf.yaml`, together with field notes and everything else it writes for the project, as [Where nf keeps its data](reference.md#where-nf-keeps-its-data) describes.

## Check the source

Before any script runs, ask `nf` to sign on to every source in the file and judge its identity:

```bash
npx nf sources --check --config examples/nf.yaml
```

It prints one entry per source, with the full path of the file in `from`:

```json
{
  "sources": [
    {
      "name": "shop",
      "from": ".../examples/nf.yaml",
      "type": "postgres",
      "engine": "postgresql",
      "level": 3,
      "conformance": "declared",
      "check": {
        "ok": true,
        "identity": {
          "user": "nf_reader",
          "safe": true,
          "can_write": false,
          "reasons": []
        },
        "warnings": []
      }
    }
  ]
}
```

`"ok": true` means that `nf` signed on, and `"safe": true` with `"can_write": false` means that `nf_reader` holds no write privilege, so a run accepts it. The level says what `nf` can do with the source: level 1 reads, level 2 also describes and explains statements and has the database refuse writes, and level 3, which needs a writer, also proposes changes. `"conformance": "declared"` means that the level is the adapter's own claim, which `nf adapter test` can prove.

## Read the guide

`nf guide` prints what a script writer needs for this configuration, from how to run a script to what each error code means. An agent reads it before it writes its first script:

```bash
npx nf guide --config examples/nf.yaml
```

It prints about 12 KB of Markdown, which starts like this:

```text
# NormalForm guide (nf 0.1.0)

## How to run a script

Write one script per question. A script is TypeScript with no imports: `meta`, then a default function that receives the args and returns the answer. From a shell, pipe it to `nf run`:
...
## Sources

### shop (the default source)

- Engine: postgresql 17.12 (Debian 17.12-1.pgdg13+1), level 3: reads, describe and explain, propose
...
## What this run allows

- Modes: `observe` (the default) reads only; `propose` runs a write in a transaction that is rolled back and returns its change token; `apply` commits a proposed change, and only with `--approve <token>` from a person.
- Limits: statements 200, rows 100000, seconds 120, resultBytes 1000000, artifactBytes 100000000; estimatedRows is off. ...
```

`nf guide <topic>` prints one part in full, such as `nf guide catalog` for the catalog calls or `nf guide BAD_ARGS` for one error code.

## Run the first script

The first script, [examples/scripts/revenue.ts](../examples/scripts/revenue.ts), answers what each region sold in each month of one year and who the five largest customers were. Its `meta` names it and declares the `year` argument, and its default function sends two statements at once and adds up each region's months:

```ts
// Question: What was the revenue of each region and month in one year, and who were the five largest customers?
// Uses: sql, sql.id, sql.bucket, sql.decimal, sql.limit, parallel, phase, meta.phases, meta.args, query.opts, rows.ref
export const meta = {
  name: "revenue-by-region",
  description: "Revenue by region and month for one year, and the five largest customers",
  phases: [{ title: "Aggregate" }],
  args: { type: "object", required: ["year"], properties: { year: { type: "integer" } } },
} satisfies ScriptMeta;

type Month = { region: string; month: string; orders: number; revenue: string };
type Top = { id: number; name: string; revenue: string };

export default async function (args: { year: number }) {
  const from = `${args.year}-01-01`, to = `${args.year + 1}-01-01`;
  const month = sql.bucket("month", sql.id("o", "order_date"));
  const revenue = sql.decimal(sql`SUM(l.amount)`, 2);

  phase("Aggregate");
  const [byMonth, top] = await parallel([
    () => sql<Month>`
      SELECT r.name AS region, ${month} AS month, COUNT(DISTINCT o.id) AS orders, ${revenue} AS revenue
      FROM order_lines l
      JOIN orders o ON o.id = l.order_id
      JOIN customers c ON c.id = o.customer_id
      JOIN regions r ON r.id = c.region_id
      WHERE o.order_date >= ${from} AND o.order_date < ${to}
      GROUP BY r.name, ${month} ORDER BY 1, 2`.opts({ label: "revenue by region and month" }),
    () => sql<Top>`
      SELECT c.id, c.name, ${revenue} AS revenue
      FROM order_lines l
      JOIN orders o ON o.id = l.order_id
      JOIN customers c ON c.id = o.customer_id
      WHERE o.order_date >= ${from} AND o.order_date < ${to}
      GROUP BY c.id, c.name ORDER BY SUM(l.amount) DESC, c.id ${sql.limit(5)}`.opts({ label: "top 5 customers" }),
  ]);
  if (!byMonth || !top) throw new Error("a query failed");

  const cents: Record<string, number> = {};
  for (const r of byMonth) cents[r.region] = (cents[r.region] ?? 0) + Math.round(Number(r.revenue) * 100);
  return {
    year: args.year,
    byRegion: Object.fromEntries(Object.entries(cents).map(([k, v]) => [k, (v / 100).toFixed(2)])),
    byMonth: byMonth.map((r) => ({ region: r.region, month: r.month, orders: r.orders, revenue: r.revenue })),
    top5: top.map((r) => ({ id: r.id, name: r.name, revenue: r.revenue })),
    evidence: { byMonth: byMonth.ref, top5: top.ref },
  };
}
```

The script imports nothing, because `sql`, `parallel`, `phase` and every other name it calls are globals that `nf` provides, and `ScriptMeta`, the type of `meta`, only lets TypeScript check the file. `parallel` runs both statements at once and returns both sets of rows, `phase` and `.opts({ label })` name the step and each statement in the progress lines, and `byMonth.ref` names the statement in the run's evidence. The `// Uses:` comment lists the parts of the script API that the file uses, and `nf guide script` declares every one of them.

Run it for 2025:

```bash
npx nf run examples/scripts/revenue.ts --config examples/nf.yaml --args '{"year":2025}'
```

On stderr, `nf` prints the phase and one line per statement, in the order the statements finish:

```text
▸ Aggregate
  q2 · shop · top 5 customers · 5 rows · 34 ms
  q1 · shop · revenue by region and month · 60 rows · 62 ms
```

On stdout it prints the envelope, which starts like this. The run id, the path and the timings differ on every run:

```json
{
  "ok": true,
  "script": {
    "name": "revenue-by-region",
    "sha256": "b7b0935a3d3e15d7149516f5e8057906b1b36d71f8da69f8180faae7bf9d3de9",
    "path": ".../.nf/runs/run_86a81725f38e/script.ts"
  },
  "run": {
    "id": "run_86a81725f38e",
    "mode": "observe",
    "elapsed_ms": 184,
    "resumed_from": null,
    "replay": false
  },
  ...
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

## Check it works

The run worked if `ok` is `true` and Central's revenue is `"1463915.10"`. Confirm the exit code right after the run:

```bash
echo $?
```

It prints `0`. A failed run prints `"ok": false` and an `error` whose `next` says what to do, and exits with a code from 1 to 7 that the [reference](reference.md#exit-codes) lists.

## Use your own database

To point `nf` at your own PostgreSQL, first create the roles that [Set up the identities](security.md#set-up-the-identities) describes. Then save an `nf.yaml` at the top of your project, replacing `db.example.com`, `sales` and the role name with your own:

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

`nf` looks for `nf.yaml` in the current folder and each parent up to the top of the git repository, so commands run inside the project need no `--config`. `nf sources --check` tells you whether a run would accept the identity. The [nf.yaml reference](reference.md#nfyaml) lists every other field. [PostgreSQL](dbs/postgres.md) walks through the whole setup, and [Databases](README.md#databases) lists Db2 for i, the other database with a native adapter, and the experimental ways to connect.

## Next steps

- [Answer a question](guides/answer-a-question.md) shows how to explore the shop and write a script of your own.
- [Read the envelope](guides/read-the-envelope.md) walks through the revenue run's envelope field by field.
- [Change data](guides/change-data.md) proposes a change and has a person apply it.
- [Give a coding agent NormalForm](guides/coding-agents.md) lets an agent such as Claude Code write and run these scripts for you.
- [examples/scripts/README.md](../examples/scripts/README.md) lists more than 25 tested scripts, ordered from a first query to investigations of several steps.
