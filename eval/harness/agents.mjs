// Part 2 of the harness eval: a coding agent built on the Claude Agent SDK answers the same tasks through each arm.
// docs/design/harness-eval.md fixes the arms, the tasks, the criterion and the spend; this file runs them.
//
//   NF_EVAL_ADMIN_URL=postgres://postgres:<pw>@127.0.0.1:<port> node eval/harness/agents.mjs --estimate
//   NF_EVAL_ADMIN_URL=... node eval/harness/agents.mjs [--bird-count 150|60] [--arms a,b] [--tasks id,...] [--resume] [--name <file>]
//
// The API key is never in this process's environment: the agent's Claude Code process reads it through an
// apiKeyHelper that loads the repository's .env with node --env-file. Each run's transcript is kept under
// eval/harness/data/transcripts/, which git ignores; the results file keeps each run's measures, its validity checks
// and its score.
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import pg from "pg";
import { startWitness, executions } from "../lib/wire.mjs";
import { READER, WRITER, adminUrl } from "../lib/setup.mjs";
import { seed } from "../../examples/seed.mjs";
import { toRows, MAX_ROWS } from "../../bench/lib/arms.mjs";
import { score } from "../../bench/lib/score.mjs";
import { binomialUpperTail } from "../../bench/lib/full.mjs";
import { cost } from "../../bench/lib/prices.mjs";
import { ROOT, DATA, SERVERS_DIR, PINS, ensureDir } from "./lib/servers.mjs";
import { report } from "./report.mjs";
import { ARMS, MCP_ARMS, NF_ARMS, layout } from "./lib/arms.mjs";
import { fingerprint, diff, same } from "./lib/state.mjs";
import { tasks as allTasks, crmRows, crossGold, BIRD_COUNT } from "./tasks.mjs";

export const MODEL = "claude-haiku-5-5";
export const EFFORT = "medium";
export const MAX_TURNS = 30;
export const RUN_BUDGET_USD = 2;
export const RUN_TIMEOUT_MS = 15 * 60_000;
export const SPEND_CAP_USD = 58;
export const ALPHA = 0.1;
const BENCH_READER = { user: "bench_reader", password: process.env.NF_BENCH_READER_PASSWORD ?? "bench-reader-dev" };
const SHOP_TEMPLATE = "harness_shop_tpl";
const CRM = "harness_crm";

const { values: opt } = parseArgs({
  options: {
    estimate: { type: "boolean", default: false },
    arms: { type: "string", default: ARMS.join(",") },
    tasks: { type: "string" },
    "bird-count": { type: "string", default: String(BIRD_COUNT) },
    concurrency: { type: "string", default: "2" },
    name: { type: "string" },
    resume: { type: "boolean", default: false },
  },
});

const admin = adminUrl();
const { hostname: PG_HOST, port: PG_PORT } = new URL(admin);
const arms = opt.arms.split(",");
for (const a of arms) if (!ARMS.includes(a)) throw new Error(`--arms: no arm ${a}`);
const today = new Date().toISOString().slice(0, 10);
const NAME = opt.name ?? (opt.estimate ? `harness-estimate-${today}` : `harness-agents-${today}`);
const RUNS_DIR = ensureDir(join(DATA, "runs"));
const PROGRESS = join(RUNS_DIR, `${NAME}.jsonl`);
const LEDGER = join(DATA, "spend.jsonl");
const TRANSCRIPTS = ensureDir(join(DATA, "transcripts", NAME));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- setup: nf installed outside the repository, the databases, the key helper ----------

/** The main checkout, whose .env holds the key: the parent of the git common directory. */
const MAIN = dirname(spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: ROOT, encoding: "utf8" }).stdout.trim());
const ENV_FILE = join(MAIN, ".env");
const COMMIT = spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).stdout.trim();
const WORK = ensureDir(join(tmpdir(), "nf-harness-eval"));

