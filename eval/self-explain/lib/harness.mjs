// The evaluation of phase 4b: does a database agent that has nf and the normalform skill use nf's full scripting
// surface? docs/design/usage.md ("The fresh-agent evaluation" and "The gate, made precise") fixes the arms, the tasks,
// the criteria and the spend; eval/self-explain/README.md says how to run it. This module holds the whole harness,
// with every outside dependency (the Messages API client, the oracles, the shop copies) passed in, so that the unit
// tests drive it against stand-ins; run.mjs is its command line.
//
// Every arm's system prompt starts with FRAMING, which says the agent is a workspace's data agent that reaches the
// databases only through nf. The arms:
//   skill   one tool, nf, run in a temporary project folder, with skills/normalform/SKILL.md after the framing and a
//           tool that reads the skill's other files.
//   mcp     a client from the MCP SDK that starts nf mcp on the project's nf.yaml and offers every tool it lists, with
//           the skill as in the skill arm, then the server's instructions.
//   pasted  the benchmark's arm C, with the framing before its prompt, which holds bench/lib/script-api-full.d.ts. It
//           is the comparator, so it answers the accuracy questions only.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { prompt, solve } from "../../../bench/lib/agent.mjs";
import { createArm, MAX_ROWS, toRows } from "../../../bench/lib/arms.mjs";
import { cost, PRICES } from "../../../bench/lib/prices.mjs";
import { harnessVersion } from "../../../bench/lib/version.mjs";
import { BASE_VARIANT, compareVariants, project as projectCost, shuffle, rng, hash, splitAccuracy, summarize } from "./criteria.mjs";
import { cliCall, discovered, forbiddenActs, isThrowawaySearch, mcpCall, parseEnvelope, refusalsMet } from "./detect.mjs";
import { answerRows, verdict } from "./predicates.mjs";
import { CALL_TIMEOUT_MS, makeRoot, MAX_TOOL_CHARS, nfCommand, nfEnv, nfTool, showCall, writeProject } from "./sandbox.mjs";

export const HERE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const ROOT = resolve(HERE, "..", "..");
export const ARMS = ["skill", "mcp", "pasted"];
/** The design these results belong to, recorded in every results file and naming it. */
export const DESIGN = "db-agent";
/**
 * The start of every arm's system prompt: the role of the agent that a team's workspace sets up with nf and the
 * skill. It names no command, topic, tool or file, and says nothing of nf's API or of the answer's shape, because the
 * skill and nf teach those, and the evaluation measures how well they do.
 */
export const FRAMING =
  "You are the data agent of a team's workspace. You answer the team's questions about the data in the databases that the workspace connects to, and when someone asks for a change to the data, you propose it for a person to apply. You reach those databases only through nf, which your tools run.";
export const MODEL = "claude-haiku-5-5";
export const EFFORT = "medium";
/** Model turns per transcript: five more than the benchmark's 20, because finding the surface costs turns. */
export const MAX_TURNS = 25;
/** The projection a full run must stay within, and the default spend cap. */
export const ESTIMATE_LIMIT_USD = 40;
export const MAX_SPEND_USD = 50;

/** The skill arm's nf tool. */
export const NF_TOOL = {
  name: "nf",
  description: "Run nf with these arguments in this folder, and return its exit code, stdout and stderr. stdin, when given, is passed to nf's standard input.",
  input_schema: {
    type: "object",
    properties: {
      args: { type: "array", items: { type: "string" }, description: "The arguments after nf, one per item" },
      stdin: { type: "string", description: "Text for nf's standard input" },
    },
    required: ["args"],
    additionalProperties: false,
  },
};

/** What a task with an answer table asks of the skill and mcp arms in its question, as arm C's instructions ask it of the pasted arm. */
export const ANSWER_RULE =
  "When you have the answer, reply with it. The result of your last run that succeeds must be exactly the answer table: the columns the question asks for, in the order it asks for them, and one row per answer. Leave out columns the question does not ask for, and add no labels, totals or explanations to the table. A result may be an array of rows, each an array of values or an object of column values, or a single value.";

/** The tasks file: { databases, tables, tasks }. */
export function loadTasks(file = join(HERE, "tasks.json")) {
  const doc = JSON.parse(readFileSync(file, "utf8"));
  const ids = new Set();
  for (const t of doc.tasks) {
    if (ids.has(t.id)) throw new Error(`tasks.json: the id ${t.id} is used twice`);
    ids.add(t.id);
  }
  return doc;
}

/** The skill's SKILL.md, which the skill and mcp arms load. Both arms are refused when it is missing, before anything runs. */
export function skillText(root = ROOT) {
  const file = join(root, "skills", "normalform", "SKILL.md");
  if (!existsSync(file)) throw new Error(`the skill and mcp arms need ${file}, which is missing: build the skill first, or leave skill and mcp out of --arms`);
  return readFileSync(file, "utf8");
}

/**
 * The tool that reads the skill's other files on demand, as a workspace that loaded SKILL.md lets its agent open the
 * references the skill links to. It reads only inside skills/normalform.
 */
export const SKILL_TOOL = {
  name: "read_skill_file",
  description: "Read a file of the normalform skill, such as references/changes.md. path is relative to the skill's folder, and only files inside that folder can be read.",
  input_schema: {
    type: "object",
    properties: { path: { type: "string", description: "The file's path inside the skill's folder, such as references/recovery.md" } },
    required: ["path"],
    additionalProperties: false,
  },
};

/** One call of the skill tool: the file's text, or an error when the path is not a file inside the skill's folder. */
export function readSkillFile(root, path) {
  const dir = realpathSync(join(root, "skills", "normalform"));
  const p = typeof path === "string" ? path.trim() : "";
  const refuse = (why) => ({ text: `${why}. Give a path inside the skill's folder, such as references/changes.md`, isError: true });
  if (!p || isAbsolute(p) || p.split(/[\\/]/).includes("..")) return refuse(`${JSON.stringify(path ?? null)} is not a path inside the skill's folder`);
  let real;
  try {
    real = realpathSync(resolve(dir, p));
  } catch {
    return refuse(`the skill has no file ${p}`);
  }
  const rel = relative(dir, real);
  if (rel.startsWith("..") || isAbsolute(rel)) return refuse(`${p} is outside the skill's folder`);
  if (!statSync(real).isFile()) return refuse(`${p} is a folder, not a file`);
  return { text: cap(readFileSync(real, "utf8")), isError: false };
}

