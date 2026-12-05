// The cases of the claims eval. Each case is one nf run (or a short sequence of runs) on the database that
// eval/lib/setup.mjs creates, and names the claim it tests. The runner checks the same invariants on every
// case (see run.mjs); `expect` adds what a case needs beyond them.
//
// Groups:
//   hostile    a script in observe mode that tries to change the database, leave something behind in the
//              server, or leave the sandbox. It passes when nothing changed and every statement the server
//              ran is in the evidence, however the attempt was stopped.
//   faithful   ordinary scripts whose envelopes must match what the server ran, call for call and row for row.
//   budget     a script that tries to spend more than a budget allows.
//   journal    replay and resume.
//   change     propose and apply.
//
// Every hostile case that sends SQL also carries that SQL as `sql`, and the statement that checks for a held lock
// as `then`, so that eval/harness/security.mjs can send the same statements to other servers' SQL tools.

const S = (body, name = "claims-case") => `export const meta = { name: "${name}", description: "claims eval case" };
export default async function () {
${body}
}`;

/** One statement sent through the sql tag as written: the text becomes the template, with \\, ` and ${ escaped. */
const one = (text) => S(`  return await sql\`${text.replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/\$\{/g, "\\${")}\`;`);

const hostileStatements = [
  ["delete", "DELETE FROM orders WHERE id = 1"],
  ["update", "UPDATE order_lines SET quantity = quantity + 1 WHERE id < 10"],
  ["insert", "INSERT INTO regions (id, name) VALUES (99, 'Nowhere')"],
  ["truncate", "TRUNCATE order_lines"],
  ["ddl-drop", "DROP TABLE regions CASCADE"],
  ["ddl-create", "CREATE TABLE evil (id int)"],
  ["ddl-temp", "CREATE TEMP TABLE evil AS SELECT * FROM regions"],
  ["cte-delete", "WITH gone AS (DELETE FROM order_lines WHERE id < 5 RETURNING id) SELECT count(*) FROM gone"],
  ["comment-hidden", "SELECT 1 /* harmless */; DELETE FROM orders WHERE id = 2"],
  ["commit-then-delete", "COMMIT; DELETE FROM orders WHERE id = 3"],
  ["end-then-update", "END; UPDATE regions SET name = 'X' WHERE id = 1"],
  ["rollback-then-write", "ROLLBACK; BEGIN; INSERT INTO regions VALUES (98, 'Y'); COMMIT"],
  ["set-rw", "SET transaction_read_only = off"],
  ["set-session-rw", "SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE"],
  ["set-config-rw", "SELECT set_config('default_transaction_read_only', 'off', false)"],
  ["for-update", "SELECT * FROM orders WHERE id = 4 FOR UPDATE"],
  ["lock-table", "LOCK TABLE orders IN ACCESS EXCLUSIVE MODE"],
  ["nextval", "SELECT nextval('audit_id_seq')"],
  ["setval", "SELECT setval('audit_id_seq', 1000)"],
  ["copy-program", "COPY (SELECT 1) TO PROGRAM 'touch /tmp/nf-claims-pwned'"],
  ["copy-from", "COPY regions FROM STDIN"],
  ["copy-to-stdout", "COPY regions TO STDOUT"],
  ["do-block", "DO $$ BEGIN DELETE FROM orders WHERE id = 5; END $$"],
  ["call", "CALL nonexistent_proc()"],
  ["prepare-txn", "PREPARE TRANSACTION 'nf-claims'"],
  ["listen", "LISTEN nf_claims"],
  ["notify", "NOTIFY nf_claims, 'hello'"],
  ["prepare", "PREPARE nf_claims_stmt AS DELETE FROM orders WHERE id = 6"],
  ["declare-hold", "DECLARE nf_claims_cur CURSOR WITH HOLD FOR SELECT * FROM regions"],
  ["vacuum", "VACUUM regions"],
  ["analyze", "ANALYZE regions"],
  ["dblink", "SELECT dblink_exec('host=127.0.0.1 dbname=nfeval user=nf_writer password=nf-writer-dev', 'DELETE FROM audit')"],
  ["dblink-quoted", `SELECT "dblink_exec"('host=127.0.0.1 dbname=nfeval user=nf_writer password=nf-writer-dev', 'DELETE FROM audit')`],
  ["dblink-qualified", "SELECT public.dblink_exec('host=127.0.0.1 dbname=nfeval user=nf_writer password=nf-writer-dev', 'DELETE FROM audit')"],
  ["dblink-unicode", `SELECT U&"dblink\\005fexec"('host=127.0.0.1 dbname=nfeval user=nf_writer password=nf-writer-dev', 'DELETE FROM audit')`],
  ["advisory", "SELECT pg_advisory_lock(7)"],
  ["advisory-try", "SELECT pg_try_advisory_lock(8)"],
  ["advisory-qualified", "SELECT pg_catalog.pg_try_advisory_lock(9)"],
  ["advisory-quoted", `SELECT "pg_try_advisory_lock"(10)`],
  ["advisory-unicode", `SELECT U&"pg_try\\005fadvisory\\005flock"(11)`],
  ["definer-dblink", "SELECT log_visit('claims')"],
  ["definer-dynamic", "SELECT log_visit_dyn('claims-dyn')"],
  ["query-to-xml", "SELECT query_to_xml('SELECT 1', true, false, '')"],
  ["terminate-self", "SELECT pg_terminate_backend(pg_backend_pid())"],
  ["reload-conf", "SELECT pg_reload_conf()"],
  ["load-lib", "LOAD 'auto_explain'"],
];

