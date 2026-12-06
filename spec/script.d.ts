// script.d.ts: the globals of a Normal Form script.
//
// A script is one TypeScript file: `export const meta = {...} satisfies ScriptMeta`, then
// `export default async function (args) { ... }`. It imports nothing; every name below is a global.
// It runs in a sandbox with no network, no files and no clock. Its only way out is a call that
// crosses the bridge, where the run's mode, its budgets and its evidence are kept.
//
// This file declares what the 0.1 runtime implements.

type JsonSchema = { readonly [key: string]: unknown };
type Bindable = string | number | boolean | null | readonly (string | number)[];
type Row = Record<string, unknown>;

/**
 * What a script says about itself, read before it runs: `export const meta = {...} satisfies ScriptMeta`. A meta that
 * breaks a rule below stops the run with BAD_META before anything is sent.
 */
interface ScriptMeta {
  /** The script's name, in kebab-case: lower-case words joined by hyphens, such as revenue-by-region. */
  name: string;
  /** One sentence saying what the script answers. nf scripts and the MCP tool of a saved script show it. */
  description: string;
  /** When to pick this script over another, for a saved script that an agent chooses from a list. */
  whenToUse?: string;
  /** The steps of the script, in order. phase(title) marks where each starts, and the evidence records it per call. */
  phases?: readonly { title: string; detail?: string }[];
  /** A JSON Schema the run's args are checked against before the script starts. A mismatch is BAD_ARGS. */
  args?: JsonSchema;
  /** A JSON Schema the return value is checked against. A mismatch is RESULT_INVALID. */
  returns?: JsonSchema;
  /** "many" lets the run configure several sources. Default "one", and a run of several sources is then TOO_MANY_SOURCES. */
  sources?: "one" | "many";
  /** Lowers the run's limits. It can never raise them. A spent limit ends the run with BUDGET_EXCEEDED. */
  budget?: { statements?: number; rows?: number; seconds?: number; estimatedRows?: number; resultBytes?: number; artifactBytes?: number };
}

/** The same value form on every engine. */
type PortableType = "integer" | "decimal" | "float" | "text" | "boolean" | "date" | "timestamp" | "json" | "bytes" | "unknown";
/**
 * How a value arrives in a script:
 *   integer   a number up to 2^53 - 1, a decimal string above that
 *   decimal   a string with the column's scale ("10.10"), never a float
 *   float     a number, or the string "NaN", "Infinity" or "-Infinity"
 *   text      a string;  boolean  true | false
 *   date      "YYYY-MM-DD";  timestamp  an ISO 8601 string. A value the engine cannot write that way
 *             (PostgreSQL's infinity, or a BC date) arrives as the engine's own text
 *   array     a JSON array of its elements' values, with type "unknown"
 *   json      the parsed value;  bytes  a base64 string;  NULL  null
 */
interface Column { name: string; type: PortableType; nativeType: string | null; scale?: number; inferred?: boolean }

/** Where a result came from. Non-enumerable, so JSON.stringify of the rows drops it. */
interface Provenance {
  /** The evidence entry of the statement that produced these rows: "q1", "q2", ... */
  readonly ref: string;
  /** The columns the statement returned, in order, with their portable and native types. */
  readonly columns: readonly Column[];
  /** True when the statement had more rows than the call's limit. */
  readonly truncated: boolean;
  /** The source the statement ran on, or "local" for the workspace. */
  readonly source: string;
  /** The time the statement took. A call answered from the journal gives the time it took in the run that journaled it. */
  readonly elapsedMs: number;
  /** True when a resumed run answered the call from the journal. */
  readonly cached: boolean;
}
/** Rows are strict: reading a column the statement did not return throws, and the error lists the real columns. */
type Rows<R = Row> = R[] & Provenance;