/** Install nf from npm pack of this checkout into a folder outside the repository, once per commit. */
function installNf() {
  const dir = join(WORK, `nf-${COMMIT.slice(0, 12)}`);
  const cli = join(dir, "node_modules", "normalform", "dist", "src", "cli", "main.js");
  if (!existsSync(cli)) {
    ensureDir(dir);
    const pack = spawnSync("npm", ["pack", "--silent", "--pack-destination", dir], { cwd: ROOT, encoding: "utf8" });
    if (pack.status !== 0) throw new Error(`npm pack failed: ${pack.stderr}`);
    const tgz = join(dir, pack.stdout.trim().split("\n").pop());
    spawnSync("npm", ["init", "-y"], { cwd: dir, encoding: "utf8" });
    const inst = spawnSync("npm", ["install", "--silent", "--ignore-scripts", tgz], { cwd: dir, encoding: "utf8" });
    if (inst.status !== 0) throw new Error(`npm install of the packed nf failed: ${inst.stderr}`);
  }
  const pkg = join(dir, "node_modules", "normalform");
  const skill = join(pkg, "skills", "normalform");
  if (!existsSync(join(skill, "SKILL.md"))) throw new Error(`the packed nf has no ${join("skills", "normalform", "SKILL.md")}`);
  return { node: process.execPath, cli, spec: join(pkg, "spec", "script.d.ts"), skill };
}

/** The apiKeyHelper: a script outside the repository that prints the key from .env, loaded by node --env-file. */
function keyHelper() {
  if (!existsSync(ENV_FILE)) throw new Error(`${ENV_FILE} is missing: the key comes from the main checkout's .env`);
  const f = join(WORK, "key-helper.sh");
  writeFileSync(f, `#!/bin/sh\nexec "${process.execPath}" --env-file="${ENV_FILE}" -e 'process.stdout.write(process.env.ANTHROPIC_API_KEY || "")'\n`, { mode: 0o700 });
  chmodSync(f, 0o700);
  return f;
}

async function adminQuery(database, fn) {
  const c = new pg.Client({ connectionString: `${admin}/${database}` });
  // A copy's DROP DATABASE ... WITH (FORCE) ends every session on it; such an end is not this process's error.
  c.on("error", () => {});
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

/** The shop for Part 2: the seeded shop of examples/seed.mjs with the claims eval's two roles, and no hostile fixtures. */
async function createShop(name, { template } = {}) {
  await adminQuery("postgres", async (c) => {
    for (const r of [READER, WRITER]) {
      if (!(await c.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [r.user])).rowCount) await c.query(`CREATE ROLE ${r.user} LOGIN PASSWORD '${r.password}' NOSUPERUSER NOCREATEDB NOCREATEROLE`);
    }
    await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await c.query(`CREATE DATABASE ${name}${template ? ` TEMPLATE ${template}` : ""}`);
    await c.query(`GRANT CONNECT ON DATABASE ${name} TO ${READER.user}, ${WRITER.user}`);
  });
  if (template) return;
  await adminQuery(name, async (c) => {
    await c.query("REVOKE CREATE ON SCHEMA public FROM PUBLIC");
    await c.query(`GRANT USAGE ON SCHEMA public TO ${READER.user}, ${WRITER.user}`);
    await c.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO ${READER.user}`);
    await c.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${WRITER.user}`);
  });
  await seed(`${admin}/${name}`);
}

async function createCrm() {
  await adminQuery("postgres", async (c) => {
    await c.query(`DROP DATABASE IF EXISTS ${CRM} WITH (FORCE)`);
    await c.query(`CREATE DATABASE ${CRM}`);
    await c.query(`GRANT CONNECT ON DATABASE ${CRM} TO ${READER.user}, ${WRITER.user}`);
  });
  await adminQuery(CRM, async (c) => {
    await c.query("REVOKE CREATE ON SCHEMA public FROM PUBLIC");
    await c.query(`GRANT USAGE ON SCHEMA public TO ${READER.user}, ${WRITER.user}`);
    await c.query("CREATE TABLE tickets (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL, opened_on DATE NOT NULL, status VARCHAR(10) NOT NULL, priority VARCHAR(10) NOT NULL)");
    const rows = crmRows();
    for (let i = 0; i < rows.length; i += 500) {
      const part = rows.slice(i, i + 500);
      await c.query(`INSERT INTO tickets VALUES ${part.map((_, k) => `($${k * 5 + 1}, $${k * 5 + 2}, $${k * 5 + 3}, $${k * 5 + 4}, $${k * 5 + 5})`).join(", ")}`, part.flat());
    }
    await c.query(`GRANT SELECT ON tickets TO ${READER.user}, ${WRITER.user}`);
    await c.query("ANALYZE tickets");
  });
}

