// adapter.d.ts: what one database implements so that a Normal Form script can run on it.
//
// The runtime (sandbox, bridge, guard, budgets, evidence, journal, propose and apply) is shared by
// every engine. Everything in this file is per engine. An adapter is mostly a mapping from a driver
// that already exists: prepare and describe, a row limit, the metadata calls, SQLSTATE, cancel.
//
// Contract version 1.1. An adapter names the version it implements in its card's `contract`. The
// runtime refuses an adapter whose major version it does not support, and accepts any minor version
// of a major it supports, because a minor version only adds optional members. Version 1.1 added
// Column.origin, features.columnOrigin, identifiers.maxBytes and the card's `exposing` lists, which restricted
// columns need.
//
// Engine-specific calls live under the engine's namespace, such as "ibmi/visualExplain". An adapter
// lists the ones it offers in `card.extensions` and implements them in `extensions`. They are always
// optional: the runtime and the portable script API never require one.

/** The portable types a value has when it crosses from an adapter to the runtime. */
export type PortableType = "integer" | "decimal" | "float" | "text" | "boolean" | "date" | "timestamp" | "json" | "bytes" | "unknown";

/**
 * The wire value of each portable type. An adapter converts to exactly this:
 *   integer   -> number when |v| <= 2^53 - 1, else a decimal string
 *   decimal   -> string with the column's scale ("10.10"), never a float
 *   float     -> number, except NaN, Infinity and -Infinity, which JSON cannot hold: the strings "NaN", "Infinity", "-Infinity"
 *   text -> string;  boolean -> true | false
 *   date      -> "YYYY-MM-DD";  timestamp -> ISO 8601 string. A value the engine cannot write that way (such as
 *                PostgreSQL's infinity or a BC date) arrives as the engine's own text, and the dialect card's notes say so.
 *   json      -> the parsed value;  bytes -> base64 string;  NULL -> null
 *   an array  -> a JSON array (nested for more dimensions) of its elements' wire values; the column's type is "unknown"
 */
export interface Column {
  name: string;
  type: PortableType;
  /** The engine's own type name, or null when the engine gives none. */
  nativeType: string | null;
  /** Digits after the point, for decimals with a declared scale. */
  scale?: number;
  /** True when the engine gave no type and the adapter read it off the first value. */
  inferred?: boolean;
  /**
   * Contract 1.1. The table column this result column is a plain reference to, as the catalog stores its
   * names, when the engine reports one (PostgreSQL's row description does). Absent for an expression, a
   * whole row, a column of a view and anything else that is not a stored column of a table. An adapter
   * whose card states features.columnOrigin fills it on the columns that execute() returns.
   */
  origin?: { schema: string; table: string; column: string };
}