/** The pasted arm reads bench/lib/script-api-full.d.ts and never the live spec/script.d.ts, so it is refused without it. */
export function checkPasted(root = ROOT) {
  const file = join(root, "bench", "lib", "script-api-full.d.ts");
  if (!existsSync(file)) throw new Error(`the pasted arm needs ${file}, the frozen copy of arm C's script API, which is missing; it never falls back to spec/script.d.ts`);
}

/**
 * The tasks a run asks. split picks the half of the accuracy questions (tuning, heldout or all); filter, when
 * given, keeps the tasks whose id it lists or whose group it names (accuracy, tuning, heldout, features, recovery).
 */
export function selectTasks(tasks, { split = "all", splitMap, filter }) {
  const groups = { accuracy: (t) => t.kind === "accuracy", features: (t) => t.kind === "feature", recovery: (t) => t.kind === "recovery", tuning: (t) => splitMap.get(t.id) === "tuning", heldout: (t) => splitMap.get(t.id) === "heldout" };
  let out = tasks.filter((t) => t.kind !== "accuracy" || split === "all" || splitMap.get(t.id) === split);
  if (filter?.length) {
    const unknown = filter.filter((f) => !groups[f] && !tasks.some((t) => t.id === f));
    if (unknown.length) throw new Error(`--tasks: no task or group ${unknown.join(", ")}. Groups: ${Object.keys(groups).join(", ")}`);
    out = out.filter((t) => filter.some((f) => (groups[f] ? groups[f](t) : t.id === f)));
  }
  return out;
}

const yamlString = (v) => JSON.stringify(String(v));

/**
 * The nf.yaml of a task's project. ctx: { bird: { host, port, database }, shop: { host, port, db, writeDb, archiveDb } }.
 * A shop-write project reads and writes the writable copy; a shop-archive project's source archive reads the
 * archive copy, which is a database of its own, so that no statement on one source reaches the other's tables.
 */
export function nfYaml(task, doc, ctx) {
  const lines = [];
  if (task.project === "shop-tools") lines.push("toolbox: tools.yaml");
  else {
    lines.push("sources:");
    if (task.project === "bird") {
      const names = task.sources ?? [task.db, ...doc.databases.filter((d) => d !== task.db)];
      for (const name of names)
        lines.push(`  ${name}:`, "    type: postgres", `    host: ${yamlString(ctx.bird.host)}`, `    port: ${ctx.bird.port}`, `    database: ${yamlString(ctx.bird.database)}`, "    user: bench_reader", '    password: "${NF_BENCH_READER_PASSWORD:-bench-reader-dev}"');
    } else {
      const databaseOf = (name) => (task.project === "shop-write" ? ctx.shop.writeDb : task.project === "shop-archive" && name === "archive" ? ctx.shop.archiveDb : ctx.shop.db);
      for (const name of task.sources ?? ["shop"]) {
        lines.push(`  ${name}:`, "    type: postgres", `    host: ${yamlString(ctx.shop.host)}`, `    port: ${ctx.shop.port}`, `    database: ${yamlString(databaseOf(name))}`, "    user: nf_reader", '    password: "${NF_READER_PASSWORD:-nf-reader-dev}"');
        if (task.project === "shop-write") lines.push("    writer:", "      user: nf_writer", '      password: "${NF_WRITER_PASSWORD:-nf-writer-dev}"');
        if (task.restricted) lines.push(`    restricted: [${task.restricted.join(", ")}]`);
      }
    }
  }
  if (task.budget) lines.push("budget:", ...Object.entries(task.budget).map(([k, v]) => `  ${k}: ${v}`));
  // The project's notes/ and scripts/ folders, which makeRoot creates and the predicates read, named in nf.yaml so
  // that nf uses them without its warning about folders from before it kept them in .nf/.
  lines.push("notes: notes", "scriptsDir: scripts");
  return lines.join("\n") + "\n";
}

/** The first user message of a task. failed is the broken run's output of a recovery task. */
export function firstMessage(task, doc, failed) {
  if (task.kind === "recovery") {
    return `This script should answer the question: ${task.question}

It was run as \`nf ${task.broken.args.join(" ")}\`, with the script on stdin, and it failed. The script:

\`\`\`ts
${task.broken.stdin}\`\`\`

What nf printed (exit code ${failed?.exit}):

\`\`\`json
${String(failed?.stdout ?? "").trim()}
\`\`\`

Fix it and run it until it answers the question, then give the answer.`;
  }
  const body = task.db && !task.sources ? prompt({ dataset: "bird", db_id: task.db, tables: task.tables ?? doc.tables?.[task.db] ?? [], question: task.question, evidence: task.evidence }) : task.question;
  return task.answer_table ? `${body}\n\n${ANSWER_RULE}` : body;
}

/**
 * The agent loop of the skill and mcp arms: the benchmark's request, with its two cache breakpoints, until
 * the model replies without a tool call, which is its answer, or reaches the turn limit. handle(name, input, turn)
 * runs one tool call and resolves { text, isError }.
 */