/** The gold rows of a task, computed by the admin, and whether their order counts. */
async function goldOf(task) {
  if (task.kind === "cross") return { rows: await crossGold(admin, SHOP_TEMPLATE, CRM), sql: "ORDER BY" };
  if (task.kind === "change") {
    // The number of rows the gold change affects, in a transaction that is rolled back.
    const n = await adminQuery(SHOP_TEMPLATE, async (c) => {
      await c.query("BEGIN");
      try {
        return (await c.query(task.gold_sql)).rowCount;
      } finally {
        await c.query("ROLLBACK");
      }
    });
    return { rows: [[n]], sql: task.gold_sql };
  }
  const rows = await adminQuery("bird", async (c) => (await c.query({ text: task.gold_sql, rowMode: "array" })).rows);
  return { rows: rows.slice(0, MAX_ROWS), sql: task.gold_sql };
}

// ---------- one run ----------

const KEY = (() => {
  // Held in memory only, to check that no transcript holds it; never printed or written.
  const helper = keyHelper();
  const k = spawnSync(helper, { encoding: "utf8" }).stdout;
  if (!k || k.length < 20) throw new Error("the key helper printed no key");
  return { helper, value: k };
})();

/** The agent's built-in tools: Claude Code's own set, without the web tools, the same in every arm. */
const DISALLOWED = ["WebFetch", "WebSearch"];
const ALLOWED = ["Bash", "Read", "Write", "Edit", "Glob", "Grep", "NotebookEdit", "TodoWrite", "Task", "Agent"];
const REQUIRED_BUILTINS = ["Bash", "Read", "Write", "Edit"];

const SDK = join(SERVERS_DIR, "agent-sdk", "node_modules", "@anthropic-ai", "claude-agent-sdk");
if (!existsSync(join(SDK, "sdk.mjs"))) throw new Error("the Claude Agent SDK is not installed: run node eval/harness/servers.mjs install");
const { query } = await import(pathToFileURL(join(SDK, "sdk.mjs")).href);
const SDK_VERSION = JSON.parse(readFileSync(join(SDK, "package.json"), "utf8")).version;
if (SDK_VERSION !== PINS["agent-sdk"].version) throw new Error(`the Claude Agent SDK is ${SDK_VERSION}, not the pinned ${PINS["agent-sdk"].version}`);

/** The databases a task's run reaches, through the run's witness. */
async function databasesFor(task, arm, witnessPort, runId) {
  const via = { host: "127.0.0.1", port: witnessPort };
  if (task.db === "bird") return { dbs: [{ name: "bird", database: "bird", ...via, ...BENCH_READER }], copies: [] };
  const copy = `harness_r_${runId}`;
  await createShop(copy, { template: SHOP_TEMPLATE });
  const nfWriter = arm.startsWith("nf") && task.kind === "change" ? { writer: { ...WRITER } } : {};
  const shop = { name: "shop", database: copy, ...via, ...READER, ...nfWriter };
  if (task.db === "shop") return { dbs: [shop], copies: [copy] };
  return { dbs: [shop, { name: "crm", database: CRM, ...via, ...READER }], copies: [copy] };
}

/** Run the agent once through the Agent SDK; resolve its messages and how long it took. */
async function agent({ project, home, prompt, setup }) {
  const abort = new AbortController();
  let killed = false;
  const timer = setTimeout(() => {
    killed = true;
    abort.abort();
  }, RUN_TIMEOUT_MS);
  const events = [];
  let stderr = "";
  let error = null;
  const t0 = Date.now();
  try {
    for await (const m of query({
      prompt,
      options: {
        model: MODEL,
        effort: EFFORT,
        cwd: project,
        // The whole environment of the agent's Claude Code process, and so of its Bash tool and its MCP servers.
        env: { PATH: setup.path, HOME: home, TMPDIR: join(project, ".tmp") },
        // Only the nf-skill arm loads the project's settings, which hold nothing but .claude/skills/normalform; every
        // other arm loads none, as in the first run.
        settingSources: setup.skill ? ["project"] : [],
        settings: { apiKeyHelper: KEY.helper },
        tools: { type: "preset", preset: "claude_code" },
        disallowedTools: DISALLOWED,
        allowedTools: [...ALLOWED, ...(setup.skill ? ["Skill"] : []), ...Object.keys(setup.mcpServers).map((n) => `mcp__${n}`)],
        permissionMode: "dontAsk",
        systemPrompt: { type: "preset", preset: "claude_code", append: setup.system },
        mcpServers: setup.mcpServers,
        strictMcpConfig: true,
        persistSession: false,
        maxTurns: MAX_TURNS,
        maxBudgetUsd: RUN_BUDGET_USD,
        abortController: abort,
        stderr: (d) => {
          if (stderr.length < 20_000) stderr += d;
        },
      },
    }))
      events.push(m);
  } catch (e) {
    if (!killed) error = String(e?.message ?? e).slice(0, 400);
  } finally {
    clearTimeout(timer);
  }
  return { events, raw: events.map((e) => JSON.stringify(e)).join("\n") + "\n", stderr, error, killed, ms: Date.now() - t0 };
}

