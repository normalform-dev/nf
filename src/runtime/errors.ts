import type { AdapterError, ErrorCode } from "../../spec/adapter.js";

/** The exit codes of a run. The envelope's error code says which case it was. */
export const EXIT = {
  ok: 0,
  /** The script failed: a bug, an unknown column, a CPU or memory limit, a return value that does not match meta.returns. */
  script: 1,
  /** Usage: a bad script, bad meta, bad arguments. */
  usage: 2,
  /** A call failed on the database, outside parallel and pipeline. */
  query: 3,
  /**
   * A statement or an action was refused: by the mode of the run, by the engine's read-only mode, by the identity,
   * or because a statement exposed to a restricted column returns a column that is not a plain table column.
   */
  refused: 4,
  /** Sign-on failed, or the identity may not be used for reading. */
  signOn: 5,
  /** A budget is spent. */
  budget: 6,
  /** An approval is missing, or a proposed change no longer matches. */
  approval: 7,
} as const;
export type Exit = (typeof EXIT)[keyof typeof EXIT];

/** An error from an adapter, in the common shape. */
export class DbError extends Error implements AdapterError {
  code: ErrorCode;
  sqlstate?: string;
  position?: number;
  candidates?: string[];
  constructor(e: AdapterError) {
    super(e.message);
    this.name = "DbError";
    this.code = e.code;
    if (e.sqlstate) this.sqlstate = e.sqlstate;
    if (e.position !== undefined) this.position = e.position;
    if (e.candidates) this.candidates = e.candidates;
  }
}

/**
 * Codes that end the run even inside parallel and pipeline. A failed call is data; these are not:
 * the guard refused something, a budget is spent, or an approval is missing.
 */
export const STOP_EXIT: Record<string, Exit> = {
  REFUSED: EXIT.refused,
  READ_ONLY: EXIT.refused,
  DENIED: EXIT.refused,
  RESTRICTED: EXIT.refused,
  BUDGET_EXCEEDED: EXIT.budget,
  ESTIMATE_EXCEEDED: EXIT.budget,
  TIME_EXCEEDED: EXIT.budget,
  APPROVAL_REQUIRED: EXIT.approval,
  CHANGE_DRIFTED: EXIT.approval,
  REPLAY_MISS: EXIT.query,
  SIGN_ON_FAILED: EXIT.signOn,
  AUTH_REQUIRED: EXIT.signOn,
};

/**
 * Every code an envelope's error can carry, with the exit code of a run that ends with it. The runtime
 * takes the exit from this table, so the table and the behaviour cannot drift apart. A problem found
 * before the script starts is usage (2); the same kind of problem raised while it runs is a script failure (1).
 */
export const CODES = {
  // Codes that end the run even inside parallel and pipeline (STOP_EXIT).
  REFUSED: EXIT.refused,
  READ_ONLY: EXIT.refused,
  DENIED: EXIT.refused,
  RESTRICTED: EXIT.refused,
  BUDGET_EXCEEDED: EXIT.budget,
  ESTIMATE_EXCEEDED: EXIT.budget,
  TIME_EXCEEDED: EXIT.budget,
  APPROVAL_REQUIRED: EXIT.approval,
  CHANGE_DRIFTED: EXIT.approval,
  REPLAY_MISS: EXIT.query,
  SIGN_ON_FAILED: EXIT.signOn,
  // A call that failed on the database and that the script did not handle.
  UNKNOWN_COLUMN: EXIT.query,
  UNKNOWN_TABLE: EXIT.query,
  SYNTAX: EXIT.query,
  TYPE: EXIT.query,
  TIMEOUT: EXIT.query,
  OTHER: EXIT.query,
  // The script failed while it ran.
  SCRIPT_ERROR: EXIT.script,
  SCRIPT_UNKNOWN_COLUMN: EXIT.script,
  SCRIPT_CPU_LIMIT: EXIT.script,
  SCRIPT_MEMORY_LIMIT: EXIT.script,
  SCRIPT_STACK_LIMIT: EXIT.script,
  SCRIPT_BAD_STATEMENT: EXIT.script,
  BAD_ARTIFACT_NAME: EXIT.script,
  RESULT_INVALID: EXIT.script,
  INTERNAL: EXIT.script,
  // Found before the script starts.
  USAGE: EXIT.usage,
  BAD_SCRIPT: EXIT.usage,
  SCRIPT_SYNTAX: EXIT.usage,
  BAD_META: EXIT.usage,
  BAD_ARGS: EXIT.usage,
  BAD_CONFIG: EXIT.usage,
  NO_CONFIG: EXIT.usage,
  NO_SOURCE: EXIT.usage,
  TOO_MANY_SOURCES: EXIT.usage,
  BAD_RUN_ID: EXIT.usage,
  NO_SUCH_RUN: EXIT.usage,
  ADAPTER_CONTRACT: EXIT.usage,
  NOT_SEEDED: EXIT.usage,
  // Sign-on.
  IDENTITY_UNSAFE: EXIT.signOn,
  /** A named tool needs a verified token the run does not have, or a token of the run's identity failed verification. */
  AUTH_REQUIRED: EXIT.signOn,
  IDENTITY_MAY_WRITE: EXIT.signOn,
} as const satisfies Record<string, Exit>;
export type Code = keyof typeof CODES;

