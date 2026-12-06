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

## Resuming a run

When a run fails after some of its calls succeeded and its run folder exists, `nf run --resume <run id>` answers those calls from the run's journal, the record of each call's rows, instead of sending them again. `nf guide run` lists the other options of a run.