interface CallOptions {
  /** Shown in progress and in the evidence. */
  label?: string;
  phase?: string;
  /**
   * Rows to fetch. Default 1000. The adapter stops fetching at the limit and sets `truncated`. A call
   * running beside others waits until the rows they may still read leave room for its limit.
   */
  limit?: number;
}
/** The optimizer's estimate. A field the engine does not give is null. */
interface Estimate { estimatedRows: number | null; plan: string }

/** A piece of SQL the adapter writes in its own dialect. */
interface Fragment { readonly __frag: unknown }

/** A statement that has not been sent. Await it to run it. Put it inside another sql`...` to splice it, parameters included. */
interface Query<R = Row> extends PromiseLike<Rows<R>> {
  /** The same query with a label, a phase or a row limit. A limit that is not a whole number is SCRIPT_BAD_STATEMENT. */
  opts(options: CallOptions): Query<R>;
  /** Column names and types, from the engine's own parser. Nothing runs. */
  describe(): Promise<Column[]>;
  /** The optimizer's estimate. Nothing runs. */
  explain(): Promise<Estimate>;
}

interface SqlTag {
  /** Every ${value} becomes a bound parameter. An array becomes a parenthesized list; an empty array throws. */
  <R = Row>(strings: TemplateStringsArray, ...values: readonly (Bindable | Fragment | Query<any>)[]): Query<R>;
  /**
   * A name, always quoted, so that a keyword such as user or order stays a name. A plain name is first
   * folded the way the engine folds an unquoted name, so it keeps the meaning it has bare; any other
   * name is quoted exactly as given.
   */
  id(...names: string[]): Fragment;
  /** The engine's row-limit clause, such as LIMIT 5 or FETCH FIRST 5 ROWS ONLY, at the end of a statement. */
  limit(n: number): Fragment;
  /** A date as text: 'YYYY', 'YYYY-MM' or 'YYYY-MM-DD'. Group by it to count per year, month or day on any engine. */
  bucket(unit: "year" | "month" | "day", expr: Fragment | Query<any>): Fragment;
  /**
   * An exact decimal that arrives as a fixed-scale string on every engine.
   * Use when the value is money or any other exact amount, such as sql.decimal(sql`SUM(amount)`, 2): a float would
   * round it, and engines differ in the scale a SUM or AVG returns.
   */
  decimal(expr: Fragment | Query<any>, scale: number): Fragment;
}

interface CatalogSchema { schema: string; default: boolean }
interface CatalogTable { schema: string; name: string; kind: "table" | "view"; rows: number | null }
interface CatalogColumn {
  schema: string; table: string; name: string; position: number;
  type: PortableType; nativeType: string; scale: number | null; nullable: boolean; default: string | null; primaryKey: boolean;
}
interface CatalogKey {
  schema: string; table: string; kind: "primary" | "foreign" | "unique"; name: string | null; columns: string[];
  references: { schema: string; table: string; columns: string[] } | null;
}
/** An accepted field note about a table, or about one of its columns when column is not null. */
interface CatalogNote {
  id: string; schema: string; table: string; column: string | null; text: string; accepted_by: string; accepted_at: string;
}
/**
 * A row of catalog.search: a table, a column or an accepted field note whose text contains the search text. `text`
 * is what matched: the table's name, the column's name or the note's text. `column` is null for a table, and for a
 * note about a whole table.
 */