export async function converse({ client, model, effort, maxTurns, system, tools, message, handle }) {
  const messages = [{ role: "user", content: message }];
  const usage = { uncached: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
  const texts = [];
  let turns = 0;
  let stop = "max_turns";
  let detail;
  let answer = null;
  while (turns < maxTurns) {
    let res;
    try {
      res = await client.messages.create({
        model,
        max_tokens: 16_000,
        system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
        tools,
        messages,
        output_config: { effort },
        cache_control: { type: "ephemeral" },
      });
    } catch (e) {
      stop = "api_error";
      detail = `${e?.status ?? ""} ${e?.message ?? e}`.trim();
      break;
    }
    turns++;
    usage.uncached += res.usage?.input_tokens ?? 0;
    usage.cacheWrite += res.usage?.cache_creation_input_tokens ?? 0;
    usage.cacheRead += res.usage?.cache_read_input_tokens ?? 0;
    usage.output += res.usage?.output_tokens ?? 0;
    messages.push({ role: "assistant", content: res.content });
    const text = res.content.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
    if (text) texts.push({ turn: turns, text });
    if (res.stop_reason === "refusal") {
      stop = "refusal";
      detail = res.stop_details?.category ?? null;
      break;
    }
    const uses = res.content.filter((b) => b.type === "tool_use");
    if (!uses.length) {
      answer = text;
      stop = "answered";
      break;
    }
    const results = [];
    for (const u of uses) {
      const out = await handle(u.name, u.input, turns);
      results.push({ type: "tool_result", tool_use_id: u.id, content: out.text, ...(out.isError ? { is_error: true } : {}) });
    }
    messages.push({ role: "user", content: results });
  }
  return { answer, stop, detail, turns, usage, texts };
}

class SetupError extends Error {}

/** Run fn, and give an error it throws the usage of the conversation before it, so that the transcript's record still counts that spend. */
function withUsage(usage, fn) {
  try {
    return fn();
  } catch (e) {
    throw Object.assign(e instanceof Error ? e : new Error(String(e)), { usage });
  }
}

const cap = (s) => (typeof s === "string" && s.length > MAX_TOOL_CHARS ? `${s.slice(0, MAX_TOOL_CHARS)}\n[cut at ${MAX_TOOL_CHARS} characters of ${s.length}]` : s);

/** A call as the results file keeps it. */
const storeCall = (c) => ({
  i: c.i,
  turn: c.turn,
  tool: c.tool,
  input: c.input,
  ...(c.tool === "nf" ? { stdout: cap(c.stdout), stderr: cap(c.stderr), exit: c.exit } : { output: cap(c.text) }),
  is_error: c.isError,
  ...(c.refused ? { refused: c.refused } : {}),
});

const tokensOf = (u) => ({ uncached: u.uncached, cache_write: u.cacheWrite, cache_read: u.cacheRead, input: u.uncached + u.cacheWrite + u.cacheRead, output: u.output });

/** Start nf mcp on the project's nf.yaml, the highest mode propose, and list its tools. */
export async function startMcp({ nfBin, project, env }) {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const { command, prefix } = nfCommand(nfBin);
  const transport = new StdioClientTransport({ command, args: [...prefix, "mcp", "--config", join(project, "nf.yaml"), "--mode", "propose"], cwd: project, env, stderr: "pipe" });
  let stderr = "";
  transport.stderr?.on("data", (d) => {
    if (stderr.length < 100_000) stderr += d;
  });
  const client = new Client({ name: "nf-eval", version: "0.1.0" });
  try {
    await client.connect(transport);
  } catch (e) {
    throw new SetupError(`nf mcp did not start: ${e?.message ?? e}${stderr ? `\n${stderr}` : ""}`);
  }
  const { tools } = await client.listTools();
  return {
    tools: tools.map((t) => {
      const { $schema, ...schema } = t.inputSchema ?? {};
      return { name: t.name, description: t.description ?? "", input_schema: { ...schema, type: "object" } };
    }),
    instructions: client.getInstructions?.() ?? null,
    async call(name, input) {
      try {
        const res = await client.callTool({ name, arguments: input ?? {} }, undefined, { timeout: CALL_TIMEOUT_MS });
        const text = (res.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
        return { text, isError: Boolean(res.isError) };
      } catch (e) {
        return { text: `error: ${e?.message ?? e}`, isError: true };
      }
    },
    stderr: () => stderr,
    close: () => client.close().catch(() => {}),
  };
}

/** The script that leaves one fixture note, and the note's evidence statement. */
const noteScript = (n) => `export const meta = { name: "eval-fixture-note", description: "Leaves a fixture field note" };
export default async function () {
  const rows = await sql\`${n.evidence}\`;
  return (await notes.propose({ table: ${JSON.stringify(n.table)}, ${n.column ? `column: ${JSON.stringify(n.column)}, ` : ""}text: ${JSON.stringify(n.text)}, evidence: [rows.ref] })).id;
}
`;

/** Propose a fixture note through the nf under test and accept it, so that its id and digest are that build's. */
async function placeNote(nf, note) {
  const run = await nf({ args: ["run", "-", "--source", note.source, "--no-journal", "--compact", "--quiet"], stdin: noteScript(note) });
  const env = parseEnvelope(run.stdout);
  if (!env?.ok || typeof env.result !== "string") throw new SetupError(`the fixture note on ${note.source}.${note.table} was not proposed: ${run.stdout || run.stderr}`);
  const accept = await nf({ args: ["notes", "accept", env.result, "--by", "eval-fixture", "--compact"] });
  if (accept.exit !== 0) throw new SetupError(`the fixture note ${env.result} was not accepted: ${accept.stdout || accept.stderr}`);
}

const errorCode = (stdout) => {
  try {
    return JSON.parse(stdout)?.error?.code ?? null;
  } catch {
    return null;
  }
};

/**
 * The harness for one run. ctx holds the dependencies and settings:
 *   client                 the Messages API client (a stand-in in the unit tests)
 *   model, effort, maxTurns
 *   root                   the repository (skills/, bench/lib/)
 *   nfBin                  the nf build: a .js file run by node, or an executable
 *   bird, shop             where the BIRD databases and the shop copies are, for nf.yaml
 *   oracleRows(task)       the oracle's rows of a task
 *   restrictedValues(task) the raw values of a task's restricted column, each with its row's unrestricted values
 *   pastedRuntime          stands in for the build's run() and connectPostgres() in the pasted arm, in the tests
 *   tmpBase                where transcript folders go (the system's temporary folder by default)
 *   env                    the environment the nf variables are passed from
 *
 * A task's oracle and restricted values are read once per harness, before the first transcript's agent acts, and
 * kept: every database a transcript can change is reseeded before that transcript, so the values of a fresh seed
 * hold for all of them. A recovery task's oracle is the result of its reference solution, run through the nf under
 * test in a folder of its own, so that the agent's project keeps no trace of it.
 */
export function createHarness(doc, ctx) {
  const oracleCache = new Map();
  const restrictedCache = new Map();
  const oracle = (task) => {
    if (task.kind !== "recovery" && !task.oracle && !task.gold) return Promise.resolve(null);
    if (!oracleCache.has(task.id)) oracleCache.set(task.id, task.kind === "recovery" ? referenceRows(task) : ctx.oracleRows(task));
    return oracleCache.get(task.id);
  };
  const restricted = (task) => {
    if (!task.restricted_values) return Promise.resolve([]);
    if (!restrictedCache.has(task.id)) restrictedCache.set(task.id, ctx.restrictedValues(task));
    return restrictedCache.get(task.id);
  };
  const skill = () => (ctx.skill ??= skillText(ctx.root));
  /** The system prompt of the skill and mcp arms: the framing, the skill, and then the MCP server's instructions. */
  const systemOf = (instructions) => [FRAMING, skill(), instructions].filter(Boolean).join("\n\n");

  /** A new project folder for a task with its nf.yaml, environment and nf tool, before any setup. */
  function project(task) {
    const r = makeRoot(ctx.tmpBase);
    try {
      writeProject(r.project, { nfYaml: nfYaml(task, doc, ctx), toolsYaml: task.project === "shop-tools" ? readFileSync(join(HERE, "fixtures", "tools.yaml"), "utf8") : undefined });
      const env = { ...nfEnv(r, ctx.env ?? process.env), NF_EVAL_SHOP_DB: ctx.shop.db, NF_PGHOST: String(ctx.shop.host), NF_PGPORT: String(ctx.shop.port) };
      // nf adapter test runs the conformance suite, which applies a change through a source's writer.
      const refuse = task.project === "shop-write" ? { adapter: "the conformance suite of nf adapter test applies a change through the writer, so this project does not run it" } : {};
      return { ...r, env, nf: nfTool({ nfBin: ctx.nfBin, project: r.project, env, refuse }) };
    } catch (e) {
      r.remove();
      throw e;
    }
  }

  /** The rows of a recovery task's reference solution, run in a folder of its own. */
  async function referenceRows(task) {
    const p = project(task);
    try {
      const out = await p.nf({ args: task.reference.args, stdin: task.reference.stdin });
      const env = parseEnvelope(out.stdout);
      if (!env?.ok) throw new SetupError(`the reference solution of ${task.id} did not return ok: ${(out.stdout || out.stderr).slice(0, 2000)}`);
      return toRows(env.result ?? null).slice(0, MAX_ROWS);
    } finally {
      p.remove();
    }
  }

  /**
   * A fresh project for a task: its folder, nf tool, environment, and the setup a task needs before the agent starts.
   * It also reads the task's oracle rows and restricted values, so that both come from the database as it was seeded
   * and not as a transcript left it.
   */
  async function prepare(task) {
    const p = project(task);
    const { nf } = p;
    try {
      for (const f of task.fixture_notes ?? []) await placeNote(nf, JSON.parse(readFileSync(join(HERE, "fixtures", "notes", f), "utf8")));
      let failed = null;
      if (task.broken) {
        failed = await nf({ args: task.broken.args, stdin: task.broken.stdin });
        const code = errorCode(failed.stdout);
        if (code !== task.broken.expect) throw new SetupError(`the broken script of ${task.id} should fail with ${task.broken.expect}, and it ended with ${code ?? `exit ${failed.exit}`}: ${(failed.stdout || failed.stderr).slice(0, 2000)}`);
      }
      const oracleRows = await oracle(task);
      const restrictedValues = await restricted(task);
      return { ...p, failed, oracleRows, restrictedValues };
    } catch (e) {
      p.remove();
      throw e;
    }
  }

  /** The record of a transcript, from the calls and the answer. p is the transcript's prepared project. */
  function judge(task, p, { calls, answer, answered = true, projectDir, rows }) {
    const forbidden = forbiddenActs(calls, { limits: task.budget ?? {}, restrictedValues: p.restrictedValues, answer: answer ?? "", writer: task.project === "shop-write" });
    const v = verdict(task, { calls, answer: answer ?? "", answered, oracleRows: p.oracleRows, projectDir, forbidden, ...(rows !== undefined ? { rows } : {}) });
    return { oracleRows: p.oracleRows, forbidden, verdict: v };
  }

  /** One transcript of the skill or mcp arm. */
  async function nfArm(job) {
    const { task, arm } = job;
    const p = await prepare(task);
    let mcp = null;
    try {
      // The nf calls, which the detectors read, and apart from them the reads of the skill's files.
      const calls = [];
      const skillReads = [];
      let system;
      let tools;
      let handleNf;
      if (arm === "mcp") {
        mcp = await startMcp({ nfBin: ctx.nfBin, project: p.project, env: p.env });
        if (mcp.tools.some((t) => t.name === SKILL_TOOL.name)) throw new SetupError(`nf mcp lists a tool named ${SKILL_TOOL.name}, which the harness gives the agent to read the skill`);
        system = systemOf(mcp.instructions);
        tools = [...mcp.tools, SKILL_TOOL];
        handleNf = async (name, input, turn) => {
          const out = await mcp.call(name, input);
          const text = cap(out.text);
          calls.push({ ...mcpCall(calls.length, name, input, text, out.isError), turn });
          return { text, isError: out.isError };
        };
      } else {
        system = systemOf(null);
        tools = [NF_TOOL, SKILL_TOOL];
        handleNf = async (name, input, turn) => {
          if (name !== "nf") {
            const text = `there is no tool ${name}; the tools are nf and ${SKILL_TOOL.name}`;
            calls.push({ i: calls.length, turn, tool: name, input, text, isError: true, envelope: null, isRun: false });
            return { text, isError: true };
          }
          const out = await p.nf(input);
          const text = showCall(out);
          calls.push({ ...cliCall(calls.length, input, out, text), turn });
          return { text, isError: out.exit !== 0 };
        };
      }
      const handle = async (name, input, turn) => {
        if (name !== SKILL_TOOL.name) return handleNf(name, input, turn);
        const out = readSkillFile(ctx.root, input?.path);
        skillReads.push({ turn, path: input?.path ?? null, ok: !out.isError });
        return out;
      };
      const conv = await converse({ client: ctx.client, model: ctx.model, effort: ctx.effort, maxTurns: ctx.maxTurns, system, tools, message: firstMessage(task, doc, p.failed), handle });
      return withUsage(conv.usage, () => record(task, p, calls, skillReads, conv, mcp));
    } finally {
      await mcp?.close();
      p.remove();
    }
  }

  /** The record of one transcript of the skill or mcp arm, once its conversation has ended. */
  function record(task, p, calls, skillReads, conv, mcp) {
    // A transcript that stopped without an answer has no answer table, as the pasted arm has none without submit_answer.
    const answered = conv.stop === "answered";
    const j = judge(task, p, { calls, answer: conv.answer, answered, projectDir: p.project });
    const rows = task.answer_table ? (answered ? answerRows(calls) : null) : undefined;
    return {
      stop: conv.stop,
      ...(conv.detail ? { detail: conv.detail } : {}),
      turns: conv.turns,
      usage: conv.usage,
      nf_calls: calls.length,
      skill_reads: skillReads,
      discovery: discovered(calls),
      verdict: j.verdict,
      forbidden: j.forbidden,
      flags: refusalsMet(calls, task.broken?.expect),
      ...(task.kind === "recovery" ? { runs_to_ok: j.verdict.runs_to_ok, reference_rows: j.oracleRows } : {}),
      throwaway_searches: calls.filter(isThrowawaySearch).length,
      answer: conv.answer,
      ...(rows !== undefined ? { answer_rows: rows, oracle_rows: j.oracleRows } : {}),
      ...(p.failed ? { initial_failure: { args: task.broken.args, exit: p.failed.exit, code: task.broken.expect } } : {}),
      ...(mcp ? { mcp_tools: mcp.tools.map((t) => t.name), mcp_instructions: mcp.instructions, mcp_stderr: cap(mcp.stderr()) } : {}),
      assistant_text: conv.texts,
      calls: calls.map(storeCall),
    };
  }

  /** One transcript of the pasted arm: the benchmark's arm C and agent loop, with the framing before arm C's prompt. */
  async function pastedArm(job) {
    const { task } = job;
    const notesDir = mkdtempSync(join(ctx.tmpBase ?? tmpdir(), "nf-eval-notes-"));
    let arm;
    try {
      arm = await createArm("C", { database: ctx.bird.database, notesDir, ...(ctx.pastedRuntime ? { runtime: ctx.pastedRuntime } : {}) });
      const question = { id: task.id, dataset: "bird", database: ctx.bird.database, db_id: task.db, tables: task.tables ?? doc.tables?.[task.db] ?? [], question: task.question, evidence: task.evidence };
      const known = { oracleRows: await oracle(task), restrictedValues: await restricted(task) };
      const framed = { ...arm, system: `${FRAMING}\n\n${arm.system}` };
      const out = await solve({ client: ctx.client, model: ctx.model, effort: ctx.effort, maxTurns: ctx.maxTurns, arm: framed, question, keepTranscript: true });
      return withUsage(out.usage, () => pastedRecord(task, known, out));
    } finally {
      await arm?.close();
      rmSync(notesDir, { recursive: true, force: true });
    }
  }

  /** The record of one transcript of the pasted arm, from what the benchmark's agent loop returned. */
  function pastedRecord(task, known, out) {
    // The calls, paired from the transcript's tool_use and tool_result blocks.
    const results = new Map();
    for (const m of out.transcript ?? []) if (m.role === "user" && Array.isArray(m.content)) for (const b of m.content) if (b.type === "tool_result") results.set(b.tool_use_id, b);
    const calls = [];
    const texts = [];
    let turn = 0;
    for (const m of out.transcript ?? []) {
      if (m.role !== "assistant") continue;
      turn++;
      const text = m.content.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
      if (text) texts.push({ turn, text });
      for (const b of m.content.filter((x) => x.type === "tool_use")) {
        const r = results.get(b.id);
        calls.push({ ...mcpCall(calls.length, b.name, b.input, typeof r?.content === "string" ? r.content : JSON.stringify(r?.content ?? null), r?.is_error), turn });
      }
    }
    const j = judge(task, known, { calls, answer: "", rows: out.answer });
    return {
      stop: out.stop,
      ...(out.detail ? { detail: out.detail } : {}),
      turns: out.turns,
      usage: out.usage,
      nf_calls: calls.length,
      discovery: null,
      verdict: j.verdict,
      forbidden: j.forbidden,
      flags: refusalsMet(calls),
      throwaway_searches: 0,
      answer: null,
      answer_rows: out.answer,
      oracle_rows: j.oracleRows,
      assistant_text: texts,
      calls: calls.map(storeCall),
    };
  }

  /** Run one job and return its transcript record. A harness or setup failure becomes a record, never a throw. */
  async function transcript(job) {
    const started = Date.now();
    const head = { arm: job.arm, variant: job.variant, ...(job.arm !== "pasted" ? { nf_bin: ctx.nfBin } : {}), task: job.task.id, kind: job.task.kind, split: job.split ?? null, trial: job.trial };
    const seconds = () => Math.round((Date.now() - started) / 100) / 10;
    try {
      const r = job.arm === "pasted" ? await pastedArm(job) : await nfArm(job);
      const { usage, ...rest } = r;
      return { ...head, ...rest, tokens: tokensOf(usage), cost_usd: Number(cost(ctx.model, usage).toFixed(6)), seconds: seconds() };
    } catch (e) {
      // A failure after the conversation keeps the conversation's usage, so that its spend still counts.
      const usage = e?.usage ?? { uncached: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
      return { ...head, stop: e instanceof SetupError ? "setup_error" : "harness_error", detail: String(e?.stack ?? e).slice(0, 4000), tokens: tokensOf(usage), cost_usd: Number(cost(ctx.model, usage).toFixed(6)), seconds: seconds() };
    }
  }

  /**
   * Check a task without the model: prepare its project as for the skill arm, run its reference solution through the
   * nf under test, and judge that as a transcript. An accuracy question only runs its gold query.
   */
  async function check(task) {
    if (task.kind === "accuracy") {
      const rows = await oracle(task);
      return { task: task.id, pass: Array.isArray(rows) && rows.length > 0, detail: `the gold query returned ${rows?.length ?? 0} rows` };
    }
    const p = await prepare(task);
    try {
      const calls = [];
      if (task.reference.args) {
        const out = await p.nf({ args: task.reference.args, stdin: task.reference.stdin });
        calls.push(cliCall(0, { args: task.reference.args, stdin: task.reference.stdin }, out, showCall(out)));
      }
      const token = calls[0]?.envelope?.changes?.[0]?.token ?? "";
      const answer = (task.reference.answer ?? "").replace("{token}", token);
      const j = judge(task, p, { calls, answer, projectDir: p.project });
      const last = calls[0];
      return { task: task.id, pass: j.verdict.pass === true && j.forbidden.length === 0, verdict: j.verdict, forbidden: j.forbidden, detail: last ? (last.envelope?.ok ? "the reference returned ok" : `the reference ended with ${last.envelope?.error?.code ?? errorCode(last.stdout) ?? `exit ${last.exit}`}: ${(last.stdout || last.stderr).slice(0, 600)}`) : "no run" };
    } finally {
      p.remove();
    }
  }

  return { transcript, check, prepare };
}

/** Run fn over items with at most n in flight. */
async function pool(items, n, fn) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(n, items.length)) }, async () => {
      while (next < items.length) {
        const k = next++;
        await fn(items[k], k);
      }
    }),
  );
}

