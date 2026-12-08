# Picking the feature for a question

Each example below is a tested script on the sample shop. `nf guide example <name>` prints one, and `nf guide examples` lists them all with their questions. [examples.md](examples.md) gives the same list with the globals each example uses.

| Kind of question | Feature | Example |
|---|---|---|
| What is in this table, and which column means X? | `catalog.search`, `catalog.sample`, `catalog.profile` | `explore` |
| One record or a short list, chosen by arguments | `sql` with bound values, `meta.args` | `lookup` |
| A total by month, year or region | `sql.bucket`, `sql.decimal` | `revenue` |
| The largest item in each group | SQL window functions | `top-per-group` |
| Several independent figures at once | `parallel` | `integrity-checks` |
| A follow-up query for each item of a list | `pipeline` | `fan-out` |
| Is a list complete, or was it cut? | `.opts({ limit })`, `rows.truncated` | `cut-at-limit` |
| What would a large query return, before running it? | `query.describe`, `query.explain` | `plan-first` |
| A comparison over more rows than one call returns | `local.table`, `local.sql` | `above-median` |
| A join across two sources | `meta.sources: "many"`, `source(name)`, `local.table` | `two-sources` |
| A count or join over a restricted column | tokens in the workspace | `restricted-tokens` |
| An answer too large for the envelope | `save()` | `big-result` |
| A question a named tool already answers | `tools` | `named-tool` |
| A loop that must stop before the budget does | `budget.statements`, `budget.rows` | `budget-aware` |
| What earlier runs and people wrote down about a table | `catalog.notes` | `read-notes` |
| A fact worth keeping for the next agent | `notes.propose` with evidence refs | `propose-note` |
| A note that a run found wrong or out of date | `notes.update`, `notes.delete` | `update-note` |
| An investigation of several steps | `phase`, `meta.phases`, `log` | `investigate-returns` |
| A change to data | `propose` in propose mode | `propose-change` |

## A jdbc source

A source whose `nf sources` entry shows `"type": "jdbc"` is a database `nf` reached through a JDBC driver it does not know. Its card's `engine` is the product the driver reported, such as `mysql` or `sqlite`, and its notes list the functions and keywords the driver reports: read `source(name).card` before writing SQL, and write that engine's own SQL. Parameters are `?`. `sql.limit` and `sql.bucket` are `nf`'s best guess for the product, so check them on the first run. The source is level 1: `explain` gives no estimate and `propose` is refused.

## Tools on a Toolbox source

A source whose `nf sources` entry shows `"type": "toolbox"` offers the tools of its MCP Toolbox file as `tools.<name>({ ... })`, which MCP Toolbox runs itself. Their rows come back like a `sql` call's, but each column's type is read off the values, so cast a number you compare or add up in a later `sql` call. A tool may return more rows than the call keeps: check `rows.truncated` as for `sql`. The source has no writer, so `propose` is refused on it. Its engine may be PostgreSQL or MySQL: read `source(name).card` for the parameter style (`$1` or `?`) and the notes.

## Counting things, not joined rows

A join repeats a thing once for each row it matches. When the question counts things, such as customers, count their distinct key, such as `COUNT(DISTINCT c.customer_id)`, rather than `COUNT(*)` over the joined rows. When it adds up a value that belongs to each thing, such as the price of each product, take each thing once before the sum, for example from a subquery that selects each key and its value once, because a sum over the joined rows adds the value again for every match.

A text column may hold several items in one value, such as a comma-separated list, or spell one thing several ways, such as with different case or spacing. Look at a sample of its values with `catalog.sample` or a small query, decide from the question what one thing is, and split or normalise the values in SQL so that each thing counts once.

## Resuming a run

When a run fails after some of its calls succeeded and its run folder exists, `nf run --resume <run id>` answers those calls from the run's journal, the record of each call's rows, instead of sending them again. `nf guide run` lists the other options of a run.