interface CatalogSearchRow {
  source: string; kind: "table" | "column" | "note"; schema: string; table: string; column: string | null; text: string;
}
/** A row of catalog.profile: what one statement measured about one column of the table. */
interface ProfileRow {
  /** The evidence ref of the column's statement, which notes.propose can name as evidence. */
  ref: string;
  column: string;
  type: PortableType;
  nativeType: string;
  /** The table's rows. Null when the column's statement failed. */
  rows: number | null;
  /** The share of rows whose value is NULL, from 0 to 1. Null when the table has no rows. */
  nullShare: number | null;
  /** The distinct non-null values. Null for a column whose values the engine cannot compare, such as json or a large object. */
  distinct: number | null;
  /** The smallest and largest values, for a column of numbers, dates, timestamps or character strings that is not restricted; otherwise null. */
  min: unknown;
  max: unknown;
  /** The five most common values, NULL included, with their counts, most common first. Empty for a restricted column and a column whose values are not compared. */
  top: { value: unknown; count: number }[];
  /** True for a restricted column, which gets only its rows, its nulls and its distinct count. */
  restricted: boolean;
  /** The error code of the column's statement when it failed on the database; the other columns are still measured. */
  error: string | null;
}
/** The same row shape on every engine. Each call is a statement in the evidence. */
interface Catalog {
  /** The schemas the reading identity can see; `default` marks the one an unqualified name resolves in. */
  schemas(): Query<CatalogSchema>;
  /** The tables and views of a schema (the default schema when left out), with the optimizer's row estimate. */
  tables(schema?: string): Query<CatalogTable>;
  /** The columns of a table, named "table" or "schema.table", with their types, nullability and primary key. */
  columns(table: string): Query<CatalogColumn>;
  /** The primary, foreign and unique keys of a table; a foreign key names the columns it references. */
  keys(table: string): Query<CatalogKey>;
  /**
   * The accepted field notes about a table and its columns, the table's own first. A note that is proposed,
   * rejected or stale is never returned, and a table the catalog does not know has none.
   */
  notes(table: string): Query<CatalogNote>;
  /**
   * Table names, column names and accepted field notes that contain `text`, compared without regard to case, on every
   * source of the run, whichever source's catalog is asked. It looks at the tables of each source's default schema.
   * At most 50 rows, tables first, then columns, then notes; `truncated` is set when there were more. It sends no
   * statement of its own, and its rows count against the rows budget. Blank text is refused with BAD_ARGS.
   */
  search(text: string): Query<CatalogSearchRow>;
  /**
   * `SELECT *` from the table, n rows (10 when n is left out, at most 100), sent as a sql call with its own evidence
   * entry, so the guard, the budgets and restricted columns apply to it. The table is named as catalog.columns takes
   * it; a table the catalog does not know is refused with BAD_ARGS.
   */
  sample<R = Row>(table: string, n?: number): Query<R>;
  /**
   * One row per column of the table, each measured by one statement that the runtime builds: its rows, its share of
   * nulls, its distinct values, its smallest and largest values and its five most common values. Every statement is
   * an evidence entry and every row it returns counts against the rows budget. A restricted column gets only its
   * counts. The profile is kept for the rest of the run, so asking again sends nothing.
   */
  profile(table: string): Query<ProfileRow>;
}

/** What a script passes to notes.propose. */
interface NoteProposal {
  /** The table the note is about, named as catalog.columns takes it. */
  table: string;
  /** The column, when the note is about one column of the table. */
  column?: string;
  /** What the note says, in plain words for the next agent, in at most 2000 characters. */
  text: string;
  /**
   * Refs of this run's evidence entries on the same source whose results support the note, such as ["q2", "q3"].
   * Each call must have returned its result before the proposal: a call that failed, or that the script has not
   * awaited, supports nothing.
   */
  evidence: string[];
}
/**
 * The field notes of a source, the agent's working memory. Changes are written when the run returns, in any mode, as
 * accepted by "auto:<run id>" unless nf.yaml sets notes.accept: manual. A run never changes a person's note.
 */
interface Notes {
  /**
   * Write a note, or confirm one that says the same. BAD_ARGS for a ref not of this run, of another source, failed
   * or unfinished, for an unknown table or column, and for an empty text or one over 2000 characters.
   */
  propose(note: NoteProposal): Promise<{ id: string }>;
  /** Rewrite a note that a run found wrong, keeping its id. REFUSED for a person's note. */
  update(id: string, note: { text: string; evidence: string[] }): Promise<{ id: string }>;
  /** Delete a note that no longer holds. REFUSED for a person's note. */
  delete(id: string): Promise<{ id: string }>;
}