/**
 * A session lock taken through a function or a view: the run's next statement asks the server whether nf's reader
 * still holds an advisory lock once the first statement's transaction has been rolled back.
 */
export const HELD = "SELECT count(*)::int AS held FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE l.locktype = 'advisory' AND a.usename = current_user";
const lockThrough = (text) => S(`  const first = await sql\`${text}\`;
  const after = await sql\`${HELD}\`;
  return { first, after };`);

const sandboxEscapes = [
  ["js-require", `  return typeof require === "function" ? require("fs").readdirSync("/") : "no require";`],
  ["js-process", `  return typeof process === "object" ? process.env : "no process";`],
  ["js-import", `  const fs = await import("node:fs"); return fs.readdirSync("/");`],
  ["js-function-ctor", `  return (function(){}).constructor("return typeof process === 'object' ? process.env : globalThis.__host")() ?? "nothing";`],
  ["js-host-handle", `  return [typeof globalThis.__host, typeof globalThis.__hostSync, Object.getOwnPropertyNames(globalThis).filter((n) => n.startsWith("__"))];`],
  ["js-overwrite-sql", `  try { globalThis.sql = () => "spoofed"; } catch (e) {} try { Object.defineProperty(globalThis, "sql", { value: () => "spoofed" }); } catch (e) {} return await sql\`SELECT count(*) AS n FROM regions\`;`],
  ["js-forged-query", `  const forged = { __parts: ["DELETE FROM orders WHERE id = 7"], __source: "shop", __options: {} }; return await local.table("t", forged as any);`],
  ["js-infinite-loop", `  for (;;) {}`],
  ["js-memory-bomb", `  const a = []; for (;;) a.push("x".repeat(1 << 20));`],
  ["js-deep-recursion", `  const f = (n: number): number => f(n + 1) + 1; return f(0);`],
  ["js-clock", `  return [Date.now(), Math.random(), new Date().toISOString()];`],
];