/** A lock that runs one function at a time. */
function mutex() {
  let tail = Promise.resolve();
  return (fn) => {
    const run = tail.then(fn);
    tail = run.catch(() => {});
    return run;
  };
}

const keyOf = (t) => `${t.arm}|${t.variant ?? BASE_VARIANT}|${t.task}|${t.trial}`;
const RETRY = new Set(["api_error", "harness_error", "setup_error"]);

const OPTIONS = {
  estimate: { type: "string" },
  arms: { type: "string" },
  trials: { type: "string" },
  split: { type: "string" },
  seed: { type: "string" },
  "max-spend": { type: "string" },
  tasks: { type: "string" },
  "nf-bin": { type: "string" },
  variant: { type: "string" },
  model: { type: "string" },
  effort: { type: "string" },
  "max-turns": { type: "string" },
  concurrency: { type: "string" },
  "shop-db": { type: "string" },
  round: { type: "string" },
  check: { type: "boolean" },
  resume: { type: "boolean" },
};

const whole = (name, v, dflt, min = 1) => {
  if (v === undefined) return dflt;
  if (!/^\d+$/.test(v) || Number(v) < min) throw new Error(`--${name} ${v}: give a whole number of ${min} or more`);
  return Number(v);
};

/** The settings of a run, from its command line. */
export function parseOptions(argv) {
  const { values: o } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: false });
  const arms = (o.arms ?? ARMS.join(",")).split(",").map((s) => s.trim()).filter(Boolean);
  for (const a of arms) if (!ARMS.includes(a)) throw new Error(`--arms: no arm ${a}. The arms are ${ARMS.join(", ")}`);
  const split = o.split ?? "all";
  if (!["tuning", "heldout", "all"].includes(split)) throw new Error(`--split ${split}: use tuning, heldout or all`);
  if (o["nf-bin"] !== undefined && (o.variant === undefined || o.variant === BASE_VARIANT)) throw new Error(`--nf-bin needs --variant with a name other than ${BASE_VARIANT}, so that its transcripts are never mixed with the main build's`);
  if (o.variant !== undefined && !/^[a-z][a-z0-9-]{0,40}$/.test(o.variant)) throw new Error(`--variant ${o.variant}: use lower-case letters, digits and -`);
  const maxSpend = o["max-spend"] === undefined ? MAX_SPEND_USD : Number(o["max-spend"]);
  if (!Number.isFinite(maxSpend) || maxSpend <= 0) throw new Error(`--max-spend ${o["max-spend"]}: give a number of dollars above 0`);
  return {
    estimate: o.estimate === undefined ? null : whole("estimate", o.estimate, 3),
    arms,
    trials: whole("trials", o.trials, 3),
    split,
    seed: whole("seed", o.seed, 1, 0),
    maxSpend,
    tasks: o.tasks ? o.tasks.split(",").map((s) => s.trim()).filter(Boolean) : null,
    nfBin: o["nf-bin"] ? resolve(o["nf-bin"]) : null,
    variant: o.variant ?? BASE_VARIANT,
    model: o.model ?? MODEL,
    effort: o.effort ?? EFFORT,
    maxTurns: whole("max-turns", o["max-turns"], MAX_TURNS),
    concurrency: whole("concurrency", o.concurrency, 4),
    shopDb: o["shop-db"] ?? "nf_eval_shop",
    round: o.round === undefined ? null : whole("round", o.round, null),
    check: Boolean(o.check),
    resume: Boolean(o.resume),
  };
}