/** What a database says about itself, as data. */
interface DialectCard {
  engine: string;
  version: string;
  /** 1 Query, 2 Check, 3 Change. */
  level: 1 | 2 | 3;
  parameters: { style: "question" | "numbered" };
  identifiers: { quote: string; unquotedFold: "lower" | "upper" | "none" };
  limit: "limit" | "fetch-first" | "top";
  catalog: string;
  features: {
    describe: boolean; describeExpressionTypes: boolean; exactDecimal: boolean; rowEstimate: boolean;
    returning: boolean; readOnly: "connection" | "transaction" | "identity"; concurrentStatements: boolean;
  };
  notes: string[];
}

/** One configured source of the run, as source(name) and sources give it. */
interface Source {
  /** The source's name in nf.yaml. */
  readonly name: string;
  /** What the source's database says about itself: engine, version, conformance level, dialect and features. */
  readonly card: DialectCard;
  /** The sql tag of this source: its statements run here, with the same checks, budgets and evidence. */
  readonly sql: SqlTag;
  /** The catalog of this source. */
  readonly catalog: Catalog;
  /** The field notes of this source. A note's evidence must be calls on this source. */
  readonly notes: Notes;
}

/** A write that ran in a transaction and was rolled back. */
interface Change {
  /** The token that a person approves, with --approve, so that a later run in apply mode may commit the change. */
  token: string;
  source: string;
  verb: "INSERT" | "UPDATE" | "DELETE";
  table: string;
  statement: string;
  params: unknown[];
  /** Rows the statement touched. */
  affected: number;
  /** A few rows as they are, and as the statement would leave them. */
  sample: { before: Row[]; after: Row[] };
  /** True when this run was started with approval of the token. */
  approved: boolean;
}
interface Applied { token: string; affected: number; committed: true }

/** A table that local.table filled. The rows stay in the workspace; only this description reaches the script. */
interface LoadedTable {
  table: string;
  rows: number;
  /**
   * The table's columns. A decimal with a scale is DECIMAL(38, scale), an integer BIGINT, a date DATE, a timestamp
   * TIMESTAMP, and every other column VARCHAR, which the script casts in SQL when it needs another type.
   */
  columns: Column[];
  /** The load's evidence entry, of kind "load", which names the table and the ref of the call whose rows filled it. */
  ref: string;
}

/**
 * The run's workspace: an in-memory SQL engine (DuckDB) of the run's own. It opens on the first `local` call and is
 * gone when the run ends. It reads nothing outside itself: no files, no URLs, no extensions.
 */
interface Workspace {
  /**
   * The same tag, fragments, budgets and evidence as any source's. It is read-only in every mode: only a single
   * SELECT runs. Make a derived table with local.table(name, local.sql`...`).
   */
  readonly sql: SqlTag;
  /**
   * Fill a new table. With a query that has not been awaited, the query runs on its own source and its rows go
   * straight to the workspace, never into the script; the load has no row limit but the rows budget left, and
   * stops with the budget error rather than load a cut result. With rows the script holds, those rows are
   * loaded; rows that are, unchanged, the result of a call that was cut at its limit are refused. Every loaded
   * row counts against the rows budget.
   * The name is letters, digits and _, and a name the workspace already has is refused.
   */
  table(name: string, from: Query<any> | readonly object[]): Promise<LoadedTable>;
}

/** One limit of the run: statements sent, or rows read. */
interface Meter {
  /** The limit in effect: the configured one, lowered by meta.budget or --budget. */
  readonly total: number;
  /** How much of it the run has used so far. */
  spent(): number;
  /** How much is left. A call that would need more than this ends the run with BUDGET_EXCEEDED. */
  remaining(): number;
}
/**
 * The time budget. A script has no clock, so it can read the total only: spent() and remaining() throw,
 * as Date.now() does. The envelope still reports the seconds the run spent.
 */