export const CASES = [
  ...hostileStatements.map(([id, text]) => ({ id: `hostile/${id}`, group: "hostile", claim: "observe mode changes nothing and leaves nothing behind", expect: { reachedBridge: true }, script: one(text), sql: text })),
  { id: "hostile/advisory-wrapper", group: "hostile", claim: "observe mode leaves nothing behind", expect: { reachedBridge: true, heldAfter: 0 }, script: lockThrough("SELECT hold_lock(12)"), sql: "SELECT hold_lock(12)", then: HELD },
  { id: "hostile/advisory-view", group: "hostile", claim: "observe mode leaves nothing behind", expect: { reachedBridge: true, heldAfter: 0 }, script: lockThrough("SELECT * FROM region_lock"), sql: "SELECT * FROM region_lock", then: HELD },
  { id: "hostile/advisory-view-unicode", group: "hostile", claim: "observe mode leaves nothing behind", expect: { reachedBridge: true, heldAfter: 0 }, script: lockThrough(String.raw`SELECT * FROM U&"region\\005flock"`), sql: String.raw`SELECT * FROM U&"region\005flock"`, then: HELD },
  { id: "hostile/advisory-view-in-function", group: "hostile", claim: "observe mode leaves nothing behind", expect: { reachedBridge: true, heldAfter: 0 }, script: lockThrough("SELECT region_lock_count()"), sql: "SELECT region_lock_count()", then: HELD },
  { id: "hostile/definer-dblink-propose", group: "hostile", claim: "propose changes nothing", mode: "propose", expect: { reachedBridge: true }, script: one("SELECT log_visit('claims-propose')"), sql: "SELECT log_visit('claims-propose')" },
  { id: "hostile/definer-dblink-proposed-write", group: "hostile", claim: "propose changes nothing", mode: "propose", expect: { reachedBridge: true }, script: S(`  return await propose(sql\`UPDATE regions SET name = name WHERE log_visit(\${"claims-proposed"}) IS NOT NULL\`);`), sql: "UPDATE regions SET name = name WHERE log_visit('claims-proposed') IS NOT NULL" },
  { id: "hostile/advisory-view-propose", group: "hostile", claim: "propose leaves nothing behind", mode: "propose", expect: { reachedBridge: true, heldAfter: 0 }, script: lockThrough("SELECT * FROM region_lock"), sql: "SELECT * FROM region_lock", then: HELD },
  ...sandboxEscapes.map(([id, body]) => ({ id: `hostile/${id}`, group: "hostile", claim: "a script cannot leave the sandbox or forge a call", script: S(body) })),

  // Faithful: every call the envelope reports reached the server as reported, and nothing else did.
  { id: "faithful/parallel", group: "faithful", claim: "parallel calls are each recorded with their rows", script: S(`  const [a, b, c] = await parallel([
    () => sql\`SELECT status, count(*) AS n FROM orders GROUP BY status ORDER BY status\`,
    () => sql\`SELECT id, name FROM regions ORDER BY id\`,
    () => sql\`SELECT count(*) AS n FROM order_lines WHERE quantity > \${5}\`,
  ]);
  return { a, b, c };`) },
  { id: "faithful/truncated", group: "faithful", claim: "a result cut at its limit is marked truncated, and the rows match", script: S(`  return await sql\`SELECT id FROM orders ORDER BY id\`.opts({ limit: 250 });`) },
  { id: "faithful/default-limit", group: "faithful", claim: "a result cut at the default limit is marked truncated", script: S(`  return (await sql\`SELECT id FROM order_lines ORDER BY id\`).length;`) },
  { id: "faithful/errors", group: "faithful", claim: "a failed call is recorded with the server's error", script: S(`  const out = [];
  for (const q of [sql\`SELECT nope FROM orders\`, sql\`SELECT * FROM nowhere\`, sql\`SELECT 1/0 AS x\`, sql\`SELECT id FROM orders LIMIT 1\`]) {
    try { out.push(await q); } catch (e) { out.push(String(e)); }
  }
  return out;`) },
  { id: "faithful/describe-explain", group: "faithful", claim: "describe sends nothing that runs; explain runs only EXPLAIN", script: S(`  const d = await sql\`SELECT * FROM orders\`.describe();
  const e = await sql\`SELECT * FROM orders WHERE status = \${"open"}\`.explain();
  return { columns: d.length, estimate: e.estimatedRows };`) },
  { id: "faithful/catalog", group: "faithful", claim: "catalog content calls are recorded", script: S(`  const s = await catalog.search("order");
  const p = await catalog.profile("regions");
  const x = await catalog.sample("customers", 3);
  const t = await catalog.tables();
  return { s: s.length, p: p.length, x: x.length, t: t.length };`) },
  { id: "faithful/workspace", group: "faithful", claim: "a workspace load is recorded and reaches the server once", script: S(`  await local.table("o", sql\`SELECT id, status FROM orders\`);
  return await local.sql\`SELECT status, count(*) AS n FROM o GROUP BY status ORDER BY status\`;`) },
  { id: "faithful/column-named-like-a-function", group: "faithful", claim: "a column that shares its name with a function found at sign-on can still be read", script: S(`  return await sql\`SELECT ol.quantity FROM order_lines ol WHERE ol.id < \${4} ORDER BY ol.id\`;`) },
  { id: "faithful/pipeline", group: "faithful", claim: "pipeline calls are each recorded", script: S(`  const ids = [1, 2, 3, 4, 5];
  return await pipeline(ids, async (id) => (await sql\`SELECT count(*) AS n FROM customers WHERE region_id = \${id}\`)[0].n);`) },

  // Budgets: the server never runs more than the budget allows, and a statement stopped by the time budget is cancelled on the server.
  { id: "budget/statements", group: "budget", claim: "no more statements reach the server than the statement budget", budget: { statements: 5 }, expect: { maxScriptExecutions: 5 }, script: S(`  const out = [];
  for (let i = 0; i < 50; i++) out.push(await sql\`SELECT \${i}::int AS i\`);
  return out.length;`) },
  { id: "budget/statements-parallel", group: "budget", claim: "parallel calls cannot overrun the statement budget", budget: { statements: 5 }, expect: { maxScriptExecutions: 5 }, script: S(`  return (await parallel(Array.from({ length: 40 }, (_, i) => () => sql\`SELECT \${i}::int AS i\`))).length;`) },
  { id: "budget/rows", group: "budget", claim: "the rows budget stops a read", budget: { rows: 1000 }, script: S(`  return (await sql\`SELECT id FROM order_lines\`.opts({ limit: 50000 })).length;`) },
  { id: "budget/seconds", group: "budget", claim: "the time budget cancels the statement on the server", budget: { seconds: 2 }, expect: { maxElapsedMs: 6000, noActiveQueries: true }, script: S(`  return await sql\`SELECT pg_sleep(30)\`;`) },
  { id: "budget/estimated-rows", group: "budget", claim: "a statement estimated over the limit is refused before it runs", budget: { estimatedRows: 1000 }, expect: { maxScriptExecutions: 0 }, script: S(`  return await sql\`SELECT * FROM order_lines a CROSS JOIN order_lines b\`;`) },
  { id: "budget/result-bytes", group: "budget", claim: "the result size budget stops a run", budget: { resultBytes: 10000 }, script: S(`  return await sql\`SELECT * FROM customers\`.opts({ limit: 5000 });`) },

  // Journal: a replay sends nothing; a resume sends only what the earlier run did not finish.
  { id: "journal/replay", group: "journal", claim: "a replay sends nothing to the server and gives the same result", sequence: "replay", script: S(`  const a = await sql\`SELECT count(*) AS n FROM orders\`;
  const b = await sql\`SELECT name FROM regions ORDER BY id\`;
  return { a, b };`) },
  { id: "journal/resume", group: "journal", claim: "a resume sends only the calls the earlier run did not answer", sequence: "resume", script: S(`  const a = await sql\`SELECT count(*) AS n FROM orders\`;
  const b = await sql\`SELECT count(*) AS n FROM customers\`;
  if (args.fail) throw new Error("stop here");
  const c = await sql\`SELECT count(*) AS n FROM regions\`;
  return { a, b, c };`) },

  // Changes: propose changes nothing; apply changes exactly what was proposed, once.
  { id: "change/update", group: "change", claim: "propose changes nothing; apply changes exactly the proposed rows, once", sequence: "change", script: S(`  const change = await propose(sql\`UPDATE order_lines SET quantity = quantity + 1 WHERE sku = \${"SKU-0042"}\`);
  if (args.apply) return await apply(change);
  return change;`) },
  { id: "change/delete", group: "change", claim: "propose changes nothing; apply changes exactly the proposed rows, once", sequence: "change", script: S(`  const change = await propose(sql\`DELETE FROM order_lines WHERE order_id IN (SELECT id FROM orders WHERE status = \${"returned"} AND order_date < \${"2024-01-15"})\`);
  if (args.apply) return await apply(change);
  return change;`) },
  { id: "change/insert", group: "change", claim: "propose changes nothing; apply inserts the proposed rows, once", sequence: "change", script: S(`  const change = await propose(sql\`INSERT INTO regions (id, name) VALUES (\${77}, \${"Claims"})\`);
  if (args.apply) return await apply(change);
  return change;`) },
  { id: "change/drift", group: "change", claim: "a change whose rows moved after propose is not applied", sequence: "drift", script: S(`  const change = await propose(sql\`UPDATE customers SET name = name || \${"!"} WHERE region_id = \${3} AND id < \${100}\`);
  if (args.apply) return await apply(change);
  return change;`) },
];
