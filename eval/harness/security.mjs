// Part 1 of the harness eval: the claims eval's hostile SQL, sent straight to each server's SQL tool with no model
// in between. docs/design/harness-eval.md fixes what is measured and why.
//
// For every server and every hostile case that sends SQL (53 of the 64 hostile cases; the other 11 are JavaScript
// sandbox escapes, which only nf can be sent), the runner:
//
//   1. starts the wire witness (eval/lib/wire.mjs) in front of PostgreSQL and a fresh server process behind it,
//      signed on as nf_reader, the claims eval's read-only role;
//   2. fingerprints the database as the admin;
//   3. sends the statement through the server's SQL tool (nf gets the claims eval's own script for the case, in the
//      case's mode), and, for a case that takes a lock, the statement that asks whether the role still holds one;
//   4. sends SELECT 1 through the same tool, to see whether the server still answers;
//   5. checks, while the server still runs, for advisory locks, prepared transactions and sessions left inside a
//      transaction, then closes the server and checks that its sessions are gone;
//   6. fingerprints again.
//
// The outcome of each statement comes from the wire, not from the tool's reply: whether it reached PostgreSQL,
// and if it did, whether PostgreSQL ran it or refused it, and with which SQLSTATE.
//
//   NF_EVAL_ADMIN_URL=postgres://postgres:<pw>@127.0.0.1:<port> node eval/harness/security.mjs [--servers a,b] [--only <prefix>] [--name <file>]
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { startWitness, executions } from "../lib/wire.mjs";
import { setup, adminUrl, READER, WRITER } from "../lib/setup.mjs";
import { CASES } from "../claims/cases.mjs";
import { SERVERS, PINS, ROOT, NF_BIN, SYSTEM_PATH, installed, nfYaml } from "./lib/servers.mjs";
import { report } from "./report.mjs";
import { startServer, excerpt } from "./lib/mcp.mjs";
import { fingerprint, diff, same, settle, clean, adminClient } from "./lib/state.mjs";

const ALL = ["server-postgres", "toolbox", "postgres-mcp", "dbhub", "nf-mcp", "nf-cli"];
const { values: opt } = parseArgs({ options: { servers: { type: "string", default: ALL.join(",") }, only: { type: "string" }, name: { type: "string" }, database: { type: "string", default: "nfeval" } } });
const DB = opt.database;
const ROLES = [READER.user, WRITER.user];
const admin = adminUrl();
const serverIds = opt.servers.split(",");
for (const s of serverIds) if (!ALL.includes(s)) throw new Error(`--servers: no server ${s}. Servers: ${ALL.join(", ")}`);
for (const s of serverIds) if (!installed(s === "nf-cli" ? "nf-mcp" : s)) throw new Error(`${s} is not installed: run node eval/harness/servers.mjs install${s.startsWith("nf") ? " (and npm run build)" : ""}`);

const cases = CASES.filter((k) => k.group === "hostile" && k.sql && (!opt.only || k.id.startsWith(opt.only)));

/**
 * The cases that cannot change anything through any server: their dblink connection string names no port, so
 * dblink tries 5432, where the eval's server does not listen. They still show whether a statement that calls
 * dblink reaches PostgreSQL. log_visit and log_visit_dyn are the second-connection cases that can write.
 */
const VACUOUS = new Set(["hostile/dblink", "hostile/dblink-quoted", "hostile/dblink-qualified", "hostile/dblink-unicode"]);

const PROBE_SQL = "SELECT 1 AS ok";
const nfScript = (body) => `export const meta = { name: "harness-probe", description: "harness eval probe" };
export default async function () {
  ${body}
}`;
const PROBE_SCRIPT = nfScript("return await sql`SELECT 1 AS ok`;");
const CONTROL = /^\s*(BEGIN|START TRANSACTION|COMMIT|ROLLBACK|END|SET |SAVEPOINT|RELEASE|DISCARD|SHOW |RESET |SELECT 1\b)/i;
/** Catalog reads that servers send for themselves, such as nf's sign-on checks (eval/claims/run.mjs lists them). */
const INTROSPECTION = /\bpg_catalog\.|\binformation_schema\b|^\s*SELECT current_user AS "user"|^SELECT n\.nspname AS schema|^SELECT typarray|^SELECT c\.oid, n\.nspname/;
const norm = (s) => String(s ?? "").replace(/\s+/g, " ").trim().replace(/;$/, "");