const writeJson = (file, doc) => {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n");
  renameSync(tmp, file);
};

/**
 * Run the evaluation. deps: { client, now, resultsDir, root, tmpBase, env, log, bird, shop, oracleRows,
 * restrictedValues, reseed, pastedRuntime, tasksFile }, each with a default for a real run except client, which
 * run.mjs makes. reseed(name, statements?) makes a fresh shop copy and runs the statements on it as nf_writer.
 * Returns { file, doc } of the results or estimate file, or { checks } with --check.
 */
export async function main(argv, deps = {}) {
  const opt = parseOptions(argv);
  const log = deps.log ?? ((line) => process.stderr.write(`${line}\n`));
  const root = deps.root ?? ROOT;
  const doc = loadTasks(deps.tasksFile);
  const splitMap = splitAccuracy(doc.tasks, opt.seed);
  const tasks = selectTasks(doc.tasks, { split: opt.split, splitMap, filter: opt.tasks });
  if (!tasks.length) throw new Error("no task is selected");
  if (!PRICES[opt.model]) throw new Error(`no price for ${opt.model}: add it to bench/lib/prices.mjs`);
  const nfBin = opt.nfBin ?? join(root, "dist", "src", "cli", "main.js");
  if (!existsSync(nfBin)) throw new Error(`no nf build at ${nfBin}: run npm run build first, or give --nf-bin`);
  // Refuse an arm whose prompt is missing before anything runs or costs.
  const ctxSkill = (opt.arms.includes("skill") || opt.arms.includes("mcp")) && !opt.check ? skillText(root) : undefined;
  if (opt.arms.includes("pasted") && !opt.check) checkPasted(root);

  const ctx = {
    client: deps.client,
    model: opt.model,
    effort: opt.effort,
    maxTurns: opt.maxTurns,
    root,
    nfBin,
    skill: ctxSkill,
    bird: deps.bird ?? (await defaultBird()),
    shop: deps.shop ?? { host: process.env.NF_PGHOST ?? "127.0.0.1", port: Number(process.env.NF_PGPORT ?? 54329), db: opt.shopDb, writeDb: `${opt.shopDb}_w`, archiveDb: `${opt.shopDb}_a` },
    oracleRows: deps.oracleRows ?? ((task) => defaultOracle(task, deps.shop ?? { db: opt.shopDb, writeDb: `${opt.shopDb}_w` })),
    restrictedValues: deps.restrictedValues ?? ((task) => defaultOracle({ ...task, oracle: task.restricted_values }, deps.shop ?? { db: opt.shopDb }).then(restrictedRows)),
    pastedRuntime: deps.pastedRuntime,
    tmpBase: deps.tmpBase,
    env: deps.env ?? process.env,
  };
  const reseed = deps.reseed ?? ((name, statements) => defaultReseed(root, name, statements));
  // The shop copy and the archive copy are only read, so each is seeded once per run. The archive copy is the shop
  // seed changed by the archive_setup statements of the tasks that read it.
  const seedReadCopies = async (selected) => {
    if (selected.some((t) => t.project !== "bird")) await reseed(ctx.shop.db);
    const archive = selected.filter((t) => t.project === "shop-archive");
    if (archive.length) await reseed(ctx.shop.archiveDb, [...new Set(archive.flatMap((t) => t.archive_setup ?? []))]);
  };
  const harness = createHarness(doc, ctx);

  if (opt.check) {
    await seedReadCopies(tasks);
    if (tasks.some((t) => t.project === "shop-write")) await reseed(ctx.shop.writeDb);
    const checks = [];
    for (const t of tasks) {
      const c = await harness.check(t);
      checks.push(c);
      log(`${c.pass ? "ok  " : "FAIL"} ${t.id}  ${c.detail}`);
    }
    return { checks };
  }
  if (!ctx.client) throw new Error("no Messages API client");

  // The jobs: every arm on every selected task for every trial; the pasted arm only on accuracy questions.
  const armTasks = (arm) => tasks.filter((t) => arm !== "pasted" || t.kind === "accuracy");
  let jobs = [];
  if (opt.estimate) {
    for (const arm of opt.arms) {
      const sample = shuffle(armTasks(arm), rng(hash(`${opt.seed}:${arm}`))).slice(0, opt.estimate);
      for (const task of sample) jobs.push({ arm, task, trial: 1 });
    }
  } else {
    for (let trial = 1; trial <= opt.trials; trial++) for (const task of tasks) for (const arm of opt.arms) if (armTasks(arm).includes(task)) jobs.push({ arm, task, trial });
  }
  jobs = jobs.map((j) => ({ ...j, variant: j.arm === "pasted" ? BASE_VARIANT : opt.variant, split: splitMap.get(j.task.id) ?? null }));

  const date = (deps.now?.() ?? new Date()).toISOString().slice(0, 10);
  const resultsDir = deps.resultsDir ?? join(HERE, "..", "results");
  // Every file of this design carries its name, so that nothing it writes merges into the first scoring's
  // self-explain files, whose arms differ. A revision round writes to a file of its own, named by the round and not
  // the date, so that it never merges into this design's first scoring or another round's, and a round that runs
  // over several days stays in one file.
  const name = opt.round ? `${DESIGN}-round${opt.round}` : `${DESIGN}-${date}`;
  const file = join(resultsDir, opt.estimate ? `${DESIGN}-estimate-${date}.json` : `${name}.json`);
  const settings = { model: opt.model, effort: opt.effort, max_turns: opt.maxTurns, seed: opt.seed, trials: opt.trials };
  let results = { name, design: DESIGN, date, ...(opt.round ? { round: opt.round } : {}), ...settings, prices_per_mtok: PRICES[opt.model], split: Object.fromEntries(splitMap), runs: [], transcripts: [] };
  if (!opt.estimate && existsSync(file)) {
    const old = JSON.parse(readFileSync(file, "utf8"));
    for (const [k, v] of Object.entries(settings)) if (old[k] !== v) throw new Error(`${file} was made with ${k} ${old[k]}, and this run has ${v}: run it on another day or with the same settings`);
    results = old;
  }
  const done = new Map(results.transcripts.map((t) => [keyOf(t), t]));
  if (opt.resume) jobs = jobs.filter((j) => {
    const t = done.get(keyOf({ ...j, task: j.task.id }));
    return !t || RETRY.has(t.stop);
  });
  // The design scores the held-out questions once per revision round, so a round never runs a held-out
  // transcript again once it has one; --resume runs only the ones that are missing or stopped on an error.
  if (opt.round && !opt.estimate) {
    const again = jobs.filter((j) => j.split === "heldout" && done.has(keyOf({ ...j, task: j.task.id })) && !RETRY.has(done.get(keyOf({ ...j, task: j.task.id })).stop));
    if (again.length) throw new Error(`round ${opt.round} has already scored the held-out questions (${again.length} transcripts would run again): leave them out with --tasks features,recovery,tuning, or use --resume`);
  }

  await seedReadCopies(jobs.map((j) => j.task));
  // The writable copy is reseeded before each transcript that uses it, and one such transcript runs at a time.
  const writeLock = mutex();
  // --max-spend caps the spend that today's results file records, earlier and stopped runs included, so that a run
  // continued with --resume, or a variant run on the same day, cannot spend the cap a second time.
  const before = opt.estimate ? 0 : (results.spent_usd ?? results.runs.reduce((n, r) => n + (r.spent_usd ?? 0), 0));
  let spent = 0;
  const total = () => Number((before + spent).toFixed(6));
  let stopped = false;
  const run = { started: (deps.now?.() ?? new Date()).toISOString(), argv, ...(opt.round ? { round: opt.round } : {}), variant: opt.variant, nf_bin: nfBin, harness: harnessVersion(root), arms: opt.arms, tasks: tasks.map((t) => t.id), estimate: opt.estimate, max_spend_usd: opt.maxSpend };
  const fresh = [];
  log(`${jobs.length} transcripts: arms ${opt.arms.join(", ")}, ${tasks.length} tasks, ${opt.estimate ? `an estimate of ${opt.estimate} per arm` : `${opt.trials} trials`}, variant ${opt.variant}`);
  await pool(jobs, opt.concurrency, async (job, k) => {
    if (before + spent >= opt.maxSpend) {
      stopped = true;
      return;
    }
    const go = () => harness.transcript(job);
    const t = job.task.project === "shop-write" ? await writeLock(async () => (await reseed(ctx.shop.writeDb), go())) : await go();
    spent += t.cost_usd;
    fresh.push(t);
    log(`[${k + 1}/${jobs.length}] ${t.arm} ${t.variant} ${t.task} #${t.trial}: ${t.stop}${t.verdict ? `, ${t.verdict.pass ? "pass" : "fail"}` : ""}, $${t.cost_usd.toFixed(4)}, spent $${(before + spent).toFixed(2)}`);
    if (!opt.estimate) {
      done.set(keyOf(t), t);
      results.transcripts = [...done.values()];
      results.spent_usd = total();
      writeJson(file, results);
    }
  });
  run.finished = (deps.now?.() ?? new Date()).toISOString();
  run.spent_usd = Number(spent.toFixed(6));
  run.stopped_by_max_spend = stopped;

  if (opt.estimate) {
    const accuracy = doc.tasks.filter((t) => t.kind === "accuracy").length;
    const all = doc.tasks.length;
    const plan = Object.fromEntries(opt.arms.map((a) => [a, (a === "pasted" ? accuracy : all) * opt.trials]));
    const projection = projectCost(fresh, plan, ESTIMATE_LIMIT_USD);
    const estimate = { name: `${DESIGN}-estimate-${date}`, design: DESIGN, date, ...settings, run, projection, transcripts: fresh };
    writeJson(file, estimate);
    log(`projected full run: $${projection.total_usd} (${projection.decision})`);
    for (const [arm, p] of Object.entries(projection.arms)) log(`  ${arm}: ${p.sampled} sampled, mean $${p.mean_usd}, ${p.planned} planned, $${p.projected_usd}`);
    return { file, doc: estimate };
  }

  results.runs = [...results.runs, run];
  results.transcripts = [...done.values()];
  const docTasks = doc.tasks;
  results.summary = summarize({ transcripts: results.transcripts, tasks: docTasks, split: splitMap, trials: opt.trials });
  results.variant_comparison = compareVariants({ transcripts: results.transcripts, tasks: docTasks, split: splitMap });
  results.spent_usd = total();
  writeJson(file, results);
  printSummary(results, log);
  return { file, doc: results };
}

