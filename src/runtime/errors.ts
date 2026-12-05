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
  /** A statement or an action was refused: by the mode of the run, by the engine's read-only mode, or by the identity. */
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
  BUDGET_EXCEEDED: EXIT.budget,
  ESTIMATE_EXCEEDED: EXIT.budget,
  TIME_EXCEEDED: EXIT.budget,
  APPROVAL_REQUIRED: EXIT.approval,
  CHANGE_DRIFTED: EXIT.approval,
  REPLAY_MISS: EXIT.query,
};

/** A refusal or a limit raised by the bridge itself, before or instead of a database call. */
export class StopError extends Error {
  code: string;
  constructor(code: keyof typeof STOP_EXIT, message: string) {
    super(message);
    this.name = "StopError";
    this.code = code;
  }
}

/** Bad script, bad meta, bad arguments, bad configuration. */
export class UsageError extends Error {
  code: string;
  constructor(message: string, code = "USAGE") {
    super(message);
    this.name = "UsageError";
    this.code = code;
  }
}

/** Sign-on failed, or the identity is not one a read path may use. */
export class SignOnError extends Error {
  code: string;
  source: string;
  constructor(source: string, message: string, code = "SIGN_ON_FAILED") {
    super(message);
    this.name = "SignOnError";
    this.code = code;
    this.source = source;
  }
}
