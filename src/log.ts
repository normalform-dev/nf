// The query log: one line per statement that `nf sql` or the client runs, appended to .nf/<source>/log.ndjson.
// It is the raw evidence the source model is derived from, so it records what was asked and how it went, and
// never a row value or a parameter value. Writing it costs no database round trip, and a failure to write it is
// ignored, so the log can never break or slow a query.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { ensureDir, type Source } from "./config.js";
import { type Connection, DbError, type Result } from "./drivers.js";

export interface LogRecord {
  /** ISO time the statement started. */
  t: string;
  sql: string;
  ok: boolean;
  sqlstate?: string;
  error?: string;
  columns: string[];
  rows: number;
  ms: number;
}

export const logPath = (src: Source) => join(src.dir, "log.ndjson");

export function logRecord(
  sql: string,
  started: Date,
  ms: number,
  outcome: { columns: string[]; rows: number } | unknown,
): LogRecord {
  const base = { t: started.toISOString(), sql, ms: Math.round(ms) };
  if (outcome instanceof Error) {
    const db = outcome instanceof DbError;
    const state = db ? outcome.sqlstate : undefined;
    // A data error can quote a value, such as invalid input syntax for type integer: "x". Class 42 errors
    // (syntax, names, types) quote only the statement, so only their messages are kept.
    const keep = !db || state?.startsWith("42");
    return {
      ...base,
      ok: false,
      ...(state ? { sqlstate: state } : {}),
      ...(keep ? { error: outcome.message } : {}),
      columns: [],
      rows: 0,
    };
  }
  const { columns, rows } = outcome as { columns: string[]; rows: number };
  return { ...base, ok: true, columns, rows };
}

/** Append one record. One appendFileSync call writes the whole line, so calls run in parallel do not interleave. */
export function appendLog(src: Source, rec: LogRecord): void {
  try {
    const path = logPath(src);
    ensureDir(src.dir);
    appendFileSync(path, `${JSON.stringify(rec)}\n`);
  } catch {
    // The log is evidence for the model, never a reason for a query to fail.
  }
}

/**
 * Run one statement on an open connection and log it once its rows are read, or when it fails. Both `nf sql` and
 * the client call this, so both write the same records. The model source is not logged.
 */
export async function loggedQuery(
  conn: Connection,
  src: Source,
  sql: string,
  params: unknown[],
): Promise<Result> {
  const started = new Date();
  const t0 = performance.now();
  const log = (outcome: unknown) => {
    if (src.driver !== "model")
      appendLog(src, logRecord(sql, started, performance.now() - t0, outcome));
  };
  let res: Result;
  try {
    res = await conn.query(sql, params);
  } catch (e) {
    log(e);
    throw e;
  }
  const inner = res.batches;
  return {
    ...res,
    batches: (async function* () {
      let rows = 0;
      let failed: unknown;
      try {
        for await (const batch of inner) {
          rows += batch.length;
          yield batch;
        }
      } catch (e) {
        failed = e;
        throw e;
      } finally {
        log(failed ?? { columns: res.columns, rows });
      }
    })(),
  };
}