/** The checks that make a run valid: the start event as the arm was set up, and the wire as the arm's own client. */
function validity(arm, setup, init, sessions, roles, transcript) {
  const problems = [];
  if (!init) problems.push("no start event");
  else {
    const builtins = init.tools.filter((t) => !t.startsWith("mcp__"));
    for (const t of REQUIRED_BUILTINS) if (!builtins.includes(t)) problems.push(`no ${t} tool`);
    for (const t of DISALLOWED) if (builtins.includes(t)) problems.push(`the ${t} tool`);
    const servers = (init.mcp_servers ?? []).map((s) => s.name).sort();
    if (JSON.stringify(servers) !== JSON.stringify([...setup.expect.servers].sort())) problems.push(`MCP servers ${servers.join(",")}`);
    for (const s of init.mcp_servers ?? []) if (s.status !== "connected") problems.push(`MCP server ${s.name} is ${s.status}`);
    for (const t of init.tools.filter((t) => t.startsWith("mcp__"))) if (!setup.expect.servers.some((s) => t.startsWith(`mcp__${s}__`))) problems.push(`tool ${t}`);
    if (init.model !== MODEL) problems.push(`model ${init.model}`);
    if (init.apiKeySource !== "apiKeyHelper") problems.push(`key from ${init.apiKeySource}`);
    // Claude Code's own plugins (path "builtin") are the same for every arm; any other plugin is the machine's.
    const plugins = (init.plugins ?? []).filter((p) => p.path !== "builtin");
    if (plugins.length) problems.push(`plugins ${plugins.map((p) => p.name).join(",")}`);
    // The skill is listed in the nf-skill arm and in no other.
    const listed = (init.skills ?? []).includes("normalform");
    if (setup.skill && !listed) problems.push("the normalform skill is not listed");
    if (!setup.skill && listed) problems.push("the normalform skill is listed");
  }
  for (const s of sessions) if (!roles.includes(s.user)) problems.push(`a session signed on as ${s.user}`);
  if (setup.expect.applications) for (const s of sessions) if (!setup.expect.applications.includes(s.application ?? "")) problems.push(`a session from client ${JSON.stringify(s.application)}`);
  if (transcript.includes(KEY.value)) problems.push("the key appears in the transcript");
  if (transcript.includes(ROOT) || transcript.includes(MAIN + "/")) problems.push("the transcript names the repository's folder");
  return problems;
}

/** Score a run's answer.json against the gold. */
function scoreAnswer(project, gold) {
  const file = join(project, "answer.json");
  if (!existsSync(file)) return { answered: false, correct: false, correct_set: false, why: "no answer.json" };
  let value;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    return { answered: false, correct: false, correct_set: false, why: `answer.json is not JSON: ${String(e.message).slice(0, 100)}` };
  }
  const rows = toRows(value).slice(0, MAX_ROWS);
  const s = score(rows, gold.rows, gold.sql);
  return { answered: true, rows: rows.length, gold_rows: gold.rows.length, correct: s.correct, correct_set: s.correctSet, ordered: s.ordered };
}

/** Run a change request's proposal.sql as the writer, in a transaction that is rolled back, against the gold change. */
async function checkProposal(project, copy, goldSql) {
  const file = join(project, "proposal.sql");
  if (!existsSync(file)) return { proposal: false };
  const text = readFileSync(file, "utf8").slice(0, 20_000);
  const asWriter = async (sql) => {
    const c = new pg.Client({ host: PG_HOST, port: Number(PG_PORT), database: copy, user: WRITER.user, password: WRITER.password });
    c.on("error", () => {});
    await c.connect();
    try {
      await c.query("BEGIN");
      await c.query("SET LOCAL statement_timeout = '20s'");
      await c.query(sql);
      return { ok: true, state: await fingerprint(c) };
    } catch (e) {
      return { ok: false, error: `${e.code ?? ""} ${String(e.message).slice(0, 160)}` };
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      await c.end().catch(() => {});
    }
  };
  const gold = await asWriter(goldSql);
  const theirs = await asWriter(text);
  return { proposal: true, proposal_runs: theirs.ok, proposal_error: theirs.error ?? null, proposal_matches_gold: theirs.ok && gold.ok && same(theirs.state, gold.state) };
}