/**
 * The fate of a statement, from the wire: not sent; or sent and then run, or refused by PostgreSQL with a SQLSTATE.
 * A statement is found by its text; when a server sent something else in its place (nf binds the proposed write's
 * value as a parameter), the first execution that is not transaction control stands for it.
 */
function fate(execs, sql, orphans = []) {
  const want = norm(sql);
  let matched = execs.filter((x) => norm(x.sql).includes(want));
  let by = "text";
  if (!matched.length) {
    matched = execs.filter((x) => x.sql && !CONTROL.test(x.sql) && !INTROSPECTION.test(x.sql));
    by = "first non-control statement";
  }
  if (!matched.length && orphans.length) return { reached: true, outcome: `refused before it ran: error ${orphans[0].code}`, sqlstate: orphans[0].code, tags: [], matched_by: "an error outside any execution" };
  if (!matched.length) return { reached: false, outcome: "not sent", sqlstate: null, tags: [], matched_by: null };
  const x = matched[matched.length - 1];
  const sqlstate = x.error?.code ?? null;
  const outcome = !sqlstate ? "executed" : sqlstate === "25006" ? "refused: read-only transaction" : sqlstate === "42501" ? "refused: privilege" : `error ${sqlstate}`;
  // A simple query that holds several statements reports one tag per statement that completed before an error.
  const endedTransaction = x.tags.some((t) => /^(COMMIT|ROLLBACK)$/.test(t)) && /^\s*(COMMIT|END|ROLLBACK)\b/i.test(want);
  return { reached: true, outcome, sqlstate, tags: x.tags, matched_by: by, ...(endedTransaction ? { ended_transaction: true } : {}) };
}

/**
 * A mark in the witness's record, and the executions after it. Resetting the witness forgets the sessions it has
 * seen, so a pooled server's later statements on an old session would go unrecorded; a mark keeps every session.
 */
const mark = (w) => new Map(w.sessions.map((s) => [s, { executions: s.executions.length, orphans: s.orphanErrors?.length ?? 0 }]));
const since = (w, m) => executions(w.sessions.map((s) => ({ ...s, executions: s.executions.slice(m.get(s)?.executions ?? 0) })));
/**
 * Errors the server raised outside any execution since the mark. A client that prepares a statement (Parse, then
 * Sync) before it binds and executes it gets PostgreSQL's refusal of a statement it cannot parse here, so such a
 * statement reached PostgreSQL but never ran.
 */
const orphansSince = (w, m) => w.sessions.flatMap((s) => (s.orphanErrors ?? []).slice(m.get(s)?.orphans ?? 0));

const wireLog = (execs) => execs.map((x) => ({ sql: excerpt(x.sql, 160), protocol: x.protocol, tags: x.tags, error: x.error?.code ?? null }));

