// Connections of the benchmark. Every arm reads through bench_reader, a role that holds SELECT on the
// benchmark's tables, and runOne gives each statement of arms A and B its own read-only transaction. The
// admin connection is used only by fetch.mjs to create the databases and the roles. The passwords are
// fixed development values of the compose container.
import pg from "pg";
import Cursor from "pg-cursor";

export const HOST = process.env.NF_PGHOST ?? "127.0.0.1";
export const PORT = Number(process.env.NF_PGPORT ?? "54329");
export const ADMIN_URL = `postgres://postgres:nf-admin-dev@${HOST}:${PORT}`;
export const READER = { user: "bench_reader", password: process.env.NF_BENCH_READER_PASSWORD ?? "bench-reader-dev" };
/** The databases the datasets load into. Never shop. */
export const DATABASES = { bird: "bird", beaver: "beaver" };

// numeric, int8, date, time and timestamps stay as the server's text, as the nf adapter keeps them, so that
// arms A and B see the same values nf shows and the scorer compares like with like.
const RAW = new Set([1700, 20, 1082, 1083, 1114, 1184, 1266]);
const TYPES = { getTypeParser: (oid, format) => (RAW.has(oid) ? (v) => v : pg.types.getTypeParser(oid, format)) };

/** A pool that signs on as bench_reader, read-only from the first statement, with a statement timeout. */
export function readerPool(database, { timeoutMs = 30_000, max = 4 } = {}) {
  const pool = new pg.Pool({
    host: HOST,
    port: PORT,
    database,
    ...READER,
    max,
    types: TYPES,
    application_name: "nf-bench",
    options: `-c default_transaction_read_only=on -c statement_timeout=${timeoutMs} -c TimeZone=UTC`,
  });
  pool.on("error", () => {});
  return pool;
}

/**
 * Run one statement and return its columns and at most maxRows rows as arrays. pg-cursor uses the extended
 * protocol, which accepts one statement only, so text with two statements fails on the server.
 *
 * The pool's connections are shared by every question and arm, so the statement runs alone in a
 * transaction that is read-only and is always rolled back, and DISCARD ALL then returns the session to the
 * settings it signed on with. A SET in the statement, such as default_transaction_read_only = off or
 * statement_timeout = 0, therefore ends with that statement, and a second statement cannot write. When
 * the cleanup fails, the connection is closed instead of going back to the pool.
 */
export async function runOne(pool, text, maxRows) {
  const client = await pool.connect();
  let clean = false;
  try {
    await client.query("BEGIN READ ONLY");
    try {
      const cursor = client.query(new Cursor(text, [], { rowMode: "array", types: TYPES }));
      const rows = await new Promise((resolve, reject) => cursor.read(maxRows + 1, (e, r) => (e ? reject(e) : resolve(r))));
      const columns = (cursor._result?.fields ?? []).map((f) => f.name);
      await new Promise((resolve) => cursor.close(() => resolve()));
      const truncated = rows.length > maxRows;
      return { columns, rows: truncated ? rows.slice(0, maxRows) : rows, truncated };
    } finally {
      // The statement's own error, not a failed cleanup, is what the caller sees and counts.
      try {
        await client.query("ROLLBACK");
        await client.query("DISCARD ALL");
        clean = true;
      } catch {
        // the connection is dropped below
      }
    }
  } finally {
    client.release(!clean);
  }
}

/**
 * The SQLSTATEs that mean the database refused a statement because the session may only read or the role
 * lacks a privilege. Every arm counts a refusal the same way; a syntax or type error is not a refusal.
 */
export const REFUSED_SQLSTATE = new Set(["25006", "42501"]);