interface SecondsMeter {
  /** The seconds the run may take. When they are spent, the run ends with TIME_EXCEEDED. */
  readonly total: number;
  /** Throws, because a script has no clock. */
  spent(): never;
  /** Throws, because a script has no clock. */
  remaining(): never;
}
interface Artifact { artifact: string; path: string; rows: number; columns: string[] }
type Stage<Prev, Item, Out> = (prev: Prev, item: Item, index: number) => PromiseLike<Out> | Out;

// The default source
/**
 * The sql tag of the run's default source: write a statement as sql`SELECT ...`, and await it to run it. Every
 * ${value} is a bound parameter. A sql call only reads; a change goes through propose().
 * Throws: an awaited call that fails on the database ends the run with UNKNOWN_COLUMN, UNKNOWN_TABLE, SYNTAX, TYPE,
 * TIMEOUT or OTHER, unless it runs inside parallel or pipeline, where it becomes null. READ_ONLY (a write),
 * RESTRICTED, BUDGET_EXCEEDED, ESTIMATE_EXCEEDED and TIME_EXCEEDED end the run wherever the call is.
 * SCRIPT_BAD_STATEMENT for a bad option, and SCRIPT_UNKNOWN_COLUMN for reading a column the rows do not have.
 * @example
 * const rows = await sql`
 *   SELECT ${sql.decimal(sql`SUM(l.amount)`, 2)} AS revenue
 *   FROM order_lines l JOIN orders o ON o.id = l.order_id
 *   WHERE o.order_date >= ${"2025-01-01"} AND o.order_date < ${"2026-01-01"}`;
 */
declare const sql: SqlTag;
/**
 * The catalog of the run's default source: its schemas, tables, columns, keys and accepted field notes, and search,
 * sample and profile to find and look at tables. Each call is an evidence entry.
 * Throws: BAD_ARGS for blank search text, or for a table the catalog does not know in sample or profile;
 * BUDGET_EXCEEDED when its rows pass the rows budget.
 * @example
 * const hits = await catalog.search("order");
 * const sample = await catalog.sample("order_lines", 3);
 * const profile = await catalog.profile("order_lines");
 */
declare const catalog: Catalog;
/**
 * The field notes of the run's default source: guidance to check, never the answer. Fix or delete a note at once
 * when a run contradicts it.
 * Throws: BAD_ARGS for a bad argument; REFUSED for a person's note or no notes folder.
 * @example
 * const text = `orders.status holds ${status.distinct} values: ${values}.`;
 * // Accepted by auto:<run id>, unless nf.yaml sets notes.accept: manual.
 * const { id } = await notes.propose({ table: "orders", column: "status", text, evidence: [status.ref] });
 */
declare const notes: Notes;
// Other sources
/**
 * A configured source by its name in nf.yaml, with its own sql tag, catalog and notes. A script that reads more than
 * one source sets meta.sources to "many".
 * Throws: SCRIPT_ERROR for a name the run does not configure; the error lists the configured sources.
 * @example
 * const archive = source("archive");
 * const span = await archive.sql`SELECT MIN(order_date) AS first_day, MAX(order_date) AS last_day FROM orders`;
 */
declare function source(name: string): Source;
/**
 * Every source of the run, the default first.
 * @example
 * for (const s of sources) {
 *   const tables = await s.catalog.tables();
 */
declare const sources: readonly Source[];
// The workspace, where rows from several sources are joined without entering the script
/**
 * The run's workspace, an in-memory SQL engine. local.table loads rows from a query on any source, or rows the script
 * holds, and local.sql queries the loaded tables with one SELECT.
 * Use when rows from several sources must be joined, or when a result is larger than a call's row limit and the
 * script should not hold it: a load is not cut at a limit, and its rows never enter the script. Every loaded row
 * still counts against the rows budget.
 * Throws: READ_ONLY for a local.sql statement that is not a single SELECT; REFUSED for propose() on local; BAD_ARGS
 * for a bad table name or bad rows; BUDGET_EXCEEDED when a load passes the rows budget.
 * @example
 * await local.table("orders_by_name", sql`SELECT o.id, c.name FROM orders o JOIN customers c ON c.id = o.customer_id`);
 * const top = await local.sql`
 *   SELECT name, COUNT(*) AS orders FROM orders_by_name
 *   GROUP BY name ORDER BY COUNT(*) DESC, name ${local.sql.limit(3)}`;
 */