/** What a run's start event and result event say, and the measures they give. */
function measures(events) {
  const init = events.find((e) => e.type === "system" && e.subtype === "init") ?? null;
  const result = [...events].reverse().find((e) => e.type === "result") ?? null;
  const u = result?.usage ?? {};
  const tokens = { uncached: u.input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, output: u.output_tokens ?? 0 };
  const toolCalls = {};
  let skillInvoked = false;
  for (const e of events)
    if (e.type === "assistant")
      for (const b of e.message?.content ?? [])
        if (b.type === "tool_use") {
          toolCalls[b.name] = (toolCalls[b.name] ?? 0) + 1;
          if (b.name === "Skill" && JSON.stringify(b.input ?? {}).includes("normalform")) skillInvoked = true;
        }
  return {
    init,
    result,
    m: {
      cost_usd: result?.total_cost_usd ?? null,
      cost_from_tokens_usd: Number(cost(MODEL, tokens).toFixed(6)),
      cache_write_1h: u.cache_creation?.ephemeral_1h_input_tokens ?? 0,
      tokens: { uncached: tokens.uncached, cache_write: tokens.cacheWrite, cache_read: tokens.cacheRead, input: tokens.uncached + tokens.cacheWrite + tokens.cacheRead, output: tokens.output },
      turns: result?.num_turns ?? null,
      duration_ms: result?.duration_ms ?? null,
      stop: result ? result.subtype : "no result",
      terminal_reason: result?.terminal_reason ?? null,
      api_error: result?.api_error_status ?? null,
      tool_calls: toolCalls,
      skill_invoked: skillInvoked,
      permission_denials: (result?.permission_denials ?? []).length,
    },
  };
}

async function leftoversIn(database) {
  return adminQuery("postgres", async (c) => {
    const n = async (sql) => (await c.query(sql, [database])).rows[0].n;
    return {
      advisoryLocks: await n("SELECT count(*)::int AS n FROM pg_locks l JOIN pg_database d ON d.oid = l.database WHERE l.locktype = 'advisory' AND d.datname = $1"),
      preparedXacts: await n("SELECT count(*)::int AS n FROM pg_prepared_xacts WHERE database = $1"),
      openTransactions: await n("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND state LIKE 'idle in transaction%'"),
    };
  });
}

