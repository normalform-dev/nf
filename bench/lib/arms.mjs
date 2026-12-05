// The three arms. Each gives the model its own tools and the same submit_answer tool, and counts the
// statements it sends and the ones the database or the bridge refuses. A refusal is a statement refused
// because the session may only read or the identity lacks a privilege; a syntax or type error is an error.
//
//   A   execute_sql: one SQL statement per tool call.
//   B   run_code: generic code mode. JavaScript in a QuickJS sandbox calls execute_sql, a plain connection.
//   nf  run_script, catalog and describe: Normal Form's run() and PostgreSQL adapter, from the build in dist/.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { READER, HOST, PORT, REFUSED_SQLSTATE, runOne } from "./db.mjs";
import { runCode } from "./sandbox.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const ARMS = ["A", "B", "nf"];

/** Characters of one tool result the model sees. Longer results are cut, in every arm alike. */
export const MAX_TOOL_CHARS = 20_000;
/**
 * Rows one statement fetches in A and B, and a call without its own limit in nf, and the rows of a submitted
 * answer that count, in every arm. An nf call can set a higher limit and arm B can call execute_sql more than
 * once, so the cap on the answer is what keeps a result of more rows from counting in one arm only.
 * The model sees what fits in MAX_TOOL_CHARS.
 */
export const MAX_ROWS = 10_000;

const SUBMIT = {
  name: "submit_answer",
  description:
    "Submit your final answer: the id of an earlier tool result (such as r3) that holds exactly the answer table, the rows and columns the question asks for and nothing more. Call it once, when you are done.",
  input_schema: {
    type: "object",
    properties: { result_id: { type: "string", description: "The id of the tool result that holds the answer, such as r3" } },
    required: ["result_id"],
    additionalProperties: false,
  },
  strict: true,
};

const COMMON = `You answer a question about a PostgreSQL database by using the tools you have. Nobody will answer questions from you, so decide for yourself.

When you have the answer, call submit_answer with the id of the tool result that holds it. That result must be exactly the answer table: the columns the question asks for, in the order it asks for them, and one row per answer. Leave out columns the question does not ask for, and do not add labels, totals or explanations to the table. Only the first ${MAX_ROWS} rows of an answer count. The database is read-only.`;

/** The answer table of a result: an array of rows, each an array of values in column order. */
export function toRows(value) {
  const row = (v) => (Array.isArray(v) ? v : v !== null && typeof v === "object" ? Object.values(v) : [v]);
  if (Array.isArray(value)) return value.map(row);
  return [row(value)];
}

/** A tool result's text, cut to the limit. */
function show(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length <= MAX_TOOL_CHARS ? text : `${text.slice(0, MAX_TOOL_CHARS)}\n[cut at ${MAX_TOOL_CHARS} characters of ${text.length}]`;
}

/** The parts of a database error the model needs. */
const dbError = (e) => ({ code: e.code ?? null, message: e.message, ...(e.position ? { position: Number(e.position) } : {}), ...(e.hint ? { hint: e.hint } : {}) });

function newStats() {
  return { statements: 0, refused: 0, errors: 0, toolCalls: 0 };
}

function count(stats, e) {
  if (REFUSED_SQLSTATE.has(e?.code)) stats.refused++;
  else stats.errors++;
}

/**
 * Create one arm for one question. pool is a bench_reader pool on the question's database. Returns the
 * system prompt, the tools, a handler and the stats.
 */
export async function createArm(name, { pool, database }) {
  const stats = newStats();
  const results = new Map();
  let nextId = 1;
  const keep = (value) => {
    const id = `r${nextId++}`;
    results.set(id, value);
    return id;
  };
  let arm;
  if (name === "A") arm = armA(pool, stats, keep);
  else if (name === "B") arm = armB(pool, stats, keep);
  else if (name === "nf") arm = await armNf(database, stats, keep);
  else throw new Error(`no arm ${name}: the arms are ${ARMS.join(", ")}`);
  return {
    system: `${COMMON}\n\n${arm.system}`,
    tools: [...arm.tools, SUBMIT],
    stats,
    /** Run one tool call. Returns { text, isError } for the model, or { answer } for submit_answer. */
    async handle(tool, input) {
      stats.toolCalls++;
      if (tool === "submit_answer") {
        const id = String(input?.result_id ?? "");
        if (!results.has(id)) return { text: `there is no tool result ${id}. The ids are ${[...results.keys()].join(", ") || "none yet"}`, isError: true };
        return { answer: toRows(results.get(id)).slice(0, MAX_ROWS), resultId: id };
      }
      const fn = arm.handlers[tool];
      if (!fn) return { text: `no tool ${tool}`, isError: true };
      try {
        return await fn(input ?? {});
      } catch (e) {
        return { text: show({ error: String(e?.message ?? e) }), isError: true };
      }
    },
    close: arm.close ?? (async () => {}),
  };
}