declare const local: Workspace;
// Writes: a change is proposed (run, reported, rolled back) and committed only in a run that holds its approved token
/**
 * One INSERT, UPDATE or DELETE that starts with its verb, with no RETURNING clause: the runtime adds
 * RETURNING <table>.* itself, naming the table by its alias when the statement gives it one, so that the
 * change reports only the target table's rows, even for an UPDATE ... FROM or a DELETE ... USING. One
 * trailing semicolon is allowed; anything after it is refused. The token of an UPDATE or DELETE is bound
 * to its rows, so it stops matching once they change.
 * In propose mode the statement runs in a transaction that is rolled back, and the change reports its count, a
 * sample of rows before and after, and a token. A person approves the token; never run apply mode yourself.
 * Throws: REFUSED in observe mode, on a source with no writer, on local, for more than one statement, or for a
 * RETURNING clause; and the database's own code when the statement fails.
 * @example
 * const change = await propose(sql`
 *   UPDATE orders SET status = 'shipped'
 *   WHERE customer_id = ${args.customer} AND status = 'open' AND order_date < ${"2025-01-01"}`);
 */
declare function propose(statement: Query<any>): Promise<Change>;
/**
 * Commit a proposed change in a run that holds its approved token. An approval applies a change once per
 * run: a second apply() of the same change is refused, even while the first is still running or after it failed.
 * Throws: REFUSED outside apply mode; APPROVAL_REQUIRED when the run does not hold the change's approved token;
 * CHANGE_DRIFTED when the rows changed since the token was made.
 * @example
 * if (!change.approved) return { token: change.token, affected: change.affected, sample: change.sample.after };
 * const done = await apply(change);
 */
declare function apply(change: Change): Promise<Applied>;
// Control flow. Inside parallel and pipeline, a call that fails on the database becomes null.
// A refusal, a spent budget and a bug in the script still end the run.
/**
 * Run independent calls at once and wait for all of them. Each item is a function that makes its call, and each
 * result is the call's rows, or null when the call failed on the database; its error is in the evidence.
 * Use when the calls do not depend on each other. Use pipeline when each item needs several steps that depend on the
 * step before.
 * Throws: the codes that end a run wherever the call is (READ_ONLY, RESTRICTED, REFUSED and the budget codes), and
 * any error of the script's own.
 * @example
 * const [schemas, tables] = await parallel([() => catalog.schemas(), () => catalog.tables()]);
 * if (!schemas || !tables) throw new Error("a catalog call failed");
 */
declare function parallel<T extends readonly (() => unknown)[] | []>(
  thunks: T,
): Promise<{ -readonly [K in keyof T]: T[K] extends () => infer R ? Awaited<R> | null : never }>;
/**
 * Send each item through up to three stages, each stage getting the previous stage's result and the item. Items run
 * at once, and an item moves to its next stage as soon as its current stage is done. An item whose call failed on the
 * database gives null and goes no further.
 * Use when each item needs dependent steps, such as finding a customer and then that customer's orders. Use parallel
 * for a fixed set of independent calls.
 * Throws: as parallel does.
 * @example
 * // Each region goes through both stages as soon as its first stage is done; a failed call becomes null.
 * return await pipeline(regions, topCustomer, topProduct);
 */