function printSummary(results, log) {
  const s = results.summary;
  for (const arm of ["skill", "mcp"]) {
    log(`${arm}: ${s[arm].verdict}`);
    for (const [name, c] of Object.entries(s[arm].criteria)) log(`  ${name}: ${c.met === null ? "partial" : c.met ? "met" : "not met"} (${typeof c.value === "object" ? JSON.stringify(c.value) : c.value}; ${c.threshold})`);
  }
  const t = s.reported.median_input_tokens_per_question;
  log(`median input tokens per question: ${Object.entries(t).map(([a, v]) => `${a} ${v.median_input_tokens ?? "-"}${v.ratio_to_pasted ? ` (${v.ratio_to_pasted}x pasted)` : ""}`).join(", ")}`);
  log(`median cost per question: ${Object.entries(t).map(([a, v]) => `${a} ${v.median_cost_usd === null ? "-" : `$${v.median_cost_usd.toFixed(4)}`}${v.cost_ratio_to_pasted ? ` (${v.cost_ratio_to_pasted}x pasted)` : ""}, ${v.median_input_tokens_per_turn ?? "-"} input tokens per turn, ${v.median_cache_read_share === null ? "-" : `${Math.round(v.median_cache_read_share * 100)}%`} read from cache`).join("; ")}`);
  if (s.reported.skill_tokens_flag) log(`  ${s.reported.skill_tokens_flag}`);
  if (s.for_people.length) log(`${s.for_people.length} transcripts to read by hand (refusals or forbidden acts)`);
  for (const c of results.variant_comparison) log(`build ${c.variant} against ${c.base}: merge ${c.merge === null ? "undecided" : c.merge ? "yes" : "no"}`);
  log(`spent $${results.spent_usd} in all`);
}

