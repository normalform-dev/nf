# Examples

Each file in this folder is a complete NormalForm script that answers one question about the sample shop, the database that `npm run db:seed` loads. The examples are graded: level 1 starts with a single query and the catalog, and level 5 ends with field notes, proposed changes and investigations of several steps. Together they use every global, member and `meta` field that [`spec/script.d.ts`](../../spec/script.d.ts) declares.

Every file starts with two comment lines. `// Question:` states the question the script answers, and `// Uses:` lists the parts of the script API it uses, so you can find an example of any feature by searching for its name. [`manifest.json`](manifest.json) gives each example's arguments, mode, sources and expected result, and `npm run test:pg` runs every entry against the seeded shop and checks the result and the evidence, so an example that stops working fails the build.

## Run an example

Most examples need only the shop of [`examples/nf.yaml`](../nf.yaml). From the repository's root, with nf built and the sample database running as the [README](../../README.md) describes, run:

```bash
npx nf run examples/scripts/first-query.ts --config examples/nf.yaml
```

Without `--config`, nf reads the file that `NF_CONFIG` names, or else the nearest `nf.yaml` or `nf.yml` from the current folder up to the repository root, as [Where nf finds nf.yaml](../../docs/reference.md#where-nf-finds-nfyaml) describes. The repository's root has no `nf.yaml`, so a command run there needs `--config examples/nf.yaml`. Pass the arguments that the manifest lists with `--args`, and the mode with `--mode`:

```bash
npx nf run examples/scripts/lookup.ts --config examples/nf.yaml --args '{"customer":5,"month":"2024-10"}'
```

Five examples need more than the shop. `named-tool.ts` calls the named tool of [`examples/tools.yaml`](../tools.yaml), so pass `--tools-file examples/tools.yaml --source shop-tools`. The other four read a second source named `archive`, which is a copy of the shop that lacks the orders placed after 2025-12-24 and restricts `customers.name`. To make that copy, create a seeded database named `shop_archive` and delete its late orders as the admin role of the compose container:

```bash
node scripts/test-db.mjs shop_archive
podman compose exec postgres psql -U postgres -d shop_archive -c "DELETE FROM order_lines WHERE order_id IN (SELECT id FROM orders WHERE order_date >= '2025-12-25')" -c "DELETE FROM orders WHERE order_date >= '2025-12-25'" -c "ANALYZE"
```

Use `docker compose` in place of `podman compose` if Docker runs the container. Then copy `examples/nf.yaml` to `examples/archive.yaml` and add the source under its `sources:`:

```yaml
  archive:
    type: postgres
    host: 127.0.0.1
    port: 54329
    database: shop_archive
    user: nf_reader
    password: ${NF_READER_PASSWORD:-nf-reader-dev}
    restricted: [public.customers.name]
    statementTimeoutMs: 2000
```

`restricted-tokens.ts` reads only the archive, so run it with `--source archive`. `sources-overview.ts`, `two-sources.ts` and `archive-note.ts` read both sources, so run them with `--source shop,archive`:

```bash
npx nf run examples/scripts/two-sources.ts --config examples/archive.yaml --source shop,archive
```

## The examples, in order

| # | File | Level | Question | Uses |
|---|---|---|---|---|
| 1 | [first-query.ts](first-query.ts) | 1 | How many regions, customers, orders and order lines does the shop hold? | `sql`, `meta.name`, `meta.description` |
| 2 | [lookup.ts](lookup.ts) | 1 | Which orders did one customer place in one month, and what did each come to? | `sql`, `sql.decimal`, `meta.args`, `query.opts`, `rows.truncated` |
| 3 | [tables.ts](tables.ts) | 1 | Which schemas and tables does the shop have, and about how many rows does each table hold? | `catalog.schemas`, `catalog.tables`, `parallel` |
| 4 | [relations.ts](relations.ts) | 1 | How does an order line lead to its customer's region, column by column? | `catalog.columns`, `catalog.keys` |
| 5 | [explore.ts](explore.ts) | 1 | What is in the order_lines table, and which of its columns hold money? | `catalog.search`, `catalog.sample`, `catalog.profile` |
| 6 | [revenue.ts](revenue.ts) | 2 | What was the revenue of each region and month in one year, and who were the five largest customers? | `sql.id`, `sql.bucket`, `sql.decimal`, `sql.limit`, `parallel`, `phase`, `meta.phases`, `rows.ref` |
| 7 | [top-per-group.ts](top-per-group.ts) | 2 | Who was the largest customer of each region in one year, and what did they spend? | `sql`, `sql.decimal`, `sql.id`, `meta.args` |
| 8 | [status-mix.ts](status-mix.ts) | 2 | What share of each year's orders was returned? | `sql.bucket`, `sql.decimal`, `meta.returns` |
| 9 | [plan-first.ts](plan-first.ts) | 2 | What columns would an export of every order line hold, and how many rows, before running it? | `query.describe`, `query.explain`, `budget.rows` |
| 10 | [group-by-column.ts](group-by-column.ts) | 2 | How many rows share each value of a column that the caller names? | `args`, `sql.id`, `catalog.columns`, `meta.whenToUse` |
| 11 | [evidence-refs.ts](evidence-refs.ts) | 2 | How much did the shop sell in 2025, and which statement, source and columns does the figure come from? | `rows.ref`, `rows.columns`, `rows.source`, `rows.elapsedMs`, `rows.truncated`, `rows.cached`, and `--resume` and `--replay` in the manifest |
| 12 | [cut-at-limit.ts](cut-at-limit.ts) | 2 | Which customers placed no order in 2025, and is the list complete? | `query.opts`, `rows.truncated`, `parallel` |
| 13 | [named-tool.ts](named-tool.ts) | 2 | What was the Central region's revenue in 2025, asked through the shop's named tool? | `tools` |
| 14 | [fan-out.ts](fan-out.ts) | 3 | For each region, who was its largest customer in 2025, and which product did that customer buy most? | `pipeline`, `sql.limit`, `phase` |
| 15 | [integrity-checks.ts](integrity-checks.ts) | 3 | Does the shop hold orphan rows or impossible values? | `parallel`, `phase`, `log`, `meta.phases` |
| 16 | [budget-aware.ts](budget-aware.ts) | 3 | What was the revenue of each month, for as many months as the statement budget allows? | `budget.statements`, `budget.rows`, `budget.seconds`, `meta.budget` |
| 17 | [big-result.ts](big-result.ts) | 3 | Which order lines did the Central region sell in 2025, as a file rather than in the envelope? | `save`, `query.opts`, `meta.budget` |
| 18 | [sku-targets.ts](sku-targets.ts) | 3 | Which of the caller's products missed their 2025 unit target, and by how much? | `local.table` with rows and with a query, `local.sql` |
| 19 | [above-median.ts](above-median.ts) | 3 | How many customers in each region spent more in 2025 than their region's median customer? | `local.table`, `local.sql` |
| 20 | [sources-overview.ts](sources-overview.ts) | 4 | Which sources does this run have, on which engines, and how many tables does each hold? | `sources`, `source.name`, `source.card`, `source.catalog`, `meta.sources` |
| 21 | [two-sources.ts](two-sources.ts) | 4 | Which 2025 orders does the shop have that the archive lacks, and what do they come to? | `source`, `source.sql`, `local.table`, `local.sql`, `meta.sources` |
| 22 | [restricted-tokens.ts](restricted-tokens.ts) | 4 | Which customers placed the most orders, on a source where customer names are restricted? | `local.table`, `local.sql`, restricted columns |
| 23 | [propose-note.ts](propose-note.ts) | 5 | What values does orders.status hold, written down as a field note for the next agent? | `catalog.profile`, `notes.propose` |
| 24 | [read-notes.ts](read-notes.ts) | 5 | What have earlier runs and people written down about the orders table, and where does "returned" appear? | `catalog.notes`, `catalog.search`, and `nf notes accept` in the manifest |
| 25 | [archive-note.ts](archive-note.ts) | 5 | Up to which day does the archive hold orders, recorded as a field note on the archive? | `source.sql`, `source.notes`, `meta.sources` |
| 26 | [update-note.ts](update-note.ts) | 5 | Do the field notes about orders.status still describe the data, and which ones does this run fix or delete? | `catalog.notes`, `notes.update`, `notes.delete` |
| 27 | [investigate-returns.ts](investigate-returns.ts) | 5 | Which region and month of 2025 had the highest share of returned orders, and which products drove it? | `phase`, `meta.phases`, `sql.bucket`, `parallel`, `log` |
| 28 | [checks.ts](checks.ts) | 5 | What does nf do with a misspelled column, a hidden write, a proposed change and a large read? | `query.describe`, `query.explain`, `propose`, `apply`, the catalog |
| 29 | [propose-change.ts](propose-change.ts) | 5 | Can one customer's open 2024 orders be marked shipped, once a person approves the change? | `propose`, `apply`, propose and apply mode |

The Uses column shortens each file's own `// Uses:` line to the features the example is there to show.

## Changes take two runs

`propose-change.ts` shows the only way a script changes data. Run it in propose mode, and nf runs the `UPDATE` in a transaction that it rolls back and reports the change with a token:

```bash
npx nf run examples/scripts/propose-change.ts --config examples/nf.yaml --mode propose --args '{"customer":5}'
```

A person reads the change's count and sample in the envelope and approves its token. Only then does a second run in apply mode commit it:

```bash
npx nf run examples/scripts/propose-change.ts --config examples/nf.yaml --mode apply --approve <token> --args '{"customer":5}'
```

The manifest runs both steps. `npm run db:seed` puts the shop's rows back as they were, but it keeps the ledger of applied tokens in `.nf/runs`, so a repeated apply of the same token is refused until you remove the token's lines, as [Change data](../../docs/guides/change-data.md#put-the-shop-back) explains.

## Recovery pairs

[`examples/recover/`](../recover) holds one folder per error code that a script can fix, and one folder per cause inside it, such as `UNKNOWN_COLUMN/misspelled-column`. Each holds `fails.ts`, which ends with that code, `fixed.ts`, which takes the legitimate path and returns, and `run.json`, which states the cause in one sentence and gives the arguments, mode, budget and sources both runs use, `"noJournal": true` for a run with `--no-journal`, and `"toolboxOnly": true` for a run configured by `examples/tools.yaml` alone, with `--tools-file` and no `nf.yaml`. When the fix is in how the script runs rather than in its text, as for a run in the wrong mode, `run.json` gives the changed options under `fixed`. `REFUSED` has one folder for each cause a script can fix, and `test/unit/examples.test.ts` gives the reason for each of its other causes, such as an apply that only a person may approve. The fix for `READ_ONLY` and `RESTRICTED` is always the documented path (a proposed change, or tokens counted in the workspace), never a way around the check.