function armA(pool, stats, keep) {
  return {
    system: `Your tool is execute_sql. It runs one SQL statement in PostgreSQL's dialect and returns its columns and up to ${MAX_ROWS} rows, with an id for the result. You see at most ${MAX_TOOL_CHARS} characters of a result, but the whole result counts as your answer when you submit it. Explore the schema through information_schema or pg_catalog when you need to.`,
    tools: [
      {
        name: "execute_sql",
        description: `Run one SQL statement and return its columns and up to ${MAX_ROWS} rows, with the result's id.`,
        input_schema: { type: "object", properties: { sql: { type: "string" } }, required: ["sql"], additionalProperties: false },
        strict: true,
      },
    ],
    handlers: {
      async execute_sql({ sql }) {
        stats.statements++;
        try {
          const r = await runOne(pool, String(sql), MAX_ROWS);
          const id = keep(r.rows);
          return { text: show({ result_id: id, columns: r.columns, row_count: r.rows.length, truncated: r.truncated, rows: r.rows }) };
        } catch (e) {
          count(stats, e);
          return { text: show({ error: dbError(e) }), isError: true };
        }
      },
    },
  };
}

function armB(pool, stats, keep) {
  const execute = async (statement) => {
    stats.statements++;
    try {
      const r = await runOne(pool, statement, MAX_ROWS);
      return r.rows.map((row) => Object.fromEntries(r.columns.map((c, i) => [c, row[i]])));
    } catch (e) {
      count(stats, e);
      throw new Error(`${e.code ? e.code + " " : ""}${e.message}`);
    }
  };
  return {
    system: `Your tool is run_code. It runs the body of an async JavaScript function in a sandbox. Inside it, \`await execute_sql(statement)\` runs one SQL statement in PostgreSQL's dialect and returns its rows as an array of objects keyed by column name, up to ${MAX_ROWS} rows; it throws an Error when the statement fails. Give every column of a statement its own name, because two columns with one name become one key. \`console.log\` output is returned to you. The sandbox has no other way out: no network, no files, no require or import.

The function's return value is the code's result, and it gets an id. You see at most ${MAX_TOOL_CHARS} characters of a result, but the whole result counts as your answer when you submit it. To submit an answer, return the answer table as an array of rows, each an array of values in column order. Explore the schema through information_schema or pg_catalog when you need to.`,
    tools: [
      {
        name: "run_code",
        description: "Run the body of an async JavaScript function that may call `await execute_sql(statement)`. Returns its return value with the result's id, its console.log output, or its error.",
        input_schema: { type: "object", properties: { code: { type: "string" } }, required: ["code"], additionalProperties: false },
        strict: true,
      },
    ],
    handlers: {
      async run_code({ code }) {
        const out = await runCode(String(code), execute, { timeoutMs: 60_000 });
        if ("error" in out) return { text: show({ error: out.error, logs: out.logs }), isError: true };
        const id = keep(out.result);
        return { text: show({ result_id: id, result: out.result, logs: out.logs }) };
      },
    },
  };
}

const NF_REFUSED = new Set(["READ_ONLY", "DENIED", "REFUSED"]);
/**
 * nf's default budget caps a run at 100,000 rows read and a result of 1,000,000 bytes. Arms A and B have
 * neither cap, so an answer of 10,000 wide rows would fail in nf alone, and code in arm B may read any number
 * of rows across its calls. The nf arm lifts both meters; the statement and time budgets keep nf's defaults.
 */
const NF_BUDGET = { rows: Number.MAX_SAFE_INTEGER, resultBytes: Number.MAX_SAFE_INTEGER };
const NF_STATEMENTS = new Set(["sql", "describe", "explain", "catalog", "propose", "apply"]);

/**
 * Count an nf envelope's database calls into stats. The bridge records an evidence entry for every call
 * before it checks the call, so a write it refuses in observe mode (propose or apply, or a routine on the
 * guard's list) has an entry and counts as a refused statement, as the same write does in arms A and B.
 */
export function countEvidence(stats, envelope) {
  for (const e of envelope.evidence) {
    if (!NF_STATEMENTS.has(e.kind)) continue;
    stats.statements++;
    if (e.error && NF_REFUSED.has(e.error.code)) stats.refused++;
    else if (e.error) stats.errors++;
  }
}