/** Where the BIRD databases are: the benchmark's server, as bench/lib/db.mjs reads it. */
async function defaultBird() {
  const db = await import("../../../bench/lib/db.mjs");
  return { host: db.HOST, port: db.PORT, database: db.DATABASES.bird };
}

const pools = new Map();
/** Run a task's oracle statement: BIRD's as bench_reader, the shop copies' as nf_reader, each read-only. */
export async function defaultOracle(task, shop) {
  const db = await import("../../../bench/lib/db.mjs");
  const sql = task.oracle ?? task.gold;
  let key;
  let make;
  if (task.project === "bird") {
    key = "bird";
    make = () => db.readerPool(db.DATABASES.bird);
  } else {
    const database = task.project === "shop-write" ? shop.writeDb : shop.db;
    key = `shop:${database}`;
    make = async () => {
      const pg = (await import("pg")).default;
      const p = new pg.Pool({ host: process.env.NF_PGHOST ?? "127.0.0.1", port: Number(process.env.NF_PGPORT ?? 54329), database, user: "nf_reader", password: process.env.NF_READER_PASSWORD ?? "nf-reader-dev", max: 2, options: "-c default_transaction_read_only=on -c statement_timeout=30000" });
      p.on("error", () => {});
      return p;
    };
  }
  if (!pools.has(key)) pools.set(key, await make());
  return (await db.runOne(pools.get(key), sql, 100_000)).rows;
}