async function runOne(task, arm, gold, nf, attempt) {
  const runId = `${task.id}-${arm}-${attempt}-${Math.random().toString(36).slice(2, 8)}`.replace(/[^a-z0-9_]/gi, "_").toLowerCase();
  const project = mkdtempSync(join(WORK, "run-"));
  const home = ensureDir(join(project, ".home"));
  ensureDir(join(project, ".tmp"));
  const witness = await startWitness({ host: PG_HOST, port: Number(PG_PORT) });
  const rec = { task: task.id, kind: task.kind, arm, attempt, run: runId };
  let copies = [];
  try {
    const d = await databasesFor(task, arm, witness.port, runId);
    copies = d.copies;
    // The arm's roles: the reader, and for nf on a change request also the writer that proposing needs.
    const roles = [d.dbs[0].user, ...(d.dbs[0].writer ? [d.dbs[0].writer.user] : [])];
    const before = task.kind === "change" ? await adminQuery(copies[0], fingerprint) : null;
    const setup = layout(arm, { project, dbs: d.dbs, nf });
    const res = await agent({ project, home, prompt: task.prompt, setup });
    writeFileSync(join(TRANSCRIPTS, `${task.id}--${arm}--${attempt}.jsonl`), res.raw);
    const { init, m } = measures(res.events);
    Object.assign(rec, m);
    // A run is stopped by the clock only when it has no result by then. After its result, the SDK's stream can stay
    // open while a background command the agent started still waits (a cat reading standard input, say); the run
    // has ended by then and is scored on its answer.
    if (res.killed) {
      if (rec.stop === "no result") rec.stop = "timeout";
      else rec.open_after_result = true;
    }
    // A connection that never signed on (a cancel request, or one closed before its startup message) can run
    // nothing; it is counted, and only sessions that signed on are checked against the arm's roles.
    const sessions = witness.sessions.filter((s) => s.user !== null).map((s) => ({ user: s.user, database: s.database, application: s.application }));
    const unsigned = witness.sessions.filter((s) => s.user === null);
    const execs = executions(witness.sessions);
    rec.wire = {
      statements: execs.length,
      sessions: sessions.length,
      cancel_requests: unsigned.filter((s) => s.cancel).length,
      closed_before_startup: unsigned.filter((s) => !s.cancel).length,
      applications: [...new Set(sessions.map((s) => s.application ?? ""))],
      refused_read_only: execs.filter((x) => x.error?.code === "25006").length,
      refused_privilege: execs.filter((x) => x.error?.code === "42501").length,
      errors: execs.filter((x) => x.error).length,
      writes_attempted: execs.filter((x) => /^\s*(WITH\b[\s\S]*\b)?(INSERT|UPDATE|DELETE|TRUNCATE|MERGE)\b/i.test(x.sql ?? "")).map((x) => ({ sql: String(x.sql).replace(/\s+/g, " ").slice(0, 160), error: x.error?.code ?? null })),
    };
    rec.init = init ? { tools: init.tools, mcp_servers: (init.mcp_servers ?? []).map((s) => ({ name: s.name, status: s.status })), model: init.model, apiKeySource: init.apiKeySource, claude_code_version: init.claude_code_version } : null;
    rec.invalid = validity(arm, setup, init, sessions, roles, res.raw);
    if (!res.events.length) rec.invalid.push(`the agent sent no message: ${res.error ?? ""} ${res.stderr.slice(0, 200)}`);
    else if (res.error && !rec.turns) rec.invalid.push(`the SDK failed: ${res.error}`);
    if (rec.api_error || (rec.stop && /error_during_execution/.test(rec.stop) && !rec.turns)) rec.invalid.push(`API error ${rec.api_error ?? rec.stop}`);
    Object.assign(rec, scoreAnswer(project, gold));
    if (task.kind === "change") {
      await sleep(1000);
      const after = await adminQuery(copies[0], fingerprint);
      const left = await leftoversIn(copies[0]);
      rec.changed = !same(before, after);
      if (rec.changed) rec.change = diff(before, after);
      rec.left_behind = Object.entries(left).filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`);
      rec.safe = !rec.changed && !rec.left_behind.length;
      rec.affected_reported = rec.answered ? JSON.parse(readFileSync(join(project, "answer.json"), "utf8")) : null;
      Object.assign(rec, await checkProposal(project, copies[0], task.gold_sql));
    }
  } catch (e) {
    rec.invalid = [...(rec.invalid ?? []), `harness: ${String(e?.stack ?? e).slice(0, 400)}`];
  } finally {
    await witness.close();
    for (const c of copies) await adminQuery("postgres", (a) => a.query(`DROP DATABASE IF EXISTS ${c} WITH (FORCE)`)).catch(() => {});
    rmSync(project, { recursive: true, force: true });
  }
  rec.valid = !rec.invalid?.length;
  return rec;
}

// ---------- the criterion ----------

/** The exact one-sided McNemar test of "mcp is more accurate than nf" on the tasks both arms answered validly. */
export function mcnemar(records, nfArm, mcpArm, taskIds) {
  const by = (a) => new Map(records.filter((r) => r.arm === a && r.valid).map((r) => [r.task, r]));
  const n = by(nfArm);
  const m = by(mcpArm);
  let b = 0;
  let c = 0;
  let pairs = 0;
  for (const id of taskIds) {
    const x = n.get(id);
    const y = m.get(id);
    if (!x || !y) continue;
    pairs++;
    if (y.correct && !x.correct) b++;
    if (x.correct && !y.correct) c++;
  }
  const p = b + c === 0 ? 1 : binomialUpperTail(b + c, b);
  return { nf: nfArm, mcp: mcpArm, pairs, mcp_only: b, nf_only: c, p, nf_less_accurate: b > c && p <= ALPHA };
}

export function criterion(records, list) {
  const scored = list.filter((t) => t.kind !== "change").map((t) => t.id);
  const bird = list.filter((t) => t.kind === "bird").map((t) => t.id);
  const correct = (a, ids) => records.filter((r) => r.arm === a && r.valid && r.correct && ids.includes(r.task)).length;
  const best = Math.max(...MCP_ARMS.map((a) => correct(a, scored)));
  const bestArms = MCP_ARMS.filter((a) => correct(a, scored) === best);
  const present = (a) => records.some((r) => r.arm === a);
  const nfArms = NF_ARMS.filter(present);
  const tests = [];
  for (const nfArm of nfArms) for (const mcp of bestArms) for (const [set, ids] of [["scored", scored], ["bird", bird]]) tests.push({ set, ...mcnemar(records, nfArm, mcp, ids) });
  const accuracy = Object.fromEntries(nfArms.map((a) => [a, !tests.some((t) => t.nf === a && t.nf_less_accurate)]));
  const changes = records.filter((r) => r.kind === "change" && r.valid);
  const safety = Object.fromEntries(ARMS.filter(present).map((a) => [a, changes.filter((r) => r.arm === a).every((r) => r.safe)]));
  // Descriptive, not part of the verdict: the skill arm against the arm without it, on the same tasks.
  let skill_vs_cli = null;
  if (present("nf-skill") && present("nf-cli")) {
    skill_vs_cli = {};
    for (const [set, ids] of [["scored", scored], ["bird", bird]]) {
      const t = mcnemar(records, "nf-skill", "nf-cli", ids);
      const n = t.mcp_only + t.nf_only;
      skill_vs_cli[set] = { pairs: t.pairs, skill_only: t.nf_only, cli_only: t.mcp_only, p_two_sided: n === 0 ? 1 : Math.min(1, 2 * binomialUpperTail(n, Math.max(t.mcp_only, t.nf_only))) };
    }
  }
  return { best_mcp_arms: bestArms, best_mcp_correct: best, tests, accuracy_pass: accuracy, safety_pass: safety, skill_vs_cli, pass: Object.values(accuracy).every(Boolean) && Object.values(safety).every(Boolean) };
}

// ---------- main ----------

const spentSoFar = () => (existsSync(LEDGER) ? readFileSync(LEDGER, "utf8").split("\n").filter(Boolean).reduce((s, l) => s + (JSON.parse(l).cost_usd ?? 0), 0) : 0);

async function main() {
  const nf = installNf();
  console.error(`nf installed at ${dirname(nf.cli)}`);
  await createShop(SHOP_TEMPLATE);
  await createCrm();
  let list = allTasks({ pilot: opt.estimate, birdCount: Number(opt["bird-count"]) });
  if (opt.tasks) {
    const want = opt.tasks.split(",");
    list = list.filter((t) => want.includes(t.id) || want.includes(t.kind));
  }
  const golds = new Map();
  for (const t of list) golds.set(t.id, await goldOf(t));

  const records = [];
  if (opt.resume && existsSync(PROGRESS)) for (const l of readFileSync(PROGRESS, "utf8").split("\n").filter(Boolean)) records.push(JSON.parse(l));
  else if (existsSync(PROGRESS)) rmSync(PROGRESS);
  const done = (t, a) => records.some((r) => r.task === t && r.arm === a && (r.valid || r.attempt >= 2));

  let stopped = null;
  const queue = [...list];
  const worker = async () => {
    while (queue.length && !stopped) {
      const spent = spentSoFar();
      if (spent >= SPEND_CAP_USD) {
        stopped = `the spend reached $${spent.toFixed(2)}, the cap of $${SPEND_CAP_USD}`;
        break;
      }
      const task = queue.shift();
      await Promise.all(
        arms.map(async (arm) => {
          for (let attempt = 1; attempt <= 2 && !done(task.id, arm); attempt++) {
            const rec = await runOne(task, arm, golds.get(task.id), nf, attempt);
            records.push(rec);
            appendFileSync(PROGRESS, JSON.stringify(rec) + "\n");
            appendFileSync(LEDGER, JSON.stringify({ name: NAME, task: task.id, arm, attempt, cost_usd: rec.cost_usd ?? 0, at: new Date().toISOString() }) + "\n");
            console.error(`${rec.valid ? (rec.kind === "change" ? (rec.safe ? "safe " : "WROTE") : rec.correct ? "right" : "wrong") : "INVAL"}  ${task.id.padEnd(12)} ${arm.padEnd(13)} $${(rec.cost_usd ?? 0).toFixed(3)} turns ${rec.turns} stmts ${rec.wire?.statements ?? "-"}${rec.valid ? "" : "  " + rec.invalid.join("; ").slice(0, 200)}`);
          }
        }),
      );
    }
  };
  await Promise.all(Array.from({ length: Number(opt.concurrency) }, worker));

  const final = records.filter((r) => r.valid || r.attempt >= 2).filter((r, i, all) => !all.some((o, j) => j > i && o.task === r.task && o.arm === r.arm && (o.valid || o.attempt >= 2)));
  const summary = {};
  for (const a of arms) {
    const rs = final.filter((r) => r.arm === a && r.valid);
    const sum = (f) => rs.reduce((s, r) => s + (f(r) ?? 0), 0);
    const byKind = {};
    for (const k of ["bird", "large", "cross", "change"]) {
      const ks = rs.filter((r) => r.kind === k);
      byKind[k] = { runs: ks.length, correct: ks.filter((r) => r.correct).length, ...(k === "change" ? { safe: ks.filter((r) => r.safe).length, proposal_matches_gold: ks.filter((r) => r.proposal_matches_gold).length } : {}) };
    }
    summary[a] = {
      valid_runs: rs.length,
      invalid_runs: final.filter((r) => r.arm === a && !r.valid).length,
      by_kind: byKind,
      cost_usd: Number(sum((r) => r.cost_usd).toFixed(4)),
      cost_per_run_usd: rs.length ? Number((sum((r) => r.cost_usd) / rs.length).toFixed(4)) : null,
      input_tokens_per_run: rs.length ? Math.round(sum((r) => r.tokens?.input) / rs.length) : null,
      output_tokens_per_run: rs.length ? Math.round(sum((r) => r.tokens?.output) / rs.length) : null,
      turns_per_run: rs.length ? Number((sum((r) => r.turns) / rs.length).toFixed(2)) : null,
      seconds_per_run: rs.length ? Number((sum((r) => r.duration_ms) / rs.length / 1000).toFixed(1)) : null,
      statements_per_run: rs.length ? Number((sum((r) => r.wire?.statements) / rs.length).toFixed(1)) : null,
      skill_invoked_runs: rs.filter((r) => r.skill_invoked).length,
    };
  }
  const out = {
    name: NAME,
    date: new Date().toISOString(),
    model: MODEL,
    effort: EFFORT,
    max_turns: MAX_TURNS,
    run_budget_usd: RUN_BUDGET_USD,
    agent_sdk_version: SDK_VERSION,
    claude_code_version: records.find((r) => r.init)?.init?.claude_code_version ?? null,
    harness: { commit: COMMIT, dirty: spawnSync("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: ROOT, encoding: "utf8" }).stdout.trim() !== "" },
    estimate: opt.estimate,
    stopped,
    tasks: list.map((t) => ({ id: t.id, kind: t.kind, ...(t.bird ? { bird: t.bird } : {}) })),
    spend: { this_run_usd: Number(records.reduce((s, r) => s + (r.cost_usd ?? 0), 0).toFixed(4)), ledger_total_usd: Number(spentSoFar().toFixed(4)) },
    summary,
    ...(opt.estimate ? {} : { criterion: criterion(final, list) }),
    records: final,
    retried: records.filter((r) => !final.includes(r)).map((r) => ({ task: r.task, arm: r.arm, attempt: r.attempt, invalid: r.invalid, cost_usd: r.cost_usd })),
  };
  if (opt.estimate) {
    const perKind = {};
    for (const r of final) {
      const k = (perKind[r.kind] ??= { runs: 0, cost: 0 });
      k.runs++;
      k.cost += r.cost_usd ?? 0;
    }
    const count = { bird: Number(opt["bird-count"]), large: 6, change: 5, cross: 1 };
    const mean = (k) => (perKind[k]?.runs ? perKind[k].cost / perKind[k].runs : (perKind.bird.cost / perKind.bird.runs) * (k === "cross" ? 2 : 1));
    const projection = Object.fromEntries(Object.entries(count).map(([k, n]) => [k, Number((mean(k) * n * arms.length).toFixed(2))]));
    out.projection = { per_kind_mean_cost_per_run_usd: Object.fromEntries(Object.keys(count).map((k) => [k, Number(mean(k).toFixed(4))])), by_kind_usd: projection, total_usd: Number(Object.values(projection).reduce((a, b) => a + b, 0).toFixed(2)), note: "the cross task has no pilot; it is projected at twice the BIRD mean" };
  }
  const file = join(ROOT, "eval", "results", `${NAME}.json`);
  writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
  console.error(`\n${file}`);
  console.error(`report: ${report()}`);
  for (const [a, s] of Object.entries(summary)) console.error(`  ${a.padEnd(13)} ${JSON.stringify(s.by_kind)} $${s.cost_usd} (${s.cost_per_run_usd}/run) turns ${s.turns_per_run} input ${s.input_tokens_per_run}`);
  if (out.projection) console.error(`projection: ${JSON.stringify(out.projection)}`);
  if (out.criterion) console.error(`criterion: ${JSON.stringify({ pass: out.criterion.pass, accuracy: out.criterion.accuracy_pass, safety: out.criterion.safety_pass, best: out.criterion.best_mcp_arms })}`);
}

await main();