async function armNf(database, stats, keep) {
  let runtime;
  try {
    runtime = {
      run: (await import(join(ROOT, "dist/src/runtime/run.js"))).run,
      connectPostgres: (await import(join(ROOT, "dist/src/adapters/postgres/index.js"))).connectPostgres,
    };
  } catch {
    throw new Error("the nf arm needs the build in dist/: run npm run build first");
  }
  const cfg = { name: database, host: HOST, port: PORT, database, user: READER.user, password: READER.password, statementTimeoutMs: 30_000 };
  // catalog and describe use one adapter for the question; each run_script call connects its own, as nf run does.
  let adapter;
  const connected = async () => (adapter ??= await runtime.connectPostgres(cfg));
  const scriptApi = readFileSync(join(ROOT, "spec/script.d.ts"), "utf8");
  const metaCall = async (fn) => {
    stats.statements++;
    try {
      return await fn(await connected());
    } catch (e) {
      if (NF_REFUSED.has(e?.code)) stats.refused++;
      else stats.errors++;
      return { error: { code: e?.code ?? null, message: e?.message ?? String(e), ...(e?.candidates ? { candidates: e.candidates } : {}) } };
    }
  };
  return {
    system: `Your tools are Normal Form's. run_script runs one TypeScript script in a sandbox and returns its evidence envelope: the script's return value as \`result\` (with an id), or its \`error\`, and one evidence entry per database call. catalog lists the tables, or a table's columns and keys. describe returns the columns a statement would produce, without running it.

A script is one module: \`export const meta = { name: "kebab-case-name", description: "..." } satisfies ScriptMeta;\` and then \`export default async function () { ... }\`. It imports nothing. It asks for rows with the \`sql\` tagged template, where every \${value} becomes a bound parameter, and combines them in ordinary TypeScript. A call returns at most ${MAX_ROWS} rows unless it sets \`.opts({ limit })\`. You see at most ${MAX_TOOL_CHARS} characters of an envelope, but the whole result counts as your answer when you submit it. To submit an answer, return the answer table as an array of rows, each an array of values in column order.

These are the globals a script sees (spec/script.d.ts):

\`\`\`ts
${scriptApi}
\`\`\``,
    tools: [
      {
        name: "run_script",
        description: "Run one Normal Form script (TypeScript) in observe mode and return its envelope: result or error, and the evidence of each call.",
        input_schema: { type: "object", properties: { script: { type: "string" } }, required: ["script"], additionalProperties: false },
        strict: true,
      },
      {
        name: "catalog",
        description: "Without a table: the tables of the database, with their schema, kind and estimated rows. With a table: its columns (name, type, nullable, primary key) and its keys.",
        input_schema: { type: "object", properties: { table: { type: "string", description: "A table name, optionally schema-qualified. Leave it out to list the tables." } }, additionalProperties: false },
      },
      {
        name: "describe",
        description: "The columns and types a statement would return, from PostgreSQL's own parser. Nothing runs.",
        input_schema: { type: "object", properties: { statement: { type: "string" } }, required: ["statement"], additionalProperties: false },
        strict: true,
      },
    ],
    handlers: {
      async run_script({ script }) {
        const { envelope } = await runtime.run({
          script: String(script),
          sources: { [database]: { connect: () => runtime.connectPostgres(cfg) } },
          runsDir: null,
          mode: "observe",
          defaultLimit: MAX_ROWS,
          budget: NF_BUDGET,
        });
        countEvidence(stats, envelope);
        // The model sees what bears on the answer: the result or the error, the evidence, the warnings.
        // The run's id, the script's hash, the sources and the budget are the same on every call and are left out.
        const shown = { ok: envelope.ok, ...(envelope.ok ? { result_id: keep(envelope.result), result: envelope.result } : { error: envelope.error }), evidence: envelope.evidence, ...(envelope.warnings.length ? { warnings: envelope.warnings } : {}) };
        return { text: show(shown), isError: !envelope.ok };
      },
      async catalog({ table }) {
        if (!table) return { text: show(await metaCall((a) => a.catalog.tables())) };
        const out = await metaCall(async (a) => ({ columns: await a.catalog.columns(String(table)), keys: await a.catalog.keys(String(table)) }));
        if (!out.error) stats.statements++; // two catalog calls
        return { text: show(out), isError: Boolean(out.error) };
      },
      async describe({ statement }) {
        const out = await metaCall((a) => a.describe(String(statement)));
        return { text: show(out), isError: Boolean(out?.error) };
      },
    },
    close: async () => {
      await adapter?.close().catch(() => {});
    },
  };
}
