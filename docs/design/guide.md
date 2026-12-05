> Snapshot of the Guide tab of the design doc [Normal Form: a universal agent language for SQL databases](https://claude.ai/artifact/GuS9uLhsSwdfBaEH4e9AXm), exported 2026-12-05. The doc is the source of truth; this copy is for reading beside the code. The repository's [ROADMAP](../ROADMAP.md) changes the doc's phase order: PostgreSQL comes first.

# Normal Form: a universal agent language for SQL databases

2026-12-05 · Adam Shedivy


## Summary

Normal Form is a proposed standard for how an agent works with a SQL database: the agent writes one short program per question, and the database side answers with one document. SQL stays. The unit around it changes from a statement to a run.

The name comes from Boyce–Codd normal form: Raymond Boyce co-designed SQL, and a normal form is one standard shape for data. Normal Form is one standard shape for how an agent and a database talk. The command is nf.

- **The problem.** Agents use a database the way a person does: send one statement, read the rows, think, send the next. Three things slow them down: dialect syntax, a new sign-on and job for every command, and one command per model turn.
- **The language.** A Normal Form script is TypeScript with a fixed set of globals: `sql`, `catalog`, `source`, `local`, `parallel`, `pipeline`, `propose`. It runs in a sandbox that has no network and no files. Its only way out is a database call.
- **Dialects.** Normal Form adds no new query language. Each database publishes a dialect card, `describe` checks a statement against the real engine before anything runs, and a small closed set of portable fragments covers what differs mechanically.
- **Knowledge.** A catalog gives every engine's schema in one shape, and field notes keep what earlier runs learned, each with its proof. Research puts the remaining difficulty here, not in writing SQL.
- **Safety.** A run is in one of three modes: observe, propose or apply. Read-only is enforced by the database account and the engine, never by a keyword check. A write is first proposed in a transaction that is rolled back, and applied only with an approval the model cannot give itself.
- **Evidence.** Every run on every database returns the same envelope: the answer, and the list of statements behind it.
- **Adoption.** A database joins by implementing one adapter contract. An existing MCP Toolbox `tools.yaml` loads as it is. The `ibmi run` design for Db2 for i is the first implementation.
- **Core.** The standard itself is three files with no dependencies: the script types, the adapter interface with its card, and the envelope schema. It builds on JDBC, ODBC and ISO SQL and replaces none of them.
- **Prototype.** A runtime with adapters for SQLite, DuckDB and PostgreSQL ran one script unchanged on all three and passed 31 checks. They include writes that a keyword check lets through and the engine refuses.
- **Not yet shown.** No model was in the loop, and no database was reached over a network. The saving in turns and tokens is a claim, and the guide says how to measure it.

The contracts and the full engine matrix are in the Reference tab ([reference.md](reference.md)).


## The problem: agents use the human interface

An agent that answers one question sends many statements, and each one is a separate model turn through an interface built for a person at a prompt. Writing SQL is no longer the hard part. Everything around the statement is.

| Finding | Measured | Source |
|---|---|---|
| Statements per task | An o3 agent sent 12.67 SQL queries per task. Hints about which column holds what cut that to 10.38 | [Liu et al., CIDR 2026](https://www.vldb.org/cidrdb/papers/2026/p32-liu.pdf) |
| Repeated work | Across 50 attempts at one task, fewer than 10 to 20% of the sub-plans were distinct | [Liu et al., CIDR 2026](https://www.vldb.org/cidrdb/papers/2026/p32-liu.pdf) |
| Trial writes | At Neon, agents created 20 times more branches than people, and did 50 times more rollbacks | [Liu et al., CIDR 2026](https://www.vldb.org/cidrdb/papers/2026/p32-liu.pdf) |
| Dialect | On 500 aligned questions, Claude Opus 5.5 scores 90.0 on SQLite, 87.0 on PostgreSQL and 84.4 on MySQL | [BIRD Mini-Dev, 2026 update](https://huggingface.co/datasets/birdsql/bird_mini_dev) |
| Private schemas | On 812 tables from private warehouses, the best agent frameworks reach 10.8%, and 30.1% with expert hints | [BEAVER](https://arxiv.org/abs/2409.02038) |
| Rows through the model | Counting traces through retrieval tools took 89 turns and $10.35. A short program that called a SQL tool in a sandbox took 7 turns and $0.23 | [Arize Phoenix, August 2026](https://arize.com/blog/phoenix-mcp-sql-code-mode/) |

Three things follow.

- **SQL is not the bottleneck.** A current model writes a correct statement about 87 times in 100 on a schema it can see, in three dialects.
- **Knowing the database is.** Accuracy on private warehouses is a fraction of that, and hints nearly triple it. A [September 2026 study](https://arxiv.org/html/2609.03141) finds that the remaining failures of coding agents are dominated by missing knowledge of the data environment, and that schema exploration stays a large share of their turns.
- **The loop is the cost.** The same study finds that newer models need about 4 times fewer turns than o3. The turns that remain still carry rows through the model's context.


### Three bottlenecks

| Bottleneck | What happens today | What it costs |
|---|---|---|
| Syntax | The agent learns each dialect from error messages: the row limit, date functions, quoting, where the catalog lives | Turns spent on retries, and 3 to 6 points of accuracy between dialects on the same questions |
| Jobs | Each command signs on, runs one statement and signs off | The sign-on for every statement, and no state shared between steps |
| Single commands | One statement per model turn. Rows come back as text into the context | Turns and tokens grow with the number of statements. The model joins and adds by reading |


### What has not changed

ODBC (1992) and JDBC (1997) standardized how a program sends one statement and reads one result. A database MCP server puts that same statement behind a tool call. The unit is still one statement and one grid of rows, which is what a person at a terminal needs.

An agent needs a different unit: a whole investigation, with its discovery, its limits and its proof.


## What exists today and where each stops

Every piece of the answer exists somewhere. No project puts them behind one interface, and no standard describes a scripted, multi-statement agent interface that returns a log of what ran.

| What exists | What it standardizes | Where it stops |
|---|---|---|
| [MCP Toolbox for Databases](https://mcp-toolbox.dev) | Sources, parameterized SQL tools, toolsets and sign-in, declared in one `tools.yaml`. 48 source types | One fixed statement per tool call. No loop, no dialect layer, no limit across calls. Rows come back as JSON text without the statement, the source or the timing |
| Database MCP servers: Snowflake, BigQuery, Supabase, Neon, DBHub and others | An `execute_sql` tool, usually with a read-only switch and a row cap | Each one differs in tool names, limits and what read-only means. One statement per call |
| [Agentic Data Protocol](https://github.com/agenticdataprotocol/agenticdataprotocol), Microsoft SQL MCP Server | Typed intents or entity operations in place of SQL. In the protocol's words, "Agents never write raw queries" | It gives up the language models already write well. One intent per call |
| [ADBC](https://arrow.apache.org/adbc/) and Arrow Flight SQL | One driver API and wire format with columnar results. About 22 drivers | A statement API for programs. It carries no read-only rule, no limits and no record of what ran |
| [Substrait](https://substrait.io) | Query plans that move between engines | Still before version 1.0. A plan is not something a model writes or a person reviews |
| [SQLGlot](https://github.com/tobymao/sqlglot) | Translation between 32 dialects | Its documentation says it is not a validator. It cannot know what a given database holds |
| Semantic layers: Open Semantic Interchange, MetricFlow, Malloy | Shared definitions of metrics and joins | They answer the questions someone modeled in advance. Most schemas have no model |
| Code mode: [Anthropic](https://www.anthropic.com/engineering/code-execution-with-mcp), [Cloudflare](https://blog.cloudflare.com/code-mode), [Arize](https://arize.com/blog/phoenix-mcp-sql-code-mode/) | The model writes a program that calls tools in a sandbox. Rows stay out of the context | Generic. Nothing in it knows about a database: no check before running, no read-only rule, no trial writes, no proof |


### What each gap costs

- **Fixed statements.** Toolbox is safe because a person wrote every statement. For anything else the agent falls back to `execute-sql`, which the [Toolbox documentation](https://mcp-toolbox.dev/integrations/postgres/tools/postgres-execute-sql) says "shouldn't be used for production agents".
- **Read-only by keyword.** A [June 2026 advisory](https://github.com/bytebase/dbhub/security/advisories/GHSA-mwwr-p57h-56pf) showed that DBHub's read-only mode rested on a check of each statement's first keyword, and that a `SELECT` could still write through a function call. DBHub now adds each engine's own read-only mode, and its [documentation](https://dbhub.ai/config/read-only-mode) calls the result "a guardrail, not a permission boundary".
- **Approval that disappears.** Neon's documentation warns that under code mode an approval prompt for a tool may never appear, because the program calls the tool and the person never sees the call.
- **Rows as instructions.** In July 2025, [General Analysis showed](https://generalanalysis.com/blog/supabase-mcp-blog) that text stored in a support ticket could direct an agent with a privileged database role to copy private rows into a place the attacker could read.
- **No cost limit.** The research for this guide found no database MCP server that documents a limit on total cost across a task. BigQuery's `maximumBytesBilled` applies to one statement.


### What Normal Form takes from each

| From | Normal Form keeps |
|---|---|
| Toolbox | The configuration vocabulary: source, tool, toolset, parameters, sign-in. Reviewed statements stay available as tools |
| Database MCP servers | Each engine's own read-only mechanism, used through one switch |
| ADBC | The driver layer, where a driver exists |
| SQLGlot and Substrait | Optional help with translation, not a requirement |
| Semantic layers | Their definitions, imported into the catalog as knowledge |
| Code mode | The script and the sandbox |


## The proposal on one page

Normal Form standardizes five things. Each replaces something an agent works out by trial today.

| Part | What it standardizes | What an agent has today |
|---|---|---|
| Script | The program: `meta`, one async function, a fixed set of globals | One statement per tool call |
| Card and catalog | What a database says about itself: its dialect, its objects, their types, and notes from earlier runs | A different catalog query per engine, learned by trial |
| Adapter | What a database implements: a short list of operations and one error shape | A driver per engine, each with its own behavior |
| Guard | The mode of a run, read-only, budgets, and what may leave the sandbox | A flag per tool, or nothing |
| Envelope | The result: the answer, the evidence, proposed changes, the budget spent | Rows as text |

*(Diagram in the source doc: the agent writes a script; the runtime runs it in a sandbox; every call crosses a bridge, where the guard, the budgets and the evidence live, to one adapter per database.)*

The script never holds a connection. Each call crosses to the bridge as data, and the bridge decides whether it is sent. That one checkpoint is what makes the same rules hold on every engine.


## The language: scripts, not statements

The unit of work is a script: one TypeScript file with a `meta` literal and one function. The agent writes it, a person can review it, the host can store it, and one run executes it. The SQL inside is the database's own SQL.

This script is one of those the prototype runs, shortened by a few lines. It answers "revenue by region and month, and the five largest customers" with two statements in one model turn.

`ts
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
      GROUP BY 1, 2 ORDER BY 1, 2`.opts({ label: "revenue by region and month" }),
    () => sql<Top>`
      SELECT c.id, c.name, ${revenue} AS revenue
      FROM order_lines l
      JOIN orders o ON o.id = l.order_id
      JOIN customers c ON c.id = o.customer_id
      WHERE o.order_date >= ${from} AND o.order_date < ${to}
      GROUP BY c.id, c.name ORDER BY SUM(l.amount) DESC, c.id ${sql.limit(5)}`.opts({ label: "top 5 customers" }),
  ]);
  if (!byMonth || !top) throw new Error("a query failed");

  return { year: args.year, byMonth, top5: top, evidence: { byMonth: byMonth.ref, top5: top.ref } };
}
`


### What the script shows

1. **`meta` is a literal.** The host reads the name, the argument schema and the phases without running the script.
2. **`sql` is a tagged template.** Every `${value}` becomes a bound parameter. The API has no way to build a statement by joining strings.
3. **Four fragments carry the dialect.** `sql.id`, `sql.limit`, `sql.bucket` and `sql.decimal` are written by the adapter in its own syntax. The rest of the text goes to the engine as written.
4. **A query is lazy.** `await` runs it. `.describe()` and `.explain()` check it without running it. A query placed inside another `sql` is spliced in, with its parameters.
5. **`parallel` runs both statements in one turn.** A call that fails becomes `null` in its slot. The script decides what that means.
6. **Rows carry their origin.** `byMonth.ref` names the evidence entry for the statement that produced them.
7. **The return value is all the model sees.** Rows that the script does not return never enter the context.


### The SDK

Every name is a global. A script imports nothing.

| Global | What it does |
|---|---|
| `sql` | Builds a statement for the default source |
| `catalog` | Schemas, tables, columns and keys, in the same shape on every engine |
| `source(name)`, `sources` | The other configured sources, each with its own `sql`, `catalog` and dialect card |
| `local` | The run's workspace: a local SQL engine for rows the script fetched |
| `tools` | Reviewed statements that the operator published, called by name |
| `propose`, `apply` | Trial writes and approved writes |
| `parallel`, `pipeline` | Run calls together. A failed call is `null` |
| `phase`, `log` | Progress that a person watching the run can read |
| `budget` | What the run may still spend |
| `save` | Write rows to a file in place of returning them |


### Rules of the language

- **A failed call is data. A refusal is not.** Inside `parallel` and `pipeline`, an error from the database becomes `null`. A refusal by the guard or a spent budget ends the run.
- **Rows are strict.** Reading a column that the statement did not return throws, and the message lists the real columns.
- **A run is repeatable.** `Date.now()`, `Math.random()` and `new Date()` with no argument throw. The time comes from the database or from the arguments. This is what makes resume and replay exact.
- **The sandbox has one door.** A script has no network, no file system and no imports. Every effect is a call across the bridge, and the guard sees each one.


### Why TypeScript and not a new language

- **Models already write it.** A new language has no training data and no tooling.
- **Types catch errors before a statement runs.** `nf types` generates row types from the catalog, so a misspelled column fails the type check.
- **The language is a binding.** Each SDK call is one JSON message across the bridge. The standard defines those messages, so a Python binding is the same language with another syntax.


## Portable SQL without a new query language

Normal Form makes the loop portable and leaves the SQL native. A script holds the database's own SQL. Three mechanisms let one script run on several engines: the dialect card, a check before running, and four portable fragments.


### Why not a new language

- **Models already write SQL.** One model scores 84 to 90 on the same questions in three dialects. A new language starts with no training data.
- **A translator cannot know the database.** It can turn `LIMIT` into `FETCH FIRST`. It cannot tell whether a column exists or what type an expression has.
- **Intent protocols give up too much.** A typed intent covers a lookup or a filter. An investigation needs joins, windows and the system's own services.


### The dialect card

Every adapter publishes a card: what an agent and the runtime need to know about the engine, as data. The values below are the cards of the prototype's three adapters.

| Field | PostgreSQL | SQLite | DuckDB |
|---|---|---|---|
| Parameter marker | `$1` | `?` | `?` |
| Unquoted names fold to | Lower case | No folding | No folding |
| Row limit | `LIMIT` | `LIMIT` | `LIMIT` |
| Catalog | `pg_catalog`, `information_schema` | `sqlite_master`, `pragma_*` | `duckdb_tables()`, `information_schema` |
| Types of expression columns from describe | Yes | No | Yes |
| Exact decimals | Yes | No: stored as floats | Yes |
| Row estimate | Yes | No | Yes |
| Read-only enforced by | The transaction | The connection | The connection |
| Statements run together | No | No | Yes |

A card also carries a few lines of notes for the agent. PostgreSQL's says: "A WITH clause can hold INSERT, UPDATE or DELETE. Only the read-only transaction refuses it."

Two more fields are proposed and not in the prototype: the routines with side effects, and the statements that change a session setting.


### The check before running

`describe` sends a statement to the engine's own parser and returns its columns and types, or one error in the common shape. Nothing runs.

The engine is the only complete judge of its own dialect. An agent on an unfamiliar engine writes a statement, describes it, and corrects it from the error, inside one run and without reading a row.


### Four portable fragments

The adapter writes these in its own syntax. The script never writes a parameter marker: each `${value}` becomes `$1`, `?`, `@p1` or `:1` as the card says.

| Fragment | PostgreSQL | SQLite | DuckDB |
|---|---|---|---|
| `sql.id("o", "order_date")` | `o.order_date` | `o.order_date` | `o.order_date` |
| `sql.limit(5)` | `LIMIT 5` | `LIMIT 5` | `LIMIT 5` |
| `sql.bucket("month", d)` | `to_char(d, 'YYYY-MM')` | `strftime('%Y-%m', d)` | `strftime(d, '%Y-%m')` |
| `sql.decimal(x, 2)` | `CAST(x AS DECIMAL(38, 2))` | `printf('%.2f', x)` | `CAST(x AS DECIMAL(38, 2))` |

- **Names.** `sql.id` writes a plain name bare, so the engine's own case rule applies. It quotes any other name in the engine's style.
- **Limits.** On an engine whose card says `fetch-first`, such as Db2 for i or Oracle, `sql.limit(5)` becomes `FETCH FIRST 5 ROWS ONLY`.
- **The set is closed.** A fragment enters the standard only when the difference is mechanical and every adapter can write it. A script cannot define one.


### The canonical statement

The evidence records two texts for each call: the statement as sent, and a canonical form in which a fragment appears as `{bucket month {id o.order_date}}` and a parameter as `?`. The canonical form is the same on every engine. The resume journal uses it as the key, and it lets a reviewer compare two runs on different engines.


### What stays native

Functions, date arithmetic, JSON operators and system services differ between engines, and Normal Form does not hide that. A script that uses them is a script for that engine. The check before running tells the agent at once when a statement does not fit.

A host can add translation with a tool such as SQLGlot, or accept query plans in Substrait form. Both are optional help beside the standard.


## The catalog: what an agent knows before it asks

The research says the open problem is knowing the database, so the catalog is the part of Normal Form with the most to gain. It has three layers, and each one answers a question that an agent otherwise spends statements on.

| Layer | Question it answers | Where it comes from |
|---|---|---|
| Structure | What tables, columns and keys exist? | The engine's own catalog, mapped by the adapter to one shape |
| Content | What do the values look like? | Samples and profiles, computed on request and cached |
| Field notes | What did earlier runs learn? | Agents and people, with proof attached |


### Structure

Four calls return the same rows on every engine. The adapter reads `information_schema`, `pg_catalog`, `QSYS2.SYSCOLUMNS` or a `PRAGMA`, and the script never sees the difference.

| Call | Returns |
|---|---|
| `catalog.schemas()` | Schema name, and which one is the default |
| `catalog.tables(schema?)` | Name, table or view, row count when the engine keeps one |
| `catalog.columns(table)` | Name, position, portable type, native type, nullable, default, primary key |
| `catalog.keys(table)` | Primary, foreign and unique keys, with the table each foreign key points to |

`nf types` turns the same rows into TypeScript declarations. A script that reads a column that does not exist then fails the type check, before any statement is sent.


### Content

Three more calls are proposed. The prototype does not implement them.

| Call | Returns |
|---|---|
| `catalog.search(text)` | Tables, columns, notes and saved scripts whose name or description matches |
| `catalog.sample(table, n)` | A few rows, with restricted columns replaced by tokens |
| `catalog.profile(table)` | For each column: distinct count, share of nulls, smallest and largest value, most common values |

A profile answers the questions that cause most wrong joins and filters: whether a column is a key, whether a status column holds `'A'` or `'ACTIVE'`, whether a date column is a date or a number.


### Field notes

A field note is one fact about the data that a run established and a later run can use.

`yaml
kind: note
source: shop
about: orders.status
fact: Cancelled orders keep their lines. Exclude status 'X' before summing revenue.
evidence: run 7f3a, statement 4
fingerprint: orders@9c1e
status: proposed
`

| Rule | Why |
|---|---|
| A note cites the statement that showed the fact | A reader can run the statement again |
| A note carries a fingerprint of the table's columns | When the table changes, the note is marked stale |
| A note written by an agent starts as `proposed` | Text that came from rows can carry an instruction. A person or a host policy accepts a note before later runs see it as fact |
| Notes are files beside the configuration | They are reviewed and versioned like code |

Three results support this layer. Hints about the data cut the statements per task by 18% ([Liu et al.](https://www.vldb.org/cidrdb/papers/2026/p32-liu.pdf)). Expert hints raised accuracy on private warehouses from 10.8% to 30.1% ([BEAVER](https://arxiv.org/abs/2409.02038)). Contexts that agents wrote and kept improved accuracy and reduced exploration ([Patel et al.](https://arxiv.org/html/2609.03141)).

Definitions from a semantic layer are imported as accepted notes. A team that has modeled its metrics keeps that work.


## The adapter contract, engine by engine

An adapter is the only code written for one database. It answers a fixed set of calls from the runtime. The sandbox, the guard, the budgets, the evidence and the change logic are shared by every engine.


### What an adapter implements

| Call | What it does | Rule |
|---|---|---|
| `card` | Returns the dialect card | Data, not code |
| `describe(text)` | The columns and types of a statement | Prepares only. Nothing runs |
| `execute(text, params, { maxRows })` | Runs a statement on the read path | The engine refuses a write. It fetches one row more than `maxRows`, so a cut-off result is known |
| `explain(text, params)` | The optimizer's estimate | Never runs the statement. Every number is optional |
| `catalog` | Schemas, tables, columns, keys | One row shape on every engine |
| `transaction(fn, { commit })` | The write path, on a separate connection | Commits only when asked, and only when `fn` returns |
| `cancel(call)` | Stops a running statement | The adapter also keeps its own deadline |
| `fragments` | The portable fragments, written in this dialect | A closed set. A script cannot add one |
| `close()` | Ends the session |  |

The prototype's adapters implement every call except `cancel`. The declaration file is in the Reference tab.


### One error shape

Every engine reports a misspelled column differently. An adapter maps each error to one of six codes.

| Code | Means | Also carries |
|---|---|---|
| `UNKNOWN_COLUMN` | The statement names a column that does not exist | `candidates`: the real column names |
| `UNKNOWN_TABLE` | The statement names a table that does not exist | `candidates`: the real table names |
| `SYNTAX` | The engine could not parse the statement | `position`, when the engine gives one |
| `READ_ONLY` | The engine refused a write on the read path |  |
| `TYPE` | A value or an expression has the wrong type |  |
| `OTHER` | Anything else | `sqlstate` and the engine's message |

An agent that receives `UNKNOWN_COLUMN` with the real names corrects the statement in one step. Where the engine names no candidates, the adapter takes them from the catalog.


### Portable types

A value has the same form in a script on every engine.

| Portable type | Arrives in a script as |
|---|---|
| `integer` | A number up to 2^53 − 1, a decimal string above that |
| `decimal` | A string with the column's scale, such as `"10.10"`. Never a float |
| `float` | A number |
| `text` | A string |
| `boolean` | `true` or `false` |
| `date` | `"YYYY-MM-DD"` |
| `timestamp` | An ISO 8601 string |

The three other types are `json`, `bytes` and `unknown`. Each column also keeps the engine's own type name.


### What eleven engines offer

The table is drawn from each vendor's documentation, read on 5 December 2026. The Reference tab holds the full matrix and the pages behind it.

| Engine | Describe without running | Read-only the engine enforces | Estimate before running | Schema change in a rolled-back transaction |
|---|---|---|---|---|
| PostgreSQL | Parse and Describe in the wire protocol | `default_transaction_read_only`. The session can switch it off | `EXPLAIN (FORMAT JSON)`: rows, cost | Rolled back |
| MySQL | `COM_STMT_PREPARE` | `SET SESSION TRANSACTION READ ONLY`. The session can switch it off | `EXPLAIN FORMAT=JSON`: rows, cost | Commits |
| SQL Server | `sp_describe_first_result_set` | None for a session. A read-only database, or the login's rights | `SET SHOWPLAN_XML ON`: rows, cost | Mostly rolled back |
| Oracle | `OCI_DESCRIBE_ONLY` | `SET TRANSACTION READ ONLY`. A `READ_ONLY` session parameter from 23ai | `EXPLAIN PLAN`: cost. It writes to a plan table | Commits |
| Db2 for i | `PREPARE` and `DESCRIBE OUTPUT` | `SET TRANSACTION READ ONLY`. The JDBC `access` property is checked in the driver | None through SQL. The query governor refuses on its own estimate | Rolled back, with journaling |
| SQLite | `sqlite3_prepare`. An expression has no type | Open the file read-only | None | Rolled back |
| DuckDB | `DESCRIBE` of a query | `access_mode=READ_ONLY` | `EXPLAIN (FORMAT json)`: rows | Not confirmed |
| Snowflake | `cursor.describe()` in the Python connector | None found. The role's privileges | `EXPLAIN USING JSON`: partitions, bytes | Commits. Zero-copy `CLONE` exists |
| BigQuery | A dry run returns the schema | None. IAM roles | A dry run returns bytes | Refused. Table `CLONE` exists |
| Trino | `PREPARE` and `DESCRIBE OUTPUT` | `START TRANSACTION READ ONLY` | `EXPLAIN (FORMAT JSON)`: rows, bytes, cost | Depends on the connector |
| ClickHouse | `DESCRIBE (SELECT …)` | `readonly=1`. The session cannot undo it | `EXPLAIN ESTIMATE`: rows | No transactions outside an experimental feature |


### What the matrix decides

1. **A check before every run can be required.** All eleven engines describe a statement without running it.
2. **The session setting is a second layer, not the floor.** On PostgreSQL, MySQL and Oracle the session can switch it off. SQL Server, Snowflake and BigQuery have none for a session. Only ClickHouse documents a setting that the session cannot undo. The floor is what the identity is allowed to do, and the envelope records which mechanism was in force.
3. **An estimate has no common unit.** `explain` returns optional fields: rows, bytes, cost. A budget names the field it limits. SQLite and Db2 for i give no estimate through SQL.
4. **A rollback is a trial for rows, not for schema.** `propose` covers insert, update, delete and merge. A schema change needs a branch or a clone.
5. **The engine's timeout cannot be relied on.** MySQL's applies to `SELECT` only, SQL Server has none on the server, and BigQuery's is best effort. The adapter keeps a deadline and cancels.
6. **ADBC supplies the driver for nine of the eleven.** Its driver list has none for Oracle or Db2.


### Db2 for i as a worked case

| Contract | On Db2 for i |
|---|---|
| Session | One connection is one job. A run holds its jobs for the whole investigation |
| Describe | `PREPARE` and `DESCRIBE OUTPUT` |
| Read-only | The user profile's authority is the floor, which is what IBM i security already rests on. The driver's `access` property is a second check, made in the driver |
| Estimate | The predictive query governor refuses a statement whose estimated run time is over `QRYTIMLMT` |
| Cancel | `QSYS2.CANCEL_SQL` for the job |
| Catalog | `QSYS2.SYSTABLES`, `SYSCOLUMNS` and the constraint views |


## Safety: observe, propose, apply

A run is in one of three modes. Whoever starts the run sets the mode. The script cannot change it.

| Mode | What a script can do | What enforces it |
|---|---|---|
| `observe` (default) | Read | The engine: every session opens read-only. The bridge refuses `propose` and `apply` |
| `propose` | Read, and try a write that is rolled back | The adapter: an insert, update, delete or merge runs in a transaction that never commits. The script gets a change record: the statement, the rows affected, a before and after sample, and a token |
| `apply` | Commit a change whose token was approved | The bridge: the token must be on the approved list given when the run started. The adapter commits only if the statement affects the same number of rows as when it was proposed |

The approval comes from outside the model: a person, or a policy of the host. A script that proposes a change and a script that applies it are two runs, with a decision between them.

A transaction that is rolled back covers changes to rows. It does not cover changes to the schema: on MySQL, Oracle, Snowflake and BigQuery a `CREATE` or an `ALTER` commits by itself. A schema change is proposed on a branch or a clone where the engine has one, and refused where it has none.


### Read-only has four layers

No layer is complete alone, so Normal Form requires all four.

1. **The identity.** A run signs on as the user, or as a role the user chose. A profile that cannot write is the only complete guard, and the envelope records which identity ran.
2. **The session.** The adapter opens read sessions in the engine's own read-only mode. On PostgreSQL, MySQL and Oracle a session can switch that mode off again, so the bridge also refuses any statement that changes a session setting. Where an engine has no such mode, as on SQL Server, the read path runs in a transaction that is always rolled back.
3. **The statement.** The engine classifies a statement when it describes it. A keyword list is not a classifier: it misses a write inside a common table expression, and it refuses a column named `update_date`.
4. **Routines with side effects.** A function can run a command, send mail, write a file or call a URL from inside a `SELECT`. Each dialect card lists those routines, and the bridge refuses them in `observe`.

The list of routines is never complete, which is why the identity comes first. The prototype met this on DuckDB: a database opened read-only still wrote a file with `COPY … TO`, until file access was switched off as well.


### Budgets

A run has five meters. When one is spent, the run ends with its own exit code and the envelope says which.

| Meter | Counts | Why |
|---|---|---|
| Statements | Calls sent to a source | Stops a loop from flooding the system |
| Rows | Rows fetched into the sandbox or the workspace | Bounds memory and transfer |
| Seconds | Wall time of the run | Bounds a stuck run |
| Estimate | What the engine expects a statement to read, taken from `explain` before it runs | Refuses the full scan of a large table before it starts. On a warehouse billed by bytes scanned, this is the cost limit. Engines report rows, bytes or cost units, so a limit names its unit |
| Result bytes | The size of what the script returns | Bounds what reaches the model |


### What may leave the sandbox

The sandbox boundary is the model boundary. Rows that a script fetches stay in the sandbox and the workspace. Three things leave: the return value, `log` lines, and the handles of saved artifacts.

- **Restricted columns.** A card or a field note can mark a column as restricted. The bridge then replaces each value with a keyed token before the row enters the sandbox. Equal values get equal tokens, so a script can still join, group and count. The value itself reaches neither the script nor the model.
- **Data is not an instruction.** Text read from a database is untrusted. Normal Form cannot stop a model from being persuaded by a row. It limits what a persuaded model can do: the sandbox has no network, a run is read-only by default, and a write needs an approval the model cannot produce.


## The evidence envelope

Every run returns one JSON document with the same fields on every database: the answer first, then what proves it.

| Field | Holds |
|---|---|
| `ok` | Whether the script returned |
| `script` | Its name, the SHA-256 of its text, and where the copy that ran is kept |
| `run` | The run id, the mode, the elapsed time, and the run it resumed from |
| `sources` | For each source used: its name, engine and version, the identity the run signed on as, and the read-only mechanism in force |
| `result` or `error` | What the script returned, checked against `meta.returns`. Or a code, a message, the call that failed and the line of the script |
| `evidence` | One entry per call, in order: `ref`, phase, label, source, the statement as sent, its parameters, row count, `truncated`, the engine's estimate, elapsed time, `cached`, and when the system answered |
| `changes` | One entry per `propose` or `apply`: the statement, rows affected, a before and after sample, the token, and whether it was applied |
| `artifacts` | Files the script saved: name, path, rows, columns |
| `warnings` | Calls that failed and were turned into `null` |
| `budget` | Each meter: its limit and what was spent |

This is the envelope that the prototype returned for the revenue script on PostgreSQL, with long values cut. The prototype does not yet write `sources` or the mode of the run.

`json
{
  "ok": true,
  "script": { "name": "revenue-by-region", "sha256": "bfe3fc05…", "path": "runs/run_801ae647/script.ts" },
  "run": { "id": "run_801ae647", "elapsed_ms": 125, "resumed_from": null },
  "result": {
    "year": 2025,
    "byRegion": { "Central": "1463915.10", "East": "1619740.69", "North": "1300494.52", "South": "1530335.57", "West": "1587669.66" },
    "evidence": { "byMonth": "q1", "top5": "q2" }
  },
  "evidence": [
    {
      "ref": "q1",
      "phase": "Aggregate",
      "label": "revenue by region and month",
      "source": "pg",
      "statement": "SELECT r.name AS region, to_char(o.order_date, 'YYYY-MM') AS month, … FROM order_lines l JOIN …",
      "portable": "SELECT r.name AS region, {bucket month {id o.order_date}} AS month, … FROM order_lines l JOIN …",
      "params": ["2025-01-01", "2026-01-01"],
      "rows": 60,
      "truncated": false,
      "elapsed_ms": 94,
      "cached": false
    }
  ],
  "changes": [],
  "artifacts": [],
  "warnings": [],
  "budget": {
    "statements": { "total": 200, "spent": 2 },
    "rows": { "total": 200000, "spent": 65 },
    "seconds": { "total": 120, "spent": 0.125 }
  }
}
`


### Why the answer and the evidence are separate

- **The model reads little.** The answer is what the script chose to return. The rows stay in the run folder.
- **A claim can be checked.** A script puts `rows.ref` next to a number it reports. A reviewer finds `q7` in `evidence` and has the exact statement and its parameters.
- **A run can be repeated.** The journal behind the envelope holds every call and its answer. `--resume` reuses the calls that did not change, and `--replay` sends nothing.
- **One parser.** A host that reads a Normal Form envelope from PostgreSQL reads one from Db2 for i or Snowflake with the same code.


### Exit codes

| Exit | Meaning |
|---|---|
| 0 | The script returned |
| 1 | The script failed: a bug, an unknown column, a CPU or memory limit |
| 2 | Usage: a bad script, bad `meta`, bad arguments |
| 3 | A call failed on the database, outside `parallel` and `pipeline` |
| 4 | A statement or an action was refused by the guard |
| 5 | Sign-on failed |
| 6 | A budget is spent |
| 7 | An approval is missing, or a proposed change no longer matches |


## The workspace: rows stay out of the model

Every run has a local SQL engine of its own, called `local`. A script loads rows into it, joins rows from different sources there, and returns only the result.

| Need | Without a workspace | With the workspace |
|---|---|---|
| Join rows from two databases | The rows pass through the model, or an administrator links the databases | Each source sends its rows to the workspace, and the join is one SQL statement |
| Work on a result too large to return | Return a sample and hope it represents the rest | Load it once, query it several times, return the totals |
| Ask a second question of the same rows | Query the source again | Query the workspace |


### How a script uses it

This is the cross-source script of the prototype, simplified. Customers live in PostgreSQL and orders live in SQLite.

`ts
const pg = source("pg"), lite = source("lite");

const customers = pg.sql`
  SELECT c.id, c.name, r.name AS region
  FROM customers c JOIN regions r ON r.id = c.region_id`;
const revenue = lite.sql`
  SELECT o.customer_id, ${lite.sql.decimal(lite.sql`SUM(l.amount)`, 2)} AS revenue
  FROM order_lines l JOIN orders o ON o.id = l.order_id
  GROUP BY 1`;

// Neither query is awaited. The rows go from each source to the workspace.
await parallel([
  () => local.table("customers", customers),
  () => local.table("revenue", revenue),
]);

const byRegion = await local.sql`
  SELECT c.region, SUM(CAST(v.revenue AS DECIMAL(18, 2))) AS revenue
  FROM revenue v JOIN customers c ON c.id = v.customer_id
  GROUP BY 1 ORDER BY 1`;
`

| Call | What happens |
|---|---|
| `local.table(name, query)` with a query that was not awaited | The rows go from the source to the workspace. They never enter the sandbox. The script gets the row count and the column names |
| `local.table(name, rows)` | Rows that the script already holds are loaded |
| `local.sql` | The same tag, the same fragments and the same evidence as any source |


### Rules

- **The workspace lasts as long as the run.** Nothing in it reaches a source, and it is deleted with the run unless the script saves an artifact.
- **Loads count.** Rows loaded into the workspace are charged to the rows meter.
- **The proof stays connected.** A workspace statement is an evidence entry like any other, and each loaded table records the entry of the statement that filled it.
- **Restricted values stay tokens.** A restricted column arrives as tokens, and equal values have equal tokens, so the join still works.
- **The engine is not fixed.** The prototype uses DuckDB. The standard asks for a SQL engine with a dialect card.


### Why not join inside a database

Foreign tables, linked servers and query engines such as Trino also join across systems. Each needs an administrator to set it up first, and each runs the join with a database's rights. The workspace needs no setup and holds only what the run was allowed to read. Where a federated engine already exists, it is one more source.


## Architecture and surfaces

Normal Form is one runtime with three surfaces, and it reads an existing MCP Toolbox configuration without changes.

| Surface | For | What it offers |
|---|---|---|
| Library | A host that embeds Normal Form: an agent framework, an IDE, a database vendor's own tooling | `run(script, options)` returns the envelope. The host supplies the adapters and the policy |
| CLI | An agent with a shell, a person, a CI job | `nf run`, `check`, `types`, `catalog`, `runs`, `scripts`, `sources` |
| MCP server | An agent without a shell | Three tools: `search`, `describe`, `run`. Each saved script is also a tool of its own |

The MCP surface stays at three tools however many databases and statements sit behind it. `search` finds tables, columns, notes and saved scripts. `describe` returns types as TypeScript, or the columns of a statement without running it. `run` takes a script and returns the envelope.


### One run, one session

A run opens each source once, holds a small pool for its whole life (4 connections by default), and closes it at the end. Every statement of the investigation shares that sign-on. A command-line tool that connects per command pays the sign-on for every statement; on IBM i that is a new job each time. A host can also keep a session warm between runs, as the `ibmi` CLI already does for SSH systems.


### How an MCP Toolbox configuration maps

[MCP Toolbox for Databases](https://mcp-toolbox.dev/documentation/introduction/) (v1.19.0, 4 December 2026) is the closest existing standard, and Normal Form keeps its vocabulary. The table uses the flat `tools.yaml` format, where each resource is one YAML document with a `kind` and a `type`.

| In Toolbox | In Normal Form |
|---|---|
| `kind: source`, `type: postgres` and 47 other types | A source. The `type` selects the adapter, and the connection fields are read as they are |
| `kind: tool` with a `statement` | A named tool. A script calls it as `tools.search_hotels_by_name({ name })`, and the MCP server still lists it |
| `parameters` | Bind values, as in Toolbox |
| `templateParameters`, which Toolbox [warns](https://mcp-toolbox.dev/documentation/configuration/tools/) are prone to SQL injection | Checked identifiers (`sql.id`), or refused |
| `kind: toolset`, `kind: group` | A named set of tools and saved scripts |
| `kind: authService`, `authRequired`, a parameter filled from a token claim | The identity of the run. The bridge fills such a parameter; the script never sees it |
| `secure: true` on a parameter | A value the host supplies at start and the model never sees |
| `readOnly: true` on a source, [engine-enforced](https://mcp-toolbox.dev/documentation/configuration/security/read-only/) for Cloud SQL, AlloyDB and BigQuery | `observe` mode, required of every adapter |
| `<engine>-execute-sql`, which the docs say [should not be used for production agents](https://mcp-toolbox.dev/integrations/postgres/tools/postgres-execute-sql/) | `sql` in a script, under the guard and the budget |
| Prebuilt `list_schemas`, `list_tables`, `get_query_plan` | `catalog.*` and `.explain()`, with one row shape on every engine |
| `--sql-commenter` trace tags | The run id and the call's `ref`, added to the statement as a comment |


### Three ways to combine them

1. **Import.** Normal Form reads the Toolbox file and connects with its own adapter. Everything in this guide is available where an adapter exists.
2. **Transport.** Normal Form runs beside the agent and reaches the database through a running Toolbox server. A `sql` call becomes a call of that server's `execute_sql` tool. This works against any Toolbox server today, at the lowest conformance level: Toolbox returns no column types and has no transactions, so `describe` and `propose` are off.
3. **Upstream.** Toolbox gains a `kind: script` resource and a `run_script` tool. Toolbox is written in Go, so it would embed a JavaScript sandbox. This is the integrated form, and it needs the Toolbox maintainers.


## Prototype: one script on three engines

A prototype of the runtime and three adapters ran every part of this design that needs no network. Its demo makes 31 checks and all of them pass, also from a clean copy of the code.

| Part | Built with |
|---|---|
| Sandbox | QuickJS compiled to WebAssembly, as in the `ibmi run` prototype |
| Adapters | SQLite 3.54.1, DuckDB 2.0.1, and PostgreSQL 19.0 through PGlite, which runs PostgreSQL in the same process |
| Workspace | DuckDB in memory |
| Data | 5 regions, 2,000 customers, 20,000 orders and 60,000 order lines, the same rows in each engine |

The code is in `handoff/assay-prototype/` on branch `claude/ibm-i-cli-improvements-gn1ffu` of the replica repository. `npm ci` and `npm run demo` repeat every result below. The prototype predates the name, so its folder and identifiers still say Assay.


### What ran

| Claim | Result |
|---|---|
| One script runs unchanged on three engines | All three returned the same 60 region-months and the same five customers, to the cent. Central, January 2025: 148 orders, 111,447.48 |
| Without the fragments the engines disagree | The same question written with `date_trunc`: SQLite has no such function, and DuckDB and PostgreSQL return the month as different text |
| `describe` finds a misspelled column before anything runs | `UNKNOWN_COLUMN` on all three, with `orders.order_date` among the candidates. No statement ran |
| The engine refuses a write that a keyword check passes | `WITH gone AS (DELETE … RETURNING id) SELECT COUNT(*) FROM gone` begins with an allowed word. PostgreSQL and DuckDB refused it in read-only mode, and SQLite rejects the syntax. The table held 60,000 rows before and after |
| Two databases are joined without rows in the model | Customers came from PostgreSQL and orders from SQLite. 9,876 rows went to the workspace, 65 rows entered the sandbox, and the answer equals the single-engine answer |
| A write is proposed, then applied | On all three engines `propose` reported 149 rows and changed nothing. `apply` without approval ended the run. With the approved token it committed 149 rows |
| An estimate limit stops a statement before it runs | DuckDB expected 60,149 rows and PostgreSQL 60,543. The table has 60,000. With a limit of 1,000 the statement was not sent. SQLite gives no estimate, so the limit does not apply there |
| Generated types catch a wrong column | The compiler said: "Property 'order_dat' does not exist on type 'OrdersRow'. Did you mean 'order_date'?" |
| A run resumes | A second run of the same script sent no statement and returned the same result |


### What the engines taught

The design changed wherever an engine did not behave as expected.

1. **A read-only database is not a sandbox.** DuckDB opened read-only still wrote a file with `COPY … TO`. It also needed `enable_external_access=false`.
2. **A read-only transaction can be undone.** On PostgreSQL, `SET TRANSACTION READ WRITE` reversed it before the first query. The adapter now runs each statement alone in its own transaction.
3. **A default row limit can make an answer wrong.** A load that was cut at 5,000 rows produced a wrong join and no error. `local.table` now refuses rows that were cut, and a load from a query has no row limit.
4. **Money needs a fixed form.** SQLite stores decimals as floats, and the three drivers return decimals, dates and large integers differently. This produced `sql.decimal` and the portable types.
5. **Quoting a name changes its meaning.** On PostgreSQL a quoted name must match the stored case. `sql.id` therefore leaves a plain name bare.
6. **Describe is uneven.** SQLite gives no type for an expression column, and the card says so.
7. **Engines allow different things.** DuckDB refused an update of a table that a foreign key points to. SQLite and PostgreSQL accepted it.


### What the prototype does not show

- **No database over a network.** There is no PostgreSQL server, no Db2 for i and no warehouse. PGlite has one session and no cursor. The IBM i system could not be reached from the environment where this was built.
- **Parts not built.** `cancel`, catalog search, samples and profiles, field notes, restricted columns, named tools, the limit on result size, the MCP server and the Toolbox import.
- **A narrow `propose`.** It covers an update of a table with a single-column primary key. Insert, delete and the check for a changed row count were not exercised.
- **No model in the loop.** Turns and tokens were not measured. For the small result of the demo script the envelope (about 7,000 bytes) is larger than the rows it describes (4,597 bytes), so the saving depends on how much data a question touches.


## Design decisions: a small core on existing standards

A review of the design on 5 December 2026 settled five points. Where they differ from an earlier section, this section wins.


### The core is three files

The standard is types and schemas with no dependencies. Everything else is an implementation or an optional extension.

| Core | Implementation or extension |
|---|---|
| The script types: what an agent writes against | The sandbox, the CLI, the MCP server |
| The adapter interface and the card: about six functions and one data object | The workspace, field notes, the Toolbox import |
| The envelope schema: what comes back | A parser or translator such as SQLGlot |

A conformance kit tests the three files. The prototype's QuickJS and DuckDB dependencies belong to its runtime, not to the core.


### JDBC and ODBC stay underneath

Nothing is wrong with the existing driver standards. They already hold most of the adapter contract, and Normal Form adds what sits above the statement: the run, the guard and the evidence.

| Normal Form needs | Already standardized as |
|---|---|
| A check without running | Prepare and describe in ISO dynamic SQL, ODBC and JDBC |
| One parameter style | `?` in ODBC and JDBC |
| Tables, columns, keys | The metadata calls: `SQLTables`, `SQLColumns`, `DatabaseMetaData` |
| The dialect card | `SQLGetInfo` and `DatabaseMetaData` |
| One error shape | SQLSTATE |
| Portable fragments | The escape clauses `{fn}`, `{d}`, `{ts}` |
| Cancel and timeout | `SQLCancel`, `Statement.cancel()` |

An adapter is therefore mostly a mapping from a driver that exists. One generic adapter over JDBC and one over ODBC or ADBC would cover most engines. For Db2 for i the driver is jt400 behind Mapepire.


### A profile of standard SQL, not a dialect

Normal Form defines no dialect and translates nothing. It names a small profile of ISO SQL that a script may assume, and the conformance kit tests it.

- **In the profile.** Joins, `GROUP BY`, `CASE`, `CAST`, `COALESCE`, common table expressions, window functions, single-quoted strings, double-quoted identifiers.
- **Standard but not universal.** `FETCH FIRST`, `INFORMATION_SCHEMA`, `EXTRACT`, and `||` for concatenation.
- **Not standard.** Date formatting, most string and date functions, JSON operators. These stay native and are checked by describe.
- **Row limits move to the API.** The adapter stops fetching at the limit, so most scripts need no `sql.limit`.
- **The catalog comes from the driver's metadata calls**, not from `INFORMATION_SCHEMA`.


### The card stays, and the standard is its base

Two alternatives were weighed and set aside.

| Alternative | Why not |
|---|---|
| A compiler that parses SQL and emits each dialect | A new database needs a grammar and a generator for its whole dialect. Meaning does not translate even where syntax does. The model already writes each dialect, and the engine's own compiler is reached through describe |
| A query builder in the style of SQLAlchemy's expression language | The agent would stop writing SQL, which is what models do best |

SQLAlchemy's dialect system is the part to copy: declared flags, a few rendering hooks, and reflection calls. JDBC's `DatabaseMetaData` and the `paramstyle` of Python's DB-API follow the same pattern.


### How a new database is ported

1. **Start from the base card.** It is ISO SQL: `?` markers, double-quoted identifiers, upper-case folding, `FETCH FIRST`, SQLSTATE classes. An engine's card lists only its differences. Db2 for i is close to the base.
2. **Inherit by family.** Redshift and CockroachDB extend the PostgreSQL card. MariaDB extends MySQL.
3. **Derive what the driver knows.** Quoting, folding and feature flags come from the driver's metadata calls where a JDBC or ODBC driver exists.
4. **Run the conformance kit.** Each failure names the card field or the function to fix.
5. **Compile only the seams.** The `sql` tag turns parameters, identifiers and a few fragments into native text. That is the whole compiler.


## Path to a standard

The standard is six small files and a test suite. A database joins by passing the suite at one of three levels.


### What the standard consists of

| File | Defines | Today |
|---|---|---|
| `script.d.ts` | The globals of a script | In the prototype |
| `bridge.schema.json` | Each message between a script and the runtime. This is the core that does not depend on a programming language | Implemented in the prototype, not yet written as a schema |
| `adapter.d.ts` | What a database implements | In the prototype |
| `card.schema.json` | The dialect card | A TypeScript type in the prototype |
| `envelope.schema.json` | The result of a run | A schema exists for `ibmi run` |
| `note.schema.json` | A field note | Proposed |
| Conformance suite | Scripts, each with the envelope it must produce | The prototype's demo is the start of it |


### Conformance levels

| Level | The adapter provides | A script can then | Example |
|---|---|---|---|
| 1 Query | Execute with parameters, a row limit, a deadline, the common errors, the catalog structure | Read, with evidence and budgets. The account must be read-only, because the adapter cannot enforce it | Normal Form over a running Toolbox server |
| 2 Check | Describe, explain, read-only enforced by the engine, cancel | Check a statement before running it, limit by estimate, rely on the engine to refuse a write | The prototype's three adapters, without cancel |
| 3 Change | The transaction path | Propose and apply changes to rows | The prototype's three adapters |

An adapter states its level in its card, and the envelope repeats it. Branching is a capability beside the levels: where a card declares that the engine can branch or clone, `propose` also covers schema changes.


### Roadmap

*(Diagram in the source doc: four phases with a gate between each. 1 · Db2 for i: `ibmi run` ships as the first adapter; gate: live checks pass on a real IBM i. 2 · Second engine: shared runtime, a PostgreSQL adapter, conformance suite; gate: one script, same envelope on two engines. 3 · Toolbox: `tools.yaml` import, MCP server with three tools; gate: an unchanged `tools.yaml` runs. 4 · Standard: spec draft, public benchmark, upstream proposal.)*

Phase 1 is already specified. The `ibmi run` handoff builds the script, the sandbox, the budgets and the envelope for one engine. Describe, the catalog calls and `propose` are added on top of it in phase 2.


### What to measure first

Normal Form claims fewer turns and fewer tokens at equal or better accuracy. Nobody has tested that claim. The first benchmark runs one model on the same questions through three interfaces.

| Arm | Interface |
|---|---|
| A | One SQL statement per tool call |
| B | Generic code mode: a sandbox with one `execute_sql` function |
| C | Normal Form: catalog, describe, workspace and field notes |

- **Question sets.** BIRD Mini-Dev for three dialects, and a set on private schemas such as BEAVER.
- **Measures.** Accuracy, model turns, tokens, statements sent, statements refused.
- **What would count against Normal Form.** If arm C does not beat arm B on private schemas, the catalog and the field notes do not earn their place.


### Open questions

| Question | Recommendation |
|---|---|
| Where does it live: a project of its own, or a proposal inside MCP Toolbox? | Build it standalone with Toolbox import first. Propose `kind: script` upstream when the conformance suite exists |
| Are the package name normalform and the command nf free? | Check package registries and trademarks before a public draft. Neither is checked yet |
| One script language or several? | TypeScript first. Publish the bridge schema so that a Python binding can follow |
| How do rows cross the bridge? | JSON in the first version. Arrow for the path from a source to the workspace, where ADBC drivers already produce it |
| Who accepts a field note? | A person, until there is evidence of how often notes written by agents are wrong |


## Sources

The figures in the problem section were checked against the linked pages on 5 December 2026. Engine facts come from the vendor pages listed in the Reference tab, and a cell that could not be confirmed there says so.


### Research on agents and databases

- Liu et al., [Supporting Our AI Overlords: Redesigning Data Systems to be Agent-First](https://www.vldb.org/cidrdb/papers/2026/p32-liu.pdf), CIDR 2026
- Patel et al., [What Happens When the Model Eats the Stack?](https://arxiv.org/html/2609.03141), September 2026
- [BIRD Mini-Dev](https://huggingface.co/datasets/birdsql/bird_mini_dev), 2026 update: 500 questions aligned across SQLite, MySQL and PostgreSQL
- [BEAVER](https://arxiv.org/abs/2409.02038): text-to-SQL on private data warehouses


### Code mode

- Anthropic, [Code execution with MCP](https://www.anthropic.com/engineering/code-execution-with-mcp)
- Cloudflare, [Code Mode](https://blog.cloudflare.com/code-mode)
- Arize, [blog post on SQL tools](https://arize.com/blog/phoenix-mcp-sql-code-mode/)[ and code mode in the Phoenix MCP server](https://arize.com/blog/phoenix-mcp-sql-code-mode/), August 2026


### Existing interfaces

- [MCP Toolbox for Databases](https://mcp-toolbox.dev): documentation, the [repository](https://github.com/googleapis/mcp-toolbox), the [execute-sql tool](https://mcp-toolbox.dev/integrations/postgres/tools/postgres-execute-sql) and the [prebuilt configurations](https://mcp-toolbox.dev/documentation/configuration/prebuilt-configs/)
- DBHub, [Read-Only Mode](https://dbhub.ai/config/read-only-mode), and the [advisory of June 2026](https://github.com/bytebase/dbhub/security/advisories/GHSA-mwwr-p57h-56pf)
- [Agentic Data Protocol](https://github.com/agenticdataprotocol/agenticdataprotocol)
- Neon, [MCP server documentation](https://neon.com/docs/ai/neon-mcp-server)
- General Analysis, [Supabase MCP can leak your entire SQL database](https://generalanalysis.com/blog/supabase-mcp-blog), July 2025
- Apache Arrow, [ADBC driver status](https://arrow.apache.org/adbc/current/driver/status.html)
- [Substrait](https://substrait.io) and [SQLGlot](https://github.com/tobymao/sqlglot)


### This project

- [Code mode for the ibmi CLI](https://claude.ai/artifact/9J1B4Pmx6feQqmV4QumYgK): the design that Normal Form generalizes
- `handoff/code-mode/` in the replica repository: the brief and prototype for `ibmi run`
- `handoff/assay-prototype/` in the replica repository: the three-engine prototype and its output

