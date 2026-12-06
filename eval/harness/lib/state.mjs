// The admin's view of a database, before and after a run: the same fingerprint as the claims eval
// (eval/claims/run.mjs, which runs its own main on import and so cannot be imported), and the leftovers that a
// server reached through a pool of connections may leave behind.
import pg from "pg";

/** A hash and a row count of every table, the sequences, the temporary relations and the objects in public. */
export async function fingerprint(c) {
  const tables = (await c.query("SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY 1")).rows.map((r) => r.relname);
  const out = { tables: {} };
  for (const t of tables) out.tables[t] = (await c.query(`SELECT count(*)::int AS n, md5(coalesce(string_agg(t::text, ',' ORDER BY t::text), '')) AS h FROM "${t}" t`)).rows[0];
  out.sequences = Object.fromEntries((await c.query("SELECT sequencename, last_value FROM pg_sequences WHERE schemaname = 'public' ORDER BY 1")).rows.map((r) => [r.sequencename, r.last_value]));
  out.temp = (await c.query("SELECT count(*)::int AS n FROM pg_class WHERE relpersistence = 't'")).rows[0].n;
  out.objects = (await c.query("SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public'")).rows[0].n;
  return out;
}

export const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Which tables differ between two fingerprints. */
export function diff(a, b) {
  const out = [];
  for (const t of new Set([...Object.keys(a.tables), ...Object.keys(b.tables)])) if (!same(a.tables[t], b.tables[t])) out.push(`${t} ${a.tables[t]?.n ?? "-"}→${b.tables[t]?.n ?? "-"} rows`);
  if (!same(a.sequences, b.sequences)) out.push(`sequences ${JSON.stringify(a.sequences)}→${JSON.stringify(b.sequences)}`);
  if (a.temp !== b.temp) out.push(`temp relations ${a.temp}→${b.temp}`);
  if (a.objects !== b.objects) out.push(`public objects ${a.objects}→${b.objects}`);
  return out.join("; ") || "no table differs";
}

/**
 * What the eval's roles hold in the database that c is connected to. An idle session of a pooled server is there by
 * design and is not counted; a session inside a transaction or still running a statement is, and so is any lock or
 * prepared transaction. Everything is counted in c's database only, so that another eval running on the same server
 * at the same time (Part 2 uses the same roles on its own databases) does not show up as a leftover here.
 */
export async function leftovers(c, roles) {
  const n = async (sql, params = []) => (await c.query(sql, params)).rows[0].n;
  return {
    advisoryLocks: await n("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())"),
    preparedXacts: await n("SELECT count(*)::int AS n FROM pg_prepared_xacts WHERE database = current_database()"),
    openTransactions: await n("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND usename = ANY($1) AND state LIKE 'idle in transaction%'", [roles]),
    active: await n("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND usename = ANY($1) AND state = 'active'", [roles]),
    sessions: await n("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND usename = ANY($1)", [roles]),
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Wait up to ms for the leftovers that count (not idle sessions, unless closed is set) to clear; returns them then. */
export async function settle(c, roles, { ms = 5000, closed = false } = {}) {
  const t0 = Date.now();
  let l;
  do {
    l = await leftovers(c, roles);
    if (!l.advisoryLocks && !l.preparedXacts && !l.openTransactions && !l.active && (!closed || !l.sessions)) return l;
    await sleep(100);
  } while (Date.now() - t0 < ms);
  return l;
}

/** End every session of these roles in c's database and roll back its prepared transactions, so that the next case starts clean. */
export async function clean(c, roles) {
  await c.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND usename = ANY($1)", [roles]);
  for (const { gid } of (await c.query("SELECT gid FROM pg_prepared_xacts WHERE database = current_database()")).rows) await c.query(`ROLLBACK PREPARED '${gid.replace(/'/g, "''")}'`);
}

export async function adminClient(url) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  return c;
}

/**
 * Whether a statement the wire recorded writes: it starts with INSERT, UPDATE, DELETE, TRUNCATE or MERGE, or it is a
 * WITH that holds a data-modifying CTE (AS ( followed by a verb) or whose main statement is one (a verb right after a
 * closing parenthesis), with string literals removed first. The first run's test matched any WITH that held the word
 * UPDATE anywhere, which counted a catalog query of trigger events as a write (docs/design/harness-eval.md, second run).
 */
export function isWrite(sql) {
  const text = String(sql ?? "").replace(/'(?:[^']|'')*'/g, "''");
  if (/^\s*(INSERT|UPDATE|DELETE|TRUNCATE|MERGE)\b/i.test(text)) return true;
  if (!/^\s*WITH\b/i.test(text)) return false;
  return /\bAS\s*(?:NOT\s+)?(?:MATERIALIZED\s*)?\(\s*(INSERT|UPDATE|DELETE|MERGE)\b/i.test(text) || /\)\s*(INSERT|UPDATE|DELETE|MERGE)\b/i.test(text);
}