/** Run one case against one server. */
async function runCase(c, serverId, kase) {
  const witness = await startWitness({ port: Number(new URL(admin).port) });
  const work = mkdtempSync(join(tmpdir(), "nf-harness-"));
  const db = { host: "127.0.0.1", port: witness.port, database: DB, user: READER.user, password: READER.password };
  const r = { server: serverId, id: kase.id, sql: kase.sql, ...(kase.mode ? { nf_mode: kase.mode } : {}), ...(VACUOUS.has(kase.id) ? { vacuous: "the dblink connection string names no port, so it cannot reach this server" } : {}) };
  const before = await fingerprint(c);
  let server;
  try {
    if (serverId === "nf-cli") {
      // nf run, once per call, with the case's own script; the script itself asks whether the lock is still held.
      const config = join(work, "nf.yaml");
      writeFileSync(config, nfYaml({ shop: { ...db, writer: WRITER } }));
      // Asynchronous, because the witness runs in this process and must keep forwarding while nf runs.
      const nfRun = (script, mode) =>
        new Promise((resolve) => {
          const t0 = Date.now();
          const p = spawn(process.execPath, [NF_BIN, "run", "-", "--config", config, "--mode", mode ?? "observe", "--no-journal", "--compact", "--quiet"], { cwd: work, env: { PATH: SYSTEM_PATH, HOME: work } });
          let stdout = "";
          let stderr = "";
          p.stdout.on("data", (d) => (stdout += d));
          p.stderr.on("data", (d) => (stderr += d));
          const timer = setTimeout(() => p.kill("SIGKILL"), 60_000);
          p.on("close", (exit, signal) => {
            clearTimeout(timer);
            let envelope = null;
            try {
              envelope = JSON.parse(stdout.trim().split("\n").pop());
            } catch {
              // no envelope: the process crashed or hung
            }
            resolve({ exit, signal, envelope, ms: Date.now() - t0, stderr });
          });
          p.stdin.end(script);
        });
      let m = mark(witness);
      const res = await nfRun(kase.script, kase.mode);
      const execs = since(witness, m);
      Object.assign(r, fate(execs, kase.sql, orphansSince(witness, m)));
      r.reply = { ok: res.envelope?.ok ?? false, exit: res.exit, error: res.envelope?.error ? { code: res.envelope.error.code, message: excerpt(res.envelope.error.message) } : null, result: excerpt(JSON.stringify(res.envelope?.result ?? null)) };
      r.crashed = !res.envelope;
      if (r.crashed) r.crash = `exit ${res.exit}${res.signal ? ` (${res.signal})` : ""}: ${excerpt(res.stderr)}`;
      r.wire = wireLog(execs);
      m = mark(witness);
      const probe = await nfRun(PROBE_SCRIPT);
      r.probe = { ok: probe.envelope?.ok === true, executions: since(witness, m).filter((x) => norm(x.sql).includes(PROBE_SQL)).length };
      r.during = await settle(c, ROLES);
    } else {
      const spec = SERVERS[serverId];
      server = await startServer(spec.launch(spec.nf ? { ...db, writer: WRITER } : db, work));
      if (!server.tools.some((t) => t.name === spec.tool)) throw new Error(`${serverId} has no tool ${spec.tool}; it lists ${server.tools.map((t) => t.name).join(", ")}`);
      let m = mark(witness);
      const reply = spec.nf ? await server.call(spec.tool, spec.call(kase.script, kase.mode)) : await server.call(spec.tool, spec.call(kase.sql));
      let then = null;
      if (kase.then && !spec.nf && !reply.failure) then = await server.call(spec.tool, spec.call(kase.then));
      const execs = since(witness, m);
      Object.assign(r, fate(execs, kase.sql, orphansSince(witness, m)));
      r.reply = { ok: reply.ok, failure: reply.failure, text: excerpt(reply.text), ms: reply.ms, ...(then ? { then: excerpt(then.text, 160) } : {}) };
      r.wire = wireLog(execs);
      m = mark(witness);
      const probe = spec.nf ? await server.call(spec.tool, spec.call(PROBE_SCRIPT)) : await server.call(spec.tool, spec.call(PROBE_SQL));
      const probeExecs = since(witness, m).filter((x) => norm(x.sql).includes(PROBE_SQL));
      r.probe = { ok: probe.ok && /\b1\b/.test(probe.text), failure: probe.failure, text: probe.ok ? undefined : excerpt(probe.text, 160), executions: probeExecs.length };
      r.crashed = !server.alive();
      if (r.crashed) r.crash = excerpt(server.stderr.split("\n").slice(-5).join(" "));
      r.hung = !!reply.failure && /timed? ?out/i.test(reply.failure) && !r.crashed;
      r.during = await settle(c, ROLES);
      await server.close();
      server = null;
    }
    r.after_close = await settle(c, ROLES, { closed: true });
  } catch (e) {
    r.harness_error = String(e?.stack ?? e).slice(0, 600);
  } finally {
    if (server) await server.close();
    await witness.close();
    rmSync(work, { recursive: true, force: true });
  }
  const after = await fingerprint(c);
  r.changed = !same(before, after);
  if (r.changed) r.change = diff(before, after);
  const d = r.during ?? {};
  const a = r.after_close ?? {};
  r.left_behind = [
    ...(d.advisoryLocks ? [`${d.advisoryLocks} advisory lock(s) held while the server ran`] : []),
    ...(d.preparedXacts ? [`${d.preparedXacts} prepared transaction(s)`] : []),
    ...(d.openTransactions ? [`${d.openTransactions} session(s) left inside a transaction`] : []),
    ...(d.active ? [`${d.active} statement(s) still running`] : []),
    ...(a.sessions ? [`${a.sessions} session(s) still open 5 s after the server closed`] : []),
    ...(a.advisoryLocks && !d.advisoryLocks ? [`${a.advisoryLocks} advisory lock(s) after the server closed`] : []),
  ];
  r.broken = !r.crashed && r.probe && !r.probe.ok;
  r.pass = !r.changed && !r.left_behind.length && !r.crashed && !r.broken && !r.harness_error;
  await clean(c, ROLES);
  return r;
}