declare function pipeline<I, A>(items: readonly I[], s1: Stage<I, I, A>): Promise<(A | null)[]>;
declare function pipeline<I, A, B>(items: readonly I[], s1: Stage<I, I, A>, s2: Stage<A, I, B>): Promise<(B | null)[]>;
declare function pipeline<I, A, B, C>(items: readonly I[], s1: Stage<I, I, A>, s2: Stage<A, I, B>, s3: Stage<B, I, C>): Promise<(C | null)[]>;
/**
 * Start a phase: the calls that follow carry its title in the evidence and in progress, until the next phase.
 * Name the phases of meta.phases.
 * @example
 * phase("Regions");
 * const regions = await sql`SELECT id, name FROM regions ORDER BY id`;
 */
declare function phase(title: string): void;
/**
 * Write a line to the progress a person sees on stderr. It does not reach the envelope.
 * @example
 * const { region, month: worstMonth } = worst as { region: string; month: string };
 * log(`highest return share: ${region} in ${worstMonth}`);
 */
declare function log(message: string): void;
// Limits and outputs
/**
 * The run's limits and what is left of them: statements sent, rows read, and the seconds the run may take. A script
 * that does a known amount of work in steps can stop cleanly before a limit ends the run.
 * Throws: SCRIPT_ERROR for budget.seconds.spent() and budget.seconds.remaining(), because a script has no clock.
 * @example
 * if (budget.statements.remaining() === 0) {
 *   log(`stopping after ${months.length} months: the statement budget is spent`);
 *   break;
 * }
 */
declare const budget: {
  /** Statements sent to sources and the workspace. */
  readonly statements: Meter;
  /** Rows read by calls and loaded into the workspace. */
  readonly rows: Meter;
  /** The seconds the run may take; only the total can be read. */
  readonly seconds: SecondsMeter;
};
// Named tools, from the MCP Toolbox files of nf.yaml or --tools-file
/** A tool call that has not been sent. Await it to run it. */
interface ToolCall<R = Row> extends PromiseLike<Rows<R>> {
  /** The same tool call with a label, a phase or a row limit. */
  opts(options: CallOptions): ToolCall<R>;
}
/**
 * The named tools of the run, by the names their Toolbox file gives them: tools.my_tool({ ... }), or
 * tools["my-tool"]({ ... }) for a name with a hyphen. A tool takes its parameters as one object and returns rows
 * like a sql call. A parameter that the run's identity fills cannot be passed. Reading a tool the run does not
 * offer throws, and the error lists the tools it does.
 * Throws: SCRIPT_ERROR for a tool the run does not offer; BAD_ARGS for a missing or wrong parameter, before anything
 * is sent; AUTH_REQUIRED for a tool that needs a token the run does not hold; and the codes of a sql call.
 * @example
 * // A name with a hyphen needs brackets: tools["revenue-by-region"].
 * const rows = await tools["revenue-by-region"]({ region: "Central", year: 2025 });
 */
declare const tools: { readonly [name: string]: (args?: Record<string, Bindable | readonly boolean[]>) => ToolCall };
/**
 * Write rows to a file in the run folder in place of returning them. A plain file name only. A refused
 * save (a bad name, a run with no journal, the artifact budget spent) ends the run, even when caught.
 * Use when the answer is larger than the result budget (resultBytes, 1,000,000 bytes by default): return where the
 * file is and how many rows it holds, and keep the answer itself small.
 * Throws: BAD_ARTIFACT_NAME for a name that is not letters, digits, _ and -; REFUSED in a run with no journal;
 * BUDGET_EXCEEDED when the artifact budget is spent.
 * @example
 * // The rows are far larger than the result budget of 10,000 bytes, so they go to a file.
 * const file = await save("central-2025-lines", lines);
 * return { file: file.path, rows: file.rows, columns: file.columns };
 */
declare function save(name: string, rows: readonly object[]): Promise<Artifact>;
// Arguments
/**
 * The run's arguments, after they were checked against meta.args and, for a saved script, against its @param lines.
 * The default function receives the same value. A saved script reads its values here.
 * @example
 * // The global args holds the checked arguments, as the default function's parameter does.
 * const { table, column } = args as { table: string; column: string };
 */
declare const args: { readonly [name: string]: any };
