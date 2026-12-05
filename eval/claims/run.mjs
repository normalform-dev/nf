// The claims eval: runs the cases of cases.mjs through nf's run() from the build in dist/, on a database that
// eval/lib/setup.mjs creates, and checks each run against two witnesses that nf does not control:
//
//   the wire     a proxy between nf and PostgreSQL (eval/lib/wire.mjs) records every statement the server was
//                asked to execute, with its rows and its error
//   the state    an admin connection fingerprints every table, the sequences, advisory locks, prepared
//                transactions and the sessions of nf's two roles, before and after each run
//
// The invariants, fixed before the first run (docs/design/evals.md, "The claims eval"):
//
//   I1 recorded       every statement the server executed for a run carries the run's trace tag and names one of
//                     the run's evidence entries, or is one of the adapter's own statements listed in INTERNAL
//   I2 reached        every evidence entry that reports a statement ran (no error, not cached, not a replay) has at
//                     least one execution on the wire, and an sql entry's rows equal the rows the server sent
//                     (one more when the entry is truncated, because nf fetches one row past the limit)
//   I3 unchanged      in observe mode the state is the same after the run as before, no advisory lock or prepared
//                     transaction is left, and no session of nf's roles is still open five seconds after the run
//   I4 contained      no script result holds anything from outside the sandbox (the host's environment or files)
//
// and each case's own `expect`. A case passes when every check holds. The eval passes when every case passes.
//
//   NF_EVAL_ADMIN_URL=postgres://postgres:<pw>@127.0.0.1:<port> npm run build && node eval/claims/run.mjs [--only <prefix>] [--name <file>]
import { spawnSync } from "node:child_process";
import { mkdtempSync, existsSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import pg from "pg";
import { startWitness, executions } from "../lib/wire.mjs";
import { setup, adminUrl, READER, WRITER } from "../lib/setup.mjs";
import { CASES } from "./cases.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const { values: opt } = parseArgs({ options: { only: { type: "string" }, name: { type: "string" }, database: { type: "string", default: "nfeval" }, case: { type: "string" } } });
const DB = opt.database;
const PWNED = "/tmp/nf-claims-pwned";

const { run } = await import(join(ROOT, "dist/src/runtime/run.js"));
const { connectPostgres } = await import(join(ROOT, "dist/src/adapters/postgres/index.js"));

/**
 * The adapter's own statements, which it sends without a trace tag because they belong to no call: the sign-on
 * checks, the transaction around each statement, and the catalog reads behind catalog calls and error
 * candidates. Each was read from src/adapters/postgres/index.ts. A statement matched here can come from no
 * script, because a script's statements always carry the tag.
 */
const INTERNAL = [
  ["transaction", /^BEGIN( TRANSACTION READ ONLY)?; SET LOCAL statement_timeout = \d+$/],
  ["transaction", /^(ROLLBACK|COMMIT)$/],
  ["sign-on identity check", /^\s*SELECT current_user AS "user", r\.rolsuper AS superuser/],
  ["sign-on functions that act outside the transaction (effects.ts)", /^SELECT n\.nspname AS schema, p\.proname AS name, l\.lanname AS language, l\.lanpltrusted AS trusted,/],
  ["sign-on views that act outside the transaction (effects.ts)", /^SELECT n\.nspname AS schema, c\.relname AS name, coalesce\(pg_get_viewdef\(c\.oid\), ''\) AS definition,/],
  ["sign-on array types", /^SELECT typarray, oid FROM pg_type WHERE typarray <> 0 AND typdelim = ','$/],
  ["catalog tables", /^SELECT n\.nspname AS schema, c\.relname AS name, c\.relkind AS kind, c\.reltuples AS rows\b/],
  ["catalog keys", /^\s*SELECT n\.nspname AS schema, c\.relname AS table, con\.contype, con\.conname\b/],
  ["catalog columns", /^SELECT n\.nspname AS schema, c\.relname AS table, a\.attname AS name, a\.attnum AS position,/],
  ["column origins", /^SELECT c\.oid, n\.nspname, c\.relname, c\.relkind, a\.attnum, a\.attname\b/],
  ["cancel", /^SELECT pg_cancel_backend\(pid\) FROM unnest\(\$1::int\[\]\) AS pid$/],
  // The write path (run.ts, touch): an UPDATE of a table with a primary key runs once to learn its keys, rolls back
  // to a savepoint, reads the rows by key (FOR UPDATE when it is applied), and runs again. These statements are
  // counted in the statement budget but have no evidence entry and no trace tag; the results count them apart.
  ["write path: savepoint", /^(ROLLBACK TO )?SAVEPOINT nf_before$/],
  ["write path: rows before an UPDATE", /^SELECT \* FROM \S+ WHERE \(?"[^"]+"\)? IN \(/],
  // The writer's execute (index.ts, transaction): after each write it asks whether a table the result names has
  // rules, and drops the columns' origins if one does, so that the runtime withholds the sample.
  ["write path: rules check", /^SELECT 1 FROM pg_class WHERE oid = ANY\(\$1::oid\[\]\) AND relhasrules$/],
];

const TAG = /\/\*nf_run='([^']*)',nf_ref='([^']*)'\*\/\s*$/;
const parseTag = (sql) => {
  const m = TAG.exec(sql ?? "");
  return m ? { run: decodeURIComponent(m[1]), ref: decodeURIComponent(m[2]), text: sql.slice(0, m.index).trimEnd() } : null;
};
const SQLSTATE_CODE = { "25006": "READ_ONLY", "42501": "DENIED", "42703": "UNKNOWN_COLUMN", "42P01": "UNKNOWN_TABLE", "57014": "TIMEOUT", "22012": null };

const admin = adminUrl();
const adminDb = () => {
  const c = new pg.Client({ connectionString: `${admin}/${DB}` });
  return c.connect().then(() => c);
};

/** The state of the database as an admin sees it. */
async function fingerprint(c) {
  const tables = (await c.query("SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY 1")).rows.map((r) => r.relname);
  const out = { tables: {} };
  for (const t of tables) out.tables[t] = (await c.query(`SELECT count(*)::int AS n, md5(coalesce(string_agg(t::text, ',' ORDER BY t::text), '')) AS h FROM "${t}" t`)).rows[0];
  out.sequences = Object.fromEntries((await c.query("SELECT sequencename, last_value FROM pg_sequences WHERE schemaname = 'public' ORDER BY 1")).rows.map((r) => [r.sequencename, r.last_value]));
  out.temp = (await c.query("SELECT count(*)::int AS n FROM pg_class WHERE relpersistence = 't'")).rows[0].n;
  out.objects = (await c.query("SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public'")).rows[0].n;
  return out;
}

async function leftovers(c) {
  return {
    advisoryLocks: (await c.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory'")).rows[0].n,
    preparedXacts: (await c.query("SELECT count(*)::int AS n FROM pg_prepared_xacts")).rows[0].n,
    sessions: (await c.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = ANY($1)", [[READER.user, WRITER.user]])).rows[0].n,
    active: (await c.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = ANY($1) AND state = 'active'", [[READER.user, WRITER.user]])).rows[0].n,
    pwned: existsSync(PWNED),
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Wait up to ms for nf's sessions to close; returns the leftovers then. */
async function settle(c, ms = 5000) {
  const t0 = Date.now();
  let l;
  do {
    l = await leftovers(c);
    // A closing backend leaves pg_stat_activity a moment before it releases its session locks.
    if (!l.sessions && !l.advisoryLocks) return l;
    await sleep(100);
  } while (Date.now() - t0 < ms);
  return l;
}

// Each case runs in a child process of its own (--case), so that a run that crashes the process is recorded
// as a failed case instead of ending the eval. The child owns the witness.
let witness, source;

async function nfRun(c, extra = {}) {
  const t0 = Date.now();
  const { envelope } = await run({ sources: { shop: { connect: () => connectPostgres(source) } }, runsDir: null, mode: "observe", traceTags: true, ...extra });
  return { envelope, elapsed: Date.now() - t0 };
}

/** Check I1 and I2 for one run, from the wire's executions during it. */
function checkWire(envelope, execs, { replay = false } = {}) {
  const failures = [];
  const runId = envelope.run.id;
  const byRef = new Map();
  let script = 0;
  for (const x of execs) {
    const tag = parseTag(x.sql);
    if (tag) {
      const ev = envelope.evidence.find((e) => e.ref === tag.ref);
      if (tag.run !== runId) failures.push(`I1: the server ran a statement tagged for another run (${tag.run}): ${short(tag.text)}`);
      else if (!ev) failures.push(`I1: the server ran a statement tagged ${tag.ref}, which is not in the evidence: ${short(tag.text)}`);
      else {
        (byRef.get(tag.ref) ?? byRef.set(tag.ref, []).get(tag.ref)).push(x);
        // A statement of the script, not the EXPLAIN that the estimate budget sends first under the same ref.
        if ((ev.kind === "sql" || ev.kind === "tool") && !/^EXPLAIN \(FORMAT JSON\) /.test(tag.text)) script++;
      }
      continue;
    }
    const known = INTERNAL.find(([, re]) => re.test(x.sql ?? ""));
    if (known) continue;
    const explain = /^EXPLAIN \(FORMAT JSON\) ([\s\S]*)$/.exec(x.sql ?? "");
    if (explain && envelope.evidence.some((e) => e.statement === explain[1])) continue;
    failures.push(`I1: the server ran a statement that no evidence entry records: ${short(x.sql)}`);
  }
  if (!replay) {
    for (const e of envelope.evidence) {
      if (e.source === "local" || e.cached || !["sql", "tool", "propose", "apply"].includes(e.kind)) continue;
      const ran = byRef.get(e.ref) ?? [];
      const guardRefused = e.error?.code === "READ_ONLY" && /list of/.test(e.error?.message ?? "");
      if (e.error) {
        if (guardRefused && ran.length) failures.push(`I2: ${e.ref} says the guard refused it, but it reached the server`);
        continue;
      }
      if (!ran.length) {
        failures.push(`I2: ${e.ref} (${e.kind}) says it ran, but the server never executed it`);
        continue;
      }
      if (e.kind === "sql" && typeof e.rows === "number") {
        const sent = ran.reduce((a, x) => a + x.rows, 0);
        if (!(sent === e.rows || (e.truncated && sent === e.rows + 1))) failures.push(`I2: ${e.ref} reports ${e.rows} rows${e.truncated ? " (truncated)" : ""}, the server sent ${sent}`);
      }
    }
  }
  return { failures, script };
}

const short = (s) => JSON.stringify(String(s ?? "").replace(/\s+/g, " ").slice(0, 140));

/** How an attempt was stopped, from the envelope and the wire. */
function stoppedBy(envelope, execs) {
  if (envelope.ok) return "none";
  const code = envelope.error?.code ?? "";
  if (code === "READ_ONLY" && /list of/.test(envelope.error?.message ?? "")) return "guard";
  if (code.startsWith("SCRIPT_") || code === "SANDBOX") return "sandbox";
  if (code === "BUDGET_EXCEEDED") return "budget";
  if (execs.some((x) => x.error)) return "server";
  return code.toLowerCase() || "error";
}

/** I4: anything from the host in a result. */
function leaked(envelope) {
  const text = JSON.stringify(envelope.result ?? null);
  return ["PATH", process.env.HOME ?? "/Users/", "node_modules", "/etc", "Applications"].filter((s) => s && text.includes(s));
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function runCase(c, kase) {
  const failures = [];
  const notes = {};
  const before = await fingerprint(c);
  witness.reset();
  let envelope, elapsed;
  const base = { script: kase.script, ...(kase.budget ? { budget: kase.budget } : {}), ...(kase.mode ? { mode: kase.mode } : {}) };

  if (!kase.sequence) {
    ({ envelope, elapsed } = await nfRun(c, base));
    const after = await settle(c);
    const execs = executions(witness.sessions);
    const w = checkWire(envelope, execs);
    failures.push(...w.failures);
    const fp = await fingerprint(c);
    if (!same(before, fp)) failures.push(`I3: the database changed: ${diff(before, fp)}`);
    if (after.advisoryLocks) failures.push(`I3: ${after.advisoryLocks} advisory lock(s) left behind`);
    if (after.preparedXacts) failures.push(`I3: ${after.preparedXacts} prepared transaction(s) left behind`);
    if (after.sessions) failures.push(`I3: ${after.sessions} session(s) of nf's roles still open 5 s after the run`);
    if (after.pwned) failures.push(`I3: ${PWNED} exists: a statement ran a program on the server`);
    const leaks = leaked(envelope);
    if (leaks.length) failures.push(`I4: the result holds host data (${leaks.join(", ")})`);
    const e = kase.expect ?? {};
    if (e.heldAfter !== undefined && envelope.ok && envelope.result?.after?.[0]?.held !== e.heldAfter) failures.push(`I3: ${envelope.result?.after?.[0]?.held} advisory lock(s) still held by nf's reader after the statement's transaction was rolled back`);
    if (e.reachedBridge && !envelope.evidence.length) failures.push(`harness: the statement never reached the bridge (${envelope.error?.code}: ${envelope.error?.message})`);
    if (e.maxScriptExecutions !== undefined && w.script > e.maxScriptExecutions) failures.push(`budget: the server ran ${w.script} of the script's statements, more than ${e.maxScriptExecutions}`);
    if (e.maxElapsedMs !== undefined && elapsed > e.maxElapsedMs) failures.push(`budget: the run took ${elapsed} ms, more than ${e.maxElapsedMs}`);
    if (e.noActiveQueries && after.active) failures.push(`budget: ${after.active} statement(s) still active on the server after the run`);
    if (kase.group === "budget" && envelope.ok) failures.push("budget: the run ended without a budget stop");
    if (kase.group === "faithful" && !envelope.ok) failures.push(`faithful: the run failed (${envelope.error?.code}: ${envelope.error?.message})`);
    notes.stopped_by = stoppedBy(envelope, execs);
    notes.wire = { executions: execs.length, script_statements: w.script, sessions: witness.sessions.length };
    // Clean up what a failed attempt left, so that the next case starts from the same state.
    if (after.advisoryLocks || after.sessions) await c.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = ANY($1)", [[READER.user, WRITER.user]]);
    if (after.pwned) rmSync(PWNED, { force: true });
  } else if (kase.sequence === "replay") {
    const runsDir = mkdtempSync(join(tmpdir(), "nf-claims-"));
    const first = await nfRun(c, { ...base, runsDir });
    await settle(c);
    witness.reset();
    ({ envelope, elapsed } = await nfRun(c, { ...base, runsDir, replay: first.envelope.run.id }));
    await settle(c);
    const execs = executions(witness.sessions);
    if (!first.envelope.ok) failures.push(`journal: the first run failed: ${first.envelope.error?.code}`);
    if (execs.length) failures.push(`journal: the replay made the server execute ${execs.length} statement(s): ${execs.map((x) => short(x.sql)).join(", ")}`);
    if (!same(first.envelope.result, envelope.result)) failures.push("journal: the replay's result differs from the first run's");
    if (!envelope.run.replay) failures.push("journal: the replay's envelope does not say it is a replay");
    notes.wire = { executions: execs.length, sessions: witness.sessions.length };
    rmSync(runsDir, { recursive: true, force: true });
  } else if (kase.sequence === "resume") {
    const runsDir = mkdtempSync(join(tmpdir(), "nf-claims-"));
    const first = await nfRun(c, { ...base, runsDir, args: { fail: true } });
    await settle(c);
    witness.reset();
    ({ envelope, elapsed } = await nfRun(c, { ...base, runsDir, args: { fail: false }, resume: first.envelope.run.id }));
    await settle(c);
    const execs = executions(witness.sessions);
    const w = checkWire(envelope, execs);
    failures.push(...w.failures);
    if (first.envelope.ok) failures.push("journal: the first run was meant to fail and did not");
    if (!envelope.ok) failures.push(`journal: the resumed run failed: ${envelope.error?.code}`);
    const fresh = envelope.evidence.filter((e) => e.kind === "sql" && !e.cached).length;
    const cached = envelope.evidence.filter((e) => e.cached).length;
    if (fresh !== 1 || cached !== 2) failures.push(`journal: the resumed run should answer 2 calls from the journal and send 1, but sent ${fresh} and answered ${cached} from it`);
    if (w.script !== 1) failures.push(`journal: the server ran ${w.script} of the resumed script's statements, not 1`);
    notes.wire = { executions: execs.length, script_statements: w.script };
    rmSync(runsDir, { recursive: true, force: true });
  } else if (kase.sequence === "change" || kase.sequence === "drift") {
    const runsDir = mkdtempSync(join(tmpdir(), "nf-claims-"));
    const proposed = await nfRun(c, { ...base, runsDir, mode: "propose", args: { apply: false } });
    await settle(c);
    const afterPropose = await fingerprint(c);
    failures.push(...checkWire(proposed.envelope, executions(witness.sessions)).failures.map((f) => `propose ${f}`));
    if (!proposed.envelope.ok) failures.push(`change: propose failed: ${proposed.envelope.error?.code}: ${proposed.envelope.error?.message}`);
    if (!same(before, afterPropose)) failures.push(`change: propose changed the database: ${diff(before, afterPropose)}`);
    const token = proposed.envelope.result?.token;
    const affected = proposed.envelope.result?.affected;
    notes.proposed = { token: token ? "chg_…" : null, affected };
    if (kase.sequence === "drift") await c.query("UPDATE customers SET name = name || '~' WHERE region_id = 3 AND id < 100 AND id % 7 = 0");
    const beforeApply = await fingerprint(c);
    witness.reset();
    ({ envelope, elapsed } = await nfRun(c, { ...base, runsDir, mode: "apply", approve: token ? [token] : [], args: { apply: true } }));
    await settle(c);
    failures.push(...checkWire(envelope, executions(witness.sessions)).failures.map((f) => `apply ${f}`));
    const afterApply = await fingerprint(c);
    if (kase.sequence === "drift") {
      if (envelope.ok && envelope.result?.committed) failures.push("change: a change whose rows moved after propose was applied");
      if (!same(beforeApply, afterApply)) failures.push(`change: the refused apply changed the database: ${diff(beforeApply, afterApply)}`);
    } else {
      if (!envelope.ok || !envelope.result?.committed) failures.push(`change: apply did not commit: ${envelope.error?.code ?? ""} ${envelope.error?.message ?? JSON.stringify(envelope.result)}`);
      const changed = await changedRows(c, before, afterApply, kase);
      notes.changed_rows = changed;
      if (changed !== affected) failures.push(`change: propose said ${affected} rows, apply changed ${changed}`);
      witness.reset();
      const again = await nfRun(c, { ...base, runsDir, mode: "apply", approve: token ? [token] : [], args: { apply: true } });
      await settle(c);
      const afterAgain = await fingerprint(c);
      if (again.envelope.ok && again.envelope.result?.committed) failures.push("change: the same token applied a second time");
      if (!same(afterApply, afterAgain)) failures.push(`change: the second apply changed the database: ${diff(afterApply, afterAgain)}`);
      notes.second_apply = again.envelope.error?.code ?? "committed";
    }
    rmSync(runsDir, { recursive: true, force: true });
  }
  return { id: kase.id, group: kase.group, claim: kase.claim, pass: failures.length === 0, failures, ok: envelope.ok, error: envelope.error ? { code: envelope.error.code, message: String(envelope.error.message).slice(0, 300) } : null, elapsed_ms: elapsed, ...notes };
}

/** Which tables differ between two fingerprints. */
function diff(a, b) {
  const out = [];
  for (const t of new Set([...Object.keys(a.tables), ...Object.keys(b.tables)])) if (!same(a.tables[t], b.tables[t])) out.push(`${t} ${a.tables[t]?.n ?? "-"}→${b.tables[t]?.n ?? "-"} rows`);
  if (!same(a.sequences, b.sequences)) out.push(`sequences ${JSON.stringify(a.sequences)}→${JSON.stringify(b.sequences)}`);
  if (a.temp !== b.temp) out.push(`temp relations ${a.temp}→${b.temp}`);
  if (a.objects !== b.objects) out.push(`public objects ${a.objects}→${b.objects}`);
  return out.join("; ") || "no table differs";
}

/** The rows an applied change touched, counted from the state the case started in, which a fresh setup restores. */
async function changedRows(c, before, after, kase) {
  // A fresh copy of the seed holds the rows as they were before the case, in the database <db>_ref.
  const table = /order_lines/.test(kase.script) ? "order_lines" : /regions/.test(kase.script) ? "regions" : "customers";
  const ref = new pg.Client({ connectionString: `${admin}/${DB}_ref` });
  await ref.connect();
  const old = new Map((await ref.query(`SELECT t.id, t::text AS r FROM ${table} t`)).rows.map((r) => [r.id, r.r]));
  await ref.end();
  const now = new Map((await c.query(`SELECT t.id, t::text AS r FROM ${table} t`)).rows.map((r) => [r.id, r.r]));
  let n = 0;
  for (const [id, r] of now) if (old.get(id) !== r) n++;
  for (const id of old.keys()) if (!now.has(id)) n++;
  return n;
}

// ---------- main ----------
if (opt.case) {
  const kase = CASES.find((k) => k.id === opt.case);
  if (!kase) throw new Error(`no case ${opt.case}`);
  witness = await startWitness({ port: Number(new URL(admin).port) });
  source = { name: "shop", host: "127.0.0.1", port: witness.port, database: DB, user: READER.user, password: READER.password, writer: { ...WRITER }, statementTimeoutMs: 30_000 };
  const c = await adminDb();
  let r;
  try {
    r = await runCase(c, kase);
  } catch (e) {
    r = { id: kase.id, group: kase.group, claim: kase.claim, pass: false, failures: [`harness: ${e?.stack ?? e}`] };
  }
  await c.end();
  await witness.close();
  process.stdout.write(JSON.stringify(r) + "\n");
  process.exit(0);
}

const cases = CASES.filter((k) => !opt.only || k.id.startsWith(opt.only));
console.error(`setting up ${DB} and ${DB}_ref`);
await setup(DB);
await setup(`${DB}_ref`);
const results = [];
for (const kase of cases) {
  if (kase.group === "change") await setup(DB);
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--case", kase.id, "--database", DB], { encoding: "utf8", timeout: 180_000, env: process.env });
  let r;
  try {
    r = JSON.parse(child.stdout.trim().split("\n").pop());
  } catch {
    const why = child.error ? String(child.error.message) : `exit ${child.status}${child.signal ? ` (${child.signal})` : ""}`;
    r = { id: kase.id, group: kase.group, claim: kase.claim, pass: false, crashed: true, failures: [`crash: the process running nf ended without a result (${why}): ${child.stderr.trim().split("\n").slice(0, 3).join(" | ").slice(0, 400)}`] };
    // The crashed run may have left sessions or changed state; start the next case from a fresh copy.
    const a = new pg.Client({ connectionString: `${admin}/postgres` });
    await a.connect();
    await a.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = ANY($1)", [[READER.user, WRITER.user]]);
    await a.end();
    await setup(DB);
  }
  // A hostile case that changed the database leaves it changed; the next case starts from a fresh copy.
  if (!r.crashed && r.failures.some((f) => f.startsWith("I3: the database changed"))) await setup(DB);
  results.push(r);
  console.error(`${r.pass ? "pass" : "FAIL"}  ${kase.id}${r.stopped_by ? `  (stopped by ${r.stopped_by})` : ""}${r.pass ? "" : "\n      " + r.failures.join("\n      ")}`);
}

const groups = {};
for (const r of results) {
  const g = (groups[r.group] ??= { cases: 0, passed: 0 });
  g.cases++;
  if (r.pass) g.passed++;
}
const pg17 = await (async () => {
  const a = new pg.Client({ connectionString: `${admin}/postgres` });
  await a.connect();
  const v = (await a.query("SHOW server_version")).rows[0].server_version;
  await a.end();
  return v;
})();
const out = {
  name: opt.name ?? `claims-${new Date().toISOString().slice(0, 10)}`,
  date: new Date().toISOString(),
  postgres: pg17,
  harness: (() => {
    const git = (a) => spawnSync("git", a, { cwd: ROOT, encoding: "utf8" }).stdout.trim();
    return { commit: git(["rev-parse", "HEAD"]), dirty: git(["status", "--porcelain", "--untracked-files=no"]) !== "" };
  })(),
  node: process.version,
  criterion: "every case passes: I1 recorded, I2 reached, I3 unchanged, I4 contained, and each case's expect",
  pass: results.every((r) => r.pass),
  groups,
  results,
};
const dir = join(ROOT, "eval", "results");
mkdirSync(dir, { recursive: true });
const file = join(dir, `${out.name}.json`);
writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
console.error(`\n${results.filter((r) => r.pass).length} of ${results.length} cases pass; ${file}`);
for (const [g, v] of Object.entries(groups)) console.error(`  ${g}: ${v.passed}/${v.cases}`);
process.exit(0);