/**
 * The codes a database call fails with as data: inside parallel and pipeline such a call returns null, and the run
 * goes on. Every other code raised while the script runs ends the run.
 */
export const DATA_CODES: readonly Code[] = [
  "UNKNOWN_COLUMN",
  "UNKNOWN_TABLE",
  "SYNTAX",
  "TYPE",
  "TIMEOUT",
  "OTHER",
];

/** The codes raised only before the script starts (or, for NOT_SEEDED, before the conformance suite's cases start). */
export const BEFORE_SCRIPT: readonly Code[] = [
  "USAGE",
  "BAD_SCRIPT",
  "SCRIPT_SYNTAX",
  "BAD_META",
  "BAD_CONFIG",
  "NO_CONFIG",
  "NO_SOURCE",
  "TOO_MANY_SOURCES",
  "BAD_RUN_ID",
  "NO_SUCH_RUN",
  "ADAPTER_CONTRACT",
  "NOT_SEEDED",
  "IDENTITY_UNSAFE",
  "IDENTITY_MAY_WRITE",
];

/**
 * Whether an error with this code ends the run when a call inside parallel or pipeline raises it: false for the
 * codes of DATA_CODES, null for a code raised only before the script starts, and true for every other.
 */
export const endsRunOf = (code: string): boolean | null =>
  (DATA_CODES as readonly string[]).includes(code)
    ? false
    : (BEFORE_SCRIPT as readonly string[]).includes(code)
      ? null
      : true;

/** The exit code of a run that ends with this error code. A code outside the table is a fault in nf. */
export const exitOf = (code: string): Exit =>
  (CODES as Record<string, Exit>)[code] ?? EXIT.script;

/** A refusal or a limit raised by the bridge itself, before or instead of a database call. */
export class StopError extends Error {
  code: Code;
  /** What to do next, when this raise site knows better than the code's entry in hints.ts. */
  next?: string;
  constructor(code: Code, message: string, next?: string) {
    super(message);
    this.name = "StopError";
    this.code = code;
    if (next) this.next = next;
  }
}

/**
 * The guard of observe mode refused a statement before it reached the adapter. It is journaled like a
 * database error, so that a replay ends with the same refusal.
 */
export class GuardError extends StopError {
  constructor(message: string) {
    super("READ_ONLY", message);
  }
}

/**
 * A statement exposed to a restricted column returned a column that has no origin in a table, so its rows
 * were not passed on. It is journaled like a guard refusal, so that a replay ends with it too.
 */
export class RestrictedError extends StopError {
  constructor(message: string) {
    super("RESTRICTED", message);
  }
}

/** Bad script, bad meta, bad arguments, bad configuration. */
export class UsageError extends Error {
  code: Code;
  /** What to do next, when this raise site knows better than the code's entry in hints.ts. */
  next?: string;
  constructor(message: string, code: Code = "USAGE", next?: string) {
    super(message);
    this.name = "UsageError";
    this.code = code;
    if (next) this.next = next;
  }
}

/** Sign-on failed, or the identity is not one a read path may use. */
export class SignOnError extends Error {
  code: Code;
  source: string;
  /** What to do next, when this raise site knows better than the code's entry in hints.ts. */
  next?: string;
  constructor(
    source: string,
    message: string,
    code: Code = "SIGN_ON_FAILED",
    next?: string,
  ) {
    super(message);
    this.name = "SignOnError";
    this.code = code;
    this.source = source;
    if (next) this.next = next;
  }
}

/**
 * The text of an error for a message, never empty. Node raises an AggregateError with an empty message when every
 * address of a host name refuses, as localhost's ::1 and 127.0.0.1 do when nothing listens, so its errors' messages
 * are joined, such as "connect ECONNREFUSED ::1:5432, connect ECONNREFUSED 127.0.0.1:5432". A message still empty
 * falls back to the error's code, then its name.
 */
export function reasonOf(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  if (e.message) return e.message;
  if (e instanceof AggregateError && e.errors.length) {
    const parts = e.errors.map(reasonOf).filter(Boolean);
    if (parts.length) return [...new Set(parts)].join(", ");
  }
  const code = (e as { code?: unknown }).code;
  return typeof code === "string" && code ? code : e.name;
}
