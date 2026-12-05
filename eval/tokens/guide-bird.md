# NormalForm guide (nf 0.1.0)

## How to run a script

Write one script per question. A script is TypeScript with no imports: `meta`, then a default function that receives the args and returns the answer. From a shell, pipe it to `nf run`:

```bash
nf run - --args '{"year": 2025}' <<'EOF'
export const meta = {
  name: "revenue-by-month",
  description: "Revenue by month for one year",
  args: { type: "object", required: ["year"], properties: { year: { type: "integer" } } },
};
export default async function (args) {
  // A value in ${...} is a bound parameter; sql.id, sql.bucket and sql.decimal are portable fragments.
  const month = sql.bucket("month", sql.id("o", "order_date"));
  return await sql`SELECT ${month} AS month, ${sql.decimal(sql`SUM(l.amount)`, 2)} AS revenue
    FROM order_lines l JOIN orders o ON o.id = l.order_id
    WHERE EXTRACT(YEAR FROM o.order_date) = ${args.year} GROUP BY ${month} ORDER BY 1`;
}
EOF
```

Through MCP, pass the same script's text and args to the run tool.

stdout is one JSON envelope. Read `ok` first, then `result`. When `ok` is false, `error.next` says what to do. Always read `warnings`, which names a result cut at its row limit, and `evidence`, which lists every statement the script sent.

Exit codes: 0 the script returned a result; 1 the script failed; 2 usage; 3 a call failed on the database; 4 a statement or an action was refused; 5 sign-on failed; 6 a budget is spent; 7 an approval is missing.

## Sources

### bird (the default source)

- Engine: postgresql 17.12, level 2: reads, describe and explain
- Writer: none, so the source only reads and `propose` is refused
- Notes from the dialect card: Unquoted names fold to lower case; a quoted name must match the stored case. A WITH clause can hold INSERT, UPDATE or DELETE. Only the read-only transaction refuses it. One statement per call: the extended protocol refuses text with several statements. In observe mode the bridge refuses a statement that calls a routine on guard.sideEffectRoutines, such as dblink or pg_advisory_lock, and a DO block. At sign-on the adapter also finds the functions the reading identity may execute that call a listed routine, read a view that does, run dynamic SQL, or are written in an untrusted language or in C outside an extension, and the views it may select whose definition calls or reads one; it refuses a statement that calls such a function or names such a view, in every mode. A routine reached in any other way, such as through a trigger or an operator, is not checked; the identity's privileges guard those. COPY to STDOUT or from STDIN is refused on the read path, because its data does not arrive as rows. numeric arrives as a string; bigint arrives as a string when it does not fit a JavaScript number. timestamptz arrives in UTC with a Z; timestamp without time zone arrives with no zone. Both keep PostgreSQL's fractional digits. A date or timestamp that PostgreSQL writes as infinity, -infinity or with BC arrives as PostgreSQL's own text, such as "0044-03-15 BC". real and double precision NaN, Infinity and -Infinity arrive as the strings "NaN", "Infinity" and "-Infinity". An array arrives as a JSON array (nested for more dimensions) whose elements follow the rules above; its column type is unknown. An array of box, or of any type whose array delimiter is not a comma, arrives as PostgreSQL's array text, such as "{(1,1),(0,0);(3,3),(2,2)}"; its column type is unknown.
- Names: an unquoted name folds to lower case, and `sql.id` quotes every name with `"`. The portable fragments become:
  - `` sql.id("order_date") `` → `"order_date"`
  - `` sql.limit(10) `` → `LIMIT 10`
  - `` sql.bucket("month", sql.id("order_date")) `` → `to_char("order_date", 'YYYY-MM')`
  - `` sql.decimal(sql`SUM(amount)`, 2) `` → `CAST(SUM(amount) AS DECIMAL(38, 2))`

## What this run allows

- Modes: `observe` (the default) reads only. This server never applies a change; a person applies it with `nf run --mode apply --approve <token>`.
- Limits: statements 200, rows 1000000000, seconds 120, resultBytes 9007199254740991, artifactBytes 100000000; estimatedRows is off. `meta.budget` can only lower them. Never pass a larger `--budget` to get past a limit: restructure the script, or tell the person how much the question needs. Each `sql` call returns at most 1000 rows unless `.opts({ limit })` says otherwise, and a cut result is named in `warnings`.
- Field notes: notes exists. `notes.propose` writes a proposed note there, and a person accepts it with `nf notes accept`.
- Runs folder: none, so runs keep no journal, `--resume` and `--replay` have nothing to read, and `save()` is refused.

## Script globals

Every global a script sees, and the members of each. guide with topic "<name>" prints one in full, such as guide with topic "catalog.profile", and guide with topic "script" prints all of script.d.ts.

- `sql: SqlTag`
  - `sql.id(...names: string[]): Fragment`
  - `sql.limit(n: number): Fragment`
  - `sql.bucket(unit: "year" | "month" | "day", expr: Fragment | Query<any>): Fragment`
  - `sql.decimal(expr: Fragment | Query<any>, scale: number): Fragment`
- `catalog: Catalog`
  - `catalog.schemas(): Query<CatalogSchema>`
  - `catalog.tables(schema?: string): Query<CatalogTable>`
  - `catalog.columns(table: string): Query<CatalogColumn>`
  - `catalog.keys(table: string): Query<CatalogKey>`
  - `catalog.notes(table: string): Query<CatalogNote>`
  - `catalog.search(text: string): Query<CatalogSearchRow>`
  - `catalog.sample<R = Row>(table: string, n?: number): Query<R>`
  - `catalog.profile(table: string): Query<ProfileRow>`