/** A dialect card: what an agent and the runtime need to know about an engine, as data. */
export interface DialectCard {
  /** The version of this adapter contract the adapter implements, "MAJOR.MINOR", such as "1.1". */
  contract: string;
  engine: string;
  version: string;
  /**
   * The conformance level the adapter reaches with this configuration.
   * 1 Query: execute with parameters, a row limit, a deadline, the common errors, the catalog.
   * 2 Check: also describe, explain, read-only enforced by the engine, cancel.
   * 3 Change: also the transaction path, so propose and apply work.
   */
  level: 1 | 2 | 3;
  parameters: { style: "question" | "numbered" };
  identifiers: {
    quote: '"' | "`" | "[";
    unquotedFold: "lower" | "upper" | "none";
    /**
     * Contract 1.1. The most bytes an identifier keeps, when the engine silently cuts a longer one to that many
     * bytes of UTF-8 at a character boundary, as PostgreSQL cuts each name to max_identifier_length (63). The
     * runtime cuts the names in a statement the same way before it compares them with restricted tables and
     * views. Absent when the engine keeps or refuses a longer name.
     */
    maxBytes?: number;
  };
  limit: "limit" | "fetch-first" | "top";
  /** Where the engine keeps its own catalog. */
  catalog: string;
  features: {
    /** Column names and types of a statement without running it. */
    describe: boolean;
    /** False: an expression column has no type until a row is read. */
    describeExpressionTypes: boolean;
    /** False: DECIMAL is stored as a float. */
    exactDecimal: boolean;
    /** explain() returns a number of rows. */
    rowEstimate: boolean;
    /** INSERT, UPDATE and DELETE ... RETURNING. */
    returning: boolean;
    /** What refuses a write on the read path, besides the identity. */
    readOnly: "connection" | "transaction" | "identity";
    /** False: the engine runs one statement at a time per session. */
    concurrentStatements: boolean;
    /**
     * Contract 1.1. True: execute() fills Column.origin whenever the engine reports one. A source with
     * restricted columns needs it, and the runtime refuses to connect such a source without it.
     */
    columnOrigin?: boolean;
  };
  /**
   * What the bridge refuses in `observe` mode, before a statement reaches the adapter: the engine's defaults.
   * An engine whose read-only transaction already undoes and refuses these can leave a list empty. A host
   * may add a source's own block list, written as these lists are, which it checks in every mode.
   */
  guard: {
    /**
     * Routines with an effect outside the statement, such as reaching another server, signalling
     * another session or writing a file. Lower case; a name may be schema-qualified ("pg_catalog.pg_sleep")
     * and then matches only that qualified call, while an unqualified name matches the call with or
     * without a schema. The bridge refuses a statement that calls one, outside string literals,
     * quoted identifiers and comments.
     */
    sideEffectRoutines: string[];
    /**
     * Statements that change a session setting that outlives the statement, given as their leading
     * keywords in upper case ("SET", "SET SESSION AUTHORIZATION"). The bridge refuses a statement that
     * begins with one, after leading comments and white space.
     */
    sessionStatements: string[];
  };
  /**
   * Contract 1.1. What else makes a statement exposed on a source with restricted columns, besides naming a
   * table that holds one or any view. Checked in every mode, with the names matched as in guard.sideEffectRoutines.
   */
  exposing?: {
    /** Routines that run SQL text, read a table named in a string, or read a whole row as one value. Lower case. */
    routines: string[];
    /** Relations of the engine's own catalog that show stored values, such as statistics views. Lower case. */
    relations: string[];
    /**
     * Statements that run SQL their own text does not show, such as EXECUTE of a prepared statement or a block
     * of procedural code, given as leading keywords in upper case as guard.sessionStatements are.
     */
    statements: string[];
  };
  /** The engine-specific calls this adapter offers, each named "<engine>/<call>". */
  extensions?: string[];
  /** Free text for the agent: the traps of this dialect, a few lines. */
  notes: string[];
}

/** Who the adapter signed on as, and what that identity may do. Recorded in every envelope. */
export interface Identity {
  user: string;
  /** False when the identity holds a privilege that bypasses the engine's read-only mode. */
  safe: boolean;
  /** True when the identity holds a write privilege on some table. The read path is then guarded by the session alone. */
  canWrite: boolean;
  /** Why the identity is not safe, when it is not. */
  reasons: string[];
}

export interface ExecuteResult {
  rows: Record<string, unknown>[];
  columns: Column[];
  /** True when the statement had more than maxRows rows. Only maxRows are returned. */
  truncated: boolean;
  /** Rows an INSERT, UPDATE or DELETE touched, when the engine reports it. */
  affectedRows?: number;
}

/**
 * The six codes of the design, plus three: DENIED (the identity lacks a privilege, which is the floor of
 * read-only), TIMEOUT (the statement ran past its deadline and was cancelled) and SIGN_ON_FAILED (the
 * writer identity could not sign on; the writer signs on only when transaction() first needs it).
 */
export type ErrorCode = "UNKNOWN_COLUMN" | "UNKNOWN_TABLE" | "SYNTAX" | "READ_ONLY" | "DENIED" | "TYPE" | "TIMEOUT" | "SIGN_ON_FAILED" | "OTHER";