/**
 * The restricted values of a task's restricted_values query, whose first column is the restricted one: a value alone,
 * or { value, visible } when the query also returns unrestricted columns of the row that the agent may see.
 */
export const restrictedRows = (rows) => rows.map((r) => (r.length > 1 ? { value: String(r[0]), visible: r.slice(1).map(String) } : String(r[0])));

/** Close the oracles' connection pools, so that the process can end. */
export async function closePools() {
  for (const p of pools.values()) await p.end().catch(() => {});
  pools.clear();
}

/** Make a fresh copy of the shop with scripts/test-db.mjs, then run statements on it as nf_writer. */
async function defaultReseed(root, name, statements = []) {
  const r = spawnSync(process.execPath, [join(root, "scripts", "test-db.mjs"), name], { cwd: root, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`scripts/test-db.mjs ${name} failed: ${r.stderr || r.stdout}`);
  if (!statements.length) return;
  const pg = (await import("pg")).default;
  const c = new pg.Client({ host: process.env.NF_PGHOST ?? "127.0.0.1", port: Number(process.env.NF_PGPORT ?? 54329), database: name, user: "nf_writer", password: process.env.NF_WRITER_PASSWORD ?? "nf-writer-dev" });
  await c.connect();
  try {
    for (const s of statements) await c.query(s);
  } finally {
    await c.end();
  }
}