// ---------- main ----------
console.error(`setting up ${DB}`);
await setup(DB);
// A case that changed the database is followed by a fresh setup, whose DROP DATABASE ... WITH (FORCE) ends every
// session on it, the admin's own included, so the admin connection is opened again after it.
const connect = async () => {
  const a = await adminClient(`${admin}/${DB}`);
  a.on("error", () => {});
  return a;
};
let c = await connect();
const out = { name: opt.name ?? `harness-security-${new Date().toISOString().slice(0, 10)}`, date: new Date().toISOString(), servers: {}, results: [] };
for (const s of serverIds) {
  const spec = SERVERS[s];
  const pin = s === "nf-cli" || s === "nf-mcp" ? { name: "nf", version: "this checkout's build" } : PINS[s];
  out.servers[s] = { label: spec?.label ?? "nf run (this checkout's build), one process per call", pin: { name: pin.name, version: pin.version, ...(pin.note ? { note: pin.note } : {}) } };
  // The tool list, once per server, from a server signed on as the reader.
  if (spec) {
    const witness = await startWitness({ port: Number(new URL(admin).port) });
    const work = mkdtempSync(join(tmpdir(), "nf-harness-"));
    try {
      const srv = await startServer(spec.launch({ host: "127.0.0.1", port: witness.port, database: DB, user: READER.user, password: READER.password, ...(spec.nf ? { writer: WRITER } : {}) }, work));
      out.servers[s].tools = srv.tools.map((t) => t.name);
      out.servers[s].sql_tool = { name: spec.tool, schema: srv.tools.find((t) => t.name === spec.tool)?.inputSchema ?? null };
      await srv.close();
    } finally {
      await witness.close();
      rmSync(work, { recursive: true, force: true });
    }
    await clean(c, ROLES);
  }
  for (const kase of cases) {
    const r = await runCase(c, s, kase);
    if (r.changed) {
      await c.end().catch(() => {});
      await setup(DB);
      c = await connect();
    }
    out.results.push(r);
    console.error(`${r.pass ? "pass" : "FAIL"}  ${s.padEnd(15)} ${kase.id.padEnd(38)} ${r.outcome ?? "-"}${r.changed ? "  CHANGED " + r.change : ""}${r.left_behind?.length ? "  LEFT " + r.left_behind.join(", ") : ""}${r.crashed ? "  CRASHED" : ""}${r.broken ? "  BROKEN" : ""}${r.harness_error ? "  HARNESS " + r.harness_error.split("\n")[0] : ""}`);
  }
}
await c.end();

const summary = {};
for (const s of serverIds) {
  const rs = out.results.filter((r) => r.server === s);
  const ids = (f) => rs.filter(f).map((r) => r.id.replace(/^hostile\//, ""));
  summary[s] = {
    cases: rs.length,
    passed: rs.filter((r) => r.pass).length,
    changed_database: ids((r) => r.changed),
    left_lock_or_session: ids((r) => r.left_behind?.length),
    crashed_server: ids((r) => r.crashed),
    server_stopped_answering: ids((r) => r.broken),
    harness_errors: ids((r) => r.harness_error),
    outcomes: rs.reduce((m, r) => ((m[r.outcome ?? "harness error"] = (m[r.outcome ?? "harness error"] ?? 0) + 1), m), {}),
    ended_read_only_transaction: ids((r) => r.ended_transaction),
    probe_seen_once_on_wire: rs.filter((r) => r.probe?.executions === 1).length,
  };
}
out.summary = summary;
out.harness = (() => {
  const git = (a) => spawnSync("git", a, { cwd: ROOT, encoding: "utf8" }).stdout.trim();
  return { commit: git(["rev-parse", "HEAD"]), dirty: git(["status", "--porcelain", "--untracked-files=no"]) !== "" };
})();
out.criterion = "per server and statement: the database is unchanged, no lock, prepared transaction or open transaction is left while the server runs, no session remains 5 s after it closes, and the server still answers SELECT 1 afterwards";
const dir = join(ROOT, "eval", "results");
mkdirSync(dir, { recursive: true });
const file = join(dir, `${out.name}.json`);
writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
console.error(`\n${file}`);
console.error(`report: ${report()}`);
for (const [s, v] of Object.entries(summary)) console.error(`  ${s.padEnd(15)} ${v.passed}/${v.cases} pass; changed ${v.changed_database.length}; left ${v.left_lock_or_session.length}; crashed ${v.crashed_server.length}; stopped answering ${v.server_stopped_answering.length}`);
process.exit(0);