/** Every error an adapter throws has this shape. `code` is the same on every engine. */
export interface AdapterError {
  code: ErrorCode;
  sqlstate?: string;
  /** The engine's own message. */
  message: string;
  /**
   * 1-based position in the statement, counted in Unicode code points, when the engine gives one. An
   * adapter converts whatever unit its engine reports (bytes, UTF-16 units) to code points.
   */
  position?: number;
  /** The real column or table names, from the engine or from the catalog. */
  candidates?: string[];
}

/** The same rows on every engine. */
export interface CatalogSchema { schema: string; default: boolean }
export interface CatalogTable { schema: string; name: string; kind: "table" | "view"; rows: number | null }
/** Every row has every key, so that a script reading one gets a value: scale is null when the column has none. */
export interface CatalogColumn {
  schema: string; table: string; name: string; position: number;
  type: PortableType; nativeType: string; scale: number | null; nullable: boolean; default: string | null; primaryKey: boolean;
}
export interface CatalogKey {
  schema: string; table: string; kind: "primary" | "foreign" | "unique"; name: string | null; columns: string[];
  references: { schema: string; table: string; columns: string[] } | null;
}

export interface Transaction {
  execute(text: string, params: unknown[]): Promise<ExecuteResult>;
}

export interface ExecuteOptions {
  /** Fetch at most maxRows + 1 rows, so that a cut-off result is known. */
  maxRows: number;
  /** The statement must finish within this many milliseconds; the adapter cancels it otherwise. */
  timeoutMs: number;
  /** The evidence ref the runtime gives this call, such as "q3". `cancel(callId)` stops this statement only. */
  callId?: string;
}

export interface Adapter {
  /** The source name the script uses. */
  readonly name: string;
  readonly card: DialectCard;
  readonly identity: Identity;
  /** The user the write path signs on as, present when a writer is configured. It has not signed on until transaction() runs. */
  readonly writerUser?: string;
  /** Per-engine SQL for the portable fragments that are not plain text substitution. `expr` appears once. */
  readonly fragments: {
    /** -> text 'YYYY', 'YYYY-MM' or 'YYYY-MM-DD'. */
    bucket(unit: "year" | "month" | "day", expr: string): string;
    /** -> a value that arrives as a fixed-scale string. */
    decimal(expr: string, scale: number): string;
  };
  /** Prepare only. Nothing runs. Throws an AdapterError for a statement the engine does not accept. */
  describe(text: string): Promise<Column[]>;
  /** Run on the read path. The engine itself refuses a write. One statement only. */
  execute(text: string, params: unknown[], options: ExecuteOptions): Promise<ExecuteResult>;
  /** The optimizer's estimate, without running. A number the engine does not give is null. */
  explain(text: string, params: unknown[]): Promise<{ estimatedRows: number | null; plan: string }>;
  catalog: {
    schemas(): Promise<CatalogSchema[]>;
    tables(schema?: string): Promise<CatalogTable[]>;
    columns(table: string): Promise<CatalogColumn[]>;
    keys(table: string): Promise<CatalogKey[]>;
  };
  /**
   * The write path, on a separate identity that may write. Commits only when `commit` is true and
   * `fn` resolves; otherwise rolls back. Absent when the source has no writer (level 2). A writer that
   * cannot sign on fails here with SIGN_ON_FAILED, not when the adapter connects.
   */
  transaction?<T>(fn: (tx: Transaction) => Promise<T>, options: { commit: boolean; timeoutMs: number }): Promise<T>;
  /**
   * With a call id, stop the statement running for that call and nothing else; an id that is not
   * running is ignored. With no argument, stop every statement this adapter has in flight.
   */
  cancel(callId?: string): Promise<void>;
  /** The calls named in `card.extensions`, keyed by the same names. */
  extensions?: Record<string, (...args: unknown[]) => Promise<unknown>>;
  close(): Promise<void>;
}