- `notes: Notes`
  - `notes.propose(note: NoteProposal): Promise<{ id: string }>`
- `source(name: string): Source`
- `sources: readonly Source[]`
- `local: Workspace`
  - `local.sql: SqlTag`
  - `local.table(name: string, from: Query<any> | readonly object[]): Promise<LoadedTable>`
- `propose(statement: Query<any>): Promise<Change>`
- `apply(change: Change): Promise<Applied>`
- `parallel<T extends readonly (() => unknown)[] | []>(thunks: T): Promise<{ -readonly [K in keyof T]: T[K] exte…`
- `pipeline<I, A>(items: readonly I[], s1: Stage<I, I, A>): Promise<(A | null)[]>` (+2 overloads)
- `phase(title: string): void`
- `log(message: string): void`
- `budget: { /** Statements sent to sources and the workspace. */ readonly statements: Meter; /** Rows read by c…`
  - `budget.statements: Meter`
  - `budget.rows: Meter`
  - `budget.seconds: SecondsMeter`
- `tools: { readonly [name: string]: (args?: Record<string, Bindable | readonly boolean[]>) => ToolCall }`
- `save(name: string, rows: readonly object[]): Promise<Artifact>`
- `args: { readonly [name: string]: any }`

## Errors

When a run fails, `error.next` says what to do. guide with topic "<CODE>" explains a code, with the tested recovery for it.

Fixed by changing the script or its arguments:

- `REFUSED`: Read the message for the cause, and do not send the call again in another form: a write goes through propo…
- `READ_ONLY`: A write goes through propose() in a run started with --mode propose, which shows the change and writes n…
- `RESTRICTED`: Return the restricted column's tokens as they are, or load the table with local.table and count or join…
- `BUDGET_EXCEEDED`: Spend less: aggregate in SQL, merge statements, and return totals or save() the rows
- `ESTIMATE_EXCEEDED`: Narrow the statement with a filter, or aggregate it in SQL, so that the optimizer expects fewer …
- `TIME_EXCEEDED`: Make the statements fewer or cheaper
- `REPLAY_MISS`: A replay answers only the calls the earlier run made, so replay the script unchanged, or use --resume …
- `UNKNOWN_COLUMN`: Pick the right name from candidates, or look it up with catalog.columns(table) or catalog.search(te…
- `UNKNOWN_TABLE`: Pick the right name from candidates, or look it up with catalog.tables() or catalog.search(text), an…
- `SYNTAX`: Fix the statement at the place position gives, in the dialect of the source's engine
- `TYPE`: Cast the value or the column so that the types match, or pass a parameter of the right type
- `TIMEOUT`: Make the statement cheaper, for example by filtering on an indexed column or aggregating in SQL, and check…
- `OTHER`: Read the message and the sqlstate, fix the statement, and run it again
- `SCRIPT_ERROR`: Fix the script at the line that at.line gives, using the exception's name and message
- `SCRIPT_UNKNOWN_COLUMN`: Read a column that the message lists, or alias the column in the SQL to the name the script …
- `SCRIPT_CPU_LIMIT`: Move the heavy work into SQL, or into local.sql over a table loaded with local.table, instead of …
- `SCRIPT_MEMORY_LIMIT`: Hold fewer rows in the script: aggregate in SQL, or load a large result with local.table and q…
- `SCRIPT_STACK_LIMIT`: Replace the deep recursion with a loop
- `SCRIPT_BAD_STATEMENT`: Fix the call as the message says
- `BAD_ARTIFACT_NAME`: Name the artifact with letters, digits, _ and - only, with no path and no extension
- `RESULT_INVALID`: Return a value that matches meta.returns, or change meta.returns to describe what the script returns
- `USAGE`: Fix the command; nf guide lists the commands and their options
- `BAD_SCRIPT`: Export meta and a default async function, and make no call at the top level of the module
- `SCRIPT_SYNTAX`: Fix the syntax at the place the message gives, and use only TypeScript that can be erased, such as t…
- `BAD_META`: Export a meta object with plain values, shaped as the message says
- `BAD_ARGS`: Pass arguments that match meta.args, or fix the call's options or parameters as the message says
- `NO_SOURCE`: Name a source that nf.yaml configures; nf sources lists them
- `TOO_MANY_SOURCES`: Pick one source with --source, or set meta.sources to "many" if the script reads several
- `BAD_RUN_ID`: Give a run id as nf runs lists it, such as run_3f2a9c1b04d7
- `NO_SUCH_RUN`: Give a run id that nf runs lists, and check that --runs-dir names the same runs folder as the run that…

Fixed by a person who changes nf.yaml, roles or the network, so stop and tell them what the message says: `DENIED`, `SIGN_ON_FAILED`, `BAD_CONFIG`, `NO_CONFIG`, `ADAPTER_CONTRACT`, `NOT_SEEDED`, `IDENTITY_UNSAFE`, `AUTH_REQUIRED`, `IDENTITY_MAY_WRITE`.

Decided by a person, so stop and tell them what the message says: `APPROVAL_REQUIRED`, `CHANGE_DRIFTED`.

A fault in nf, so tell the person and give them the run id: `INTERNAL`.

## Topics

Call guide with a topic, such as { "topic": "local" }, for one part in full: `script` (the whole script.d.ts), any global or member (`local`, `catalog.profile`, `budget`), `meta`, `envelope`, `errors`, any error code (`BUDGET_EXCEEDED`), `examples`, `example <name>`, `commands`, or any command (`run`).
