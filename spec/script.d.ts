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

interface ScriptMeta {
  /** kebab-case */
  name: string;
  description: string;
  whenToUse?: string;
  phases?: readonly { title: string; detail?: string }[];
  /** A JSON Schema the run's args are checked against before the script starts. */
  args?: JsonSchema;
  /** A JSON Schema the return value is checked against. */
  returns?: JsonSchema;
  /** "many" lets the run configure several sources. Default "one". */
  sources?: "one" | "many";
  /** Lowers the run's limits. It can never raise them. */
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
  readonly columns: readonly Column[];
  /** True when the statement had more rows than the call's limit. */
  readonly truncated: boolean;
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
  /** The engine's row-limit clause. */
  limit(n: number): Fragment;
  /** A date as text: 'YYYY', 'YYYY-MM' or 'YYYY-MM-DD'. */
  bucket(unit: "year" | "month" | "day", expr: Fragment | Query<any>): Fragment;
  /** An exact decimal that arrives as a fixed-scale string on every engine. */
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
  schemas(): Query<CatalogSchema>;
  tables(schema?: string): Query<CatalogTable>;
  columns(table: string): Query<CatalogColumn>;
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
 * The field notes of a source. A proposed note is written to the notes folder beside nf.yaml when the run
 * returns, with status proposed, and later runs see it through catalog.notes only after a person accepts it.
 */
interface Notes {
  /**
   * Propose a note. Every mode allows it, because a note changes nothing until a person accepts it. The run ends
   * with BAD_ARGS when a ref is not an evidence entry of this run, ran on another source, failed or has not
   * finished, when the table, the column or the text is missing or unknown, or when the text is longer than 2000
   * characters. Returns the note's id, which the envelope's notes also list.
   */
  propose(note: NoteProposal): Promise<{ id: string }>;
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

interface Source {
  readonly name: string;
  readonly card: DialectCard;
  readonly sql: SqlTag;
  readonly catalog: Catalog;
  readonly notes: Notes;
}

/** A write that ran in a transaction and was rolled back. */
interface Change {
  /** Approve this token to let a later run in apply mode commit the change. */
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

interface Meter { readonly total: number; spent(): number; remaining(): number }
/**
 * The time budget. A script has no clock, so it can read the total only: spent() and remaining() throw,
 * as Date.now() does. The envelope still reports the seconds the run spent.
 */
interface SecondsMeter { readonly total: number; spent(): never; remaining(): never }
interface Artifact { artifact: string; path: string; rows: number; columns: string[] }
type Stage<Prev, Item, Out> = (prev: Prev, item: Item, index: number) => PromiseLike<Out> | Out;

// The default source
declare const sql: SqlTag;
declare const catalog: Catalog;
declare const notes: Notes;
// Other sources
declare function source(name: string): Source;
declare const sources: readonly Source[];
// The workspace, where rows from several sources are joined without entering the script
declare const local: Workspace;
// Writes: a change is proposed (run, reported, rolled back) and committed only in a run that holds its approved token
/**
 * One INSERT, UPDATE or DELETE that starts with its verb, with no RETURNING clause: the runtime adds
 * RETURNING <table>.* itself, naming the table by its alias when the statement gives it one, so that the
 * change reports only the target table's rows, even for an UPDATE ... FROM or a DELETE ... USING. One
 * trailing semicolon is allowed; anything after it is refused. The token of an UPDATE or DELETE is bound
 * to its rows, so it stops matching once they change.
 */
declare function propose(statement: Query<any>): Promise<Change>;
/**
 * Commit a proposed change in a run that holds its approved token. An approval applies a change once per
 * run: a second apply() of the same change is refused, even while the first is still running or after it failed.
 */
declare function apply(change: Change): Promise<Applied>;
// Control flow. Inside parallel and pipeline, a call that fails on the database becomes null.
// A refusal, a spent budget and a bug in the script still end the run.
declare function parallel<T extends readonly (() => unknown)[] | []>(
  thunks: T,
): Promise<{ -readonly [K in keyof T]: T[K] extends () => infer R ? Awaited<R> | null : never }>;
declare function pipeline<I, A>(items: readonly I[], s1: Stage<I, I, A>): Promise<(A | null)[]>;
declare function pipeline<I, A, B>(items: readonly I[], s1: Stage<I, I, A>, s2: Stage<A, I, B>): Promise<(B | null)[]>;
declare function pipeline<I, A, B, C>(items: readonly I[], s1: Stage<I, I, A>, s2: Stage<A, I, B>, s3: Stage<B, I, C>): Promise<(C | null)[]>;
declare function phase(title: string): void;
declare function log(message: string): void;
// Limits and outputs
declare const budget: { readonly statements: Meter; readonly rows: Meter; readonly seconds: SecondsMeter };
// Named tools, from the MCP Toolbox files of nf.yaml or --tools-file
/** A tool call that has not been sent. Await it to run it. */
interface ToolCall<R = Row> extends PromiseLike<Rows<R>> {
  opts(options: CallOptions): ToolCall<R>;
}
/**
 * The named tools of the run, by the names their Toolbox file gives them: tools.my_tool({ ... }), or
 * tools["my-tool"]({ ... }) for a name with a hyphen. A tool takes its parameters as one object and returns rows
 * like a sql call. A parameter that the run's identity fills cannot be passed. Reading a tool the run does not
 * offer throws, and the error lists the tools it does.
 */
declare const tools: { readonly [name: string]: (args?: Record<string, Bindable | readonly boolean[]>) => ToolCall };
/**
 * Write rows to a file in the run folder in place of returning them. A plain file name only. A refused
 * save (a bad name, a run with no journal, the artifact budget spent) ends the run, even when caught.
 */
declare function save(name: string, rows: readonly object[]): Promise<Artifact>;
// Arguments
/**
 * The run's arguments, after they were checked against meta.args and, for a saved script, against its @param lines.
 * The default function receives the same value. A saved script reads its values here.
 */
declare const args: { readonly [name: string]: any };
