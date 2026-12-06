// The four arms. Each gives the model its own tools and the same submit_answer tool, and counts the
// statements it sends and the ones the database or the bridge refuses. A refusal is a statement refused
// because the session may only read or the identity lacks a privilege; a syntax or type error is an error.
//
//   A   execute_sql: one SQL statement per tool call.
//   B   run_code: generic code mode. JavaScript in a QuickJS sandbox calls execute_sql, a plain connection.
//   nf  run_script, catalog and describe: Normal Form's run() and PostgreSQL adapter, from the build in dist/.
//       Its instructions show the script API as the baseline of 5 December 2026 saw it (script-api-baseline.d.ts),
//       so that the full benchmark asks the baseline's arm unchanged.
//   C   the nf arm's tools with today's script API: catalog.search, catalog.sample, catalog.profile, the
//       workspace (local), the accepted field notes of the question's database, and notes.propose.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { READER, HOST, PORT, REFUSED_SQLSTATE, runOne } from "./db.mjs";
import { runCode } from "./sandbox.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
export const ARMS = ["A", "B", "nf", "C"];
/** The arms of the phase 1 baseline, which a run without --phase asks by default. */
export const BASELINE_ARMS = ["A", "B", "nf"];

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
 * Create one arm for one question. pool is a bench_reader pool on the question's database. Arm C also takes the
 * notes folder of the question's database (notesDir), and whether its instructions ask it to propose notes
 * (propose). runtime stands in for the build's run() and connectPostgres() in the unit tests. Returns the system
 * prompt, the tools, a handler, the stats and, for arm C, the runs whose envelopes listed proposed notes.
 */
export async function createArm(name, { pool, database, notesDir, propose = false, runtime }) {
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
  else if (name === "nf") arm = await armNf(database, stats, keep, { runtime });
  else if (name === "C") {
    if (!notesDir) throw new Error("arm C needs the notes folder of the question's database");
    arm = await armNf(database, stats, keep, { runtime, c: { notesDir, propose } });
  } else throw new Error(`no arm ${name}: the arms are ${ARMS.join(", ")}`);
  return {
    system: `${COMMON}\n\n${arm.system}`,
    tools: [...arm.tools, SUBMIT],
    stats,
    /** Arm C: one entry per run_script call whose envelope listed notes, for the host policy after the warm-up. */
    proposals: arm.proposals ?? [],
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
 * of rows across its calls. The nf and C arms lift both meters; the statement and time budgets keep nf's defaults.
 * The rows meter is lifted to a billion rather than to Number.MAX_SAFE_INTEGER, because a workspace load in arm C
 * may read every row the budget has left, and the PostgreSQL adapter passes that count to the pg driver's cursor,
 * which writes it as a 32-bit number and fails above 2^32 - 1; no benchmark answer comes near either number.
 */
const NF_BUDGET = { rows: 1_000_000_000, resultBytes: Number.MAX_SAFE_INTEGER };
const NF_STATEMENTS = new Set(["sql", "describe", "explain", "catalog", "propose", "apply"]);
/** The name of the run's workspace among the sources of evidence entries. */
const WORKSPACE = "local";
/** The catalog entries that send no statement of their own, by the start of their statement. */
const UNSENT_CATALOG = ["catalog.search(", "catalog.profile("];

/**
 * Count an nf envelope's database calls into stats. The bridge records an evidence entry for every call
 * before it checks the call, so a write it refuses in observe mode (propose or apply, or a routine on the
 * guard's list) has an entry and counts as a refused statement, as the same write does in arms A and B.
 * A statement on the workspace (local, in arm C) never reaches the database, so it does not count, and neither does
 * catalog.search, which spec/script.d.ts says sends no statement of its own. Nor does the catalog entry that
 * catalog.profile adds for the profile as a whole: it sends nothing itself, and each statement it sends for a column
 * has an sql entry of its own, which counts.
 */
export function countEvidence(stats, envelope) {
  for (const e of envelope.evidence) {
    if (!NF_STATEMENTS.has(e.kind) || e.source === WORKSPACE) continue;
    if (e.kind === "catalog" && typeof e.statement === "string" && UNSENT_CATALOG.some((p) => e.statement.startsWith(p))) continue;
    stats.statements++;
    if (e.error && NF_REFUSED.has(e.error.code)) stats.refused++;
    else if (e.error) stats.errors++;
  }
}

/** The connection of nf's PostgreSQL adapter to a benchmark database, as bench_reader. */
export const nfSource = (database) => ({ name: database, host: HOST, port: PORT, database, user: READER.user, password: READER.password, statementTimeoutMs: 30_000 });

/** What arm C's instructions add to the nf arm's: the catalog content, the workspace and the field notes. */
const C_TOOLS = `Inside a script, these calls help you find your way in a database you do not know:

- \`catalog.search(text)\` finds \`text\`, ignoring case, in the names of tables and columns and in the text of the field notes that a reviewer accepted, and returns at most 50 rows of \`{ source, kind, schema, table, column, text }\`, where kind is "table", "column" or "note", tables first. It sends nothing to the database.
- \`catalog.sample(table, n)\` returns n rows of a table (10 when n is left out, at most 100), so that you can see what its values look like.
- \`catalog.profile(table)\` returns one row per column of a table, measured from its data: how many distinct values it has, its share of nulls, its smallest and largest values, and its five most common values with their counts. Each row's \`ref\` is the evidence ref of the statement that measured it.
- \`catalog.notes(table)\` returns the accepted field notes about a table and its columns. A field note says what an earlier run learned about this database and a reviewer accepted, such as what a code means, which column joins two tables, or the format a value is stored in.
- \`local\` is the run's workspace, an in-memory DuckDB database of its own. \`await local.table(name, sql\\\`...\\\`)\` copies a query's rows into a new workspace table without passing them through your script, and \`local.sql\\\`...\\\`\` queries the workspace's tables in DuckDB's dialect. Use it to join or reshape large intermediate results. A workspace table lasts only for its run.`;

/** The build's run() and connectPostgres(), from dist/. */
async function loadRuntime(arm) {
  try {
    return {
      run: (await import(join(ROOT, "dist/src/runtime/run.js"))).run,
      connectPostgres: (await import(join(ROOT, "dist/src/adapters/postgres/index.js"))).connectPostgres,
    };
  } catch {
    throw new Error(`the ${arm} arm needs the build in dist/: run npm run build first`);
  }
}

/** The calls that C_TOOLS promises a script beyond the nf arm's API. */
export const C_CALLS = ["search", "sample", "profile"];
const PROBE = `export const meta = { name: "bench-probe", description: "Which catalog calls this build offers a script" };
export default async function () {
  return Object.fromEntries(${JSON.stringify(C_CALLS)}.map((n) => [n, typeof (catalog as any)[n]]));
}`;

/**
 * The calls of C_CALLS that the runtime does not offer a script, found by one script that sends nothing to the
 * database. Arm C's instructions promise them, so run.mjs refuses to ask arm C while any is missing, as it is on a
 * build without phase 3's catalog content. Throws when the probe itself fails, such as when the database is down.
 * runtime stands in for the build's in the unit tests.
 */
export async function missingCatalogCalls(database, { runtime } = {}) {
  runtime ??= await loadRuntime("C");
  const { envelope } = await runtime.run({ script: PROBE, sources: { [database]: { connect: () => runtime.connectPostgres(nfSource(database)) } }, runsDir: null, mode: "observe" });
  if (!envelope.ok) throw new Error(`the probe of arm C's catalog calls failed on ${database}: ${envelope.error?.code ?? "no code"}: ${envelope.error?.message ?? "no message"}`);
  return C_CALLS.filter((n) => envelope.result?.[n] !== "function");
}

/** Arm C in the warm-up: it is asked to leave field notes for later runs. */
const C_PROPOSE = `This is a warm-up run: besides answering, you leave field notes for the agents that answer later questions on this database. Before you submit your answer, propose at least one field note with \`notes.propose({ table, column, text, evidence })\`, about the fact you learned here that the next agent would most need and that the names alone do not say, such as what a code or a flag means, which column joins two tables, the unit or format of a value, or a trap in the data. \`evidence\` lists the refs of this run's evidence entries whose results show it, such as ["q2"], and each of those calls must have finished without an error before the proposal. Propose from a script that returns without an error: the envelope then lists the note's id under \`notes\`, and a note that is not listed there was not kept, so propose it again. A note is kept only when its evidence refs are entries of the run that proposed it, and later runs see it only once it is accepted. Proposing a note does not answer the question, so still submit your answer.`;

/** Arm C in the measured runs: it is told to use the notes that the warm-up left. */
const C_READ = `Earlier runs on this database left field notes, and the accepted ones are served to you. Start with \`catalog.search\` on the words of the question, which also searches those notes, and read \`catalog.notes\` for the tables you use.`;

/**
 * The nf arm, and arm C when `c` is given. Both have the same three tools. The nf arm shows the script API as the
 * baseline saw it and runs without a notes folder. Arm C shows today's script API, runs every script with the notes
 * folder of the question's database, and records each run whose envelope lists proposed notes, with the refs of
 * the envelope's evidence, so that the host policy can check a note's evidence after the warm-up.
 */
async function armNf(database, stats, keep, { runtime, c } = {}) {
  runtime ??= await loadRuntime(c ? "C" : "nf");
  const cfg = nfSource(database);
  // catalog and describe use one adapter for the question; each run_script call connects its own, as nf run does.
  let adapter;
  const connected = async () => (adapter ??= await runtime.connectPostgres(cfg));
  const scriptApi = readFileSync(join(HERE, c ? "script-api-full.d.ts" : "script-api-baseline.d.ts"), "utf8");
  const proposals = [];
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
${c ? `\n${C_TOOLS}\n\n${c.propose ? C_PROPOSE : C_READ}\n` : ""}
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
    proposals,
    handlers: {
      async run_script({ script }) {
        const { envelope } = await runtime.run({
          script: String(script),
          // The benchmark accepts notes with its own policy (bench-policy), so its runs write them as proposed.
          sources: { [database]: { connect: () => runtime.connectPostgres(cfg), notesAccept: "manual" } },
          runsDir: null,
          mode: "observe",
          defaultLimit: MAX_ROWS,
          budget: NF_BUDGET,
          ...(c ? { notesDir: c.notesDir } : {}),
        });
        countEvidence(stats, envelope);
        if (c && envelope.notes?.length) proposals.push({ run: envelope.run.id, notes: [...envelope.notes], refs: envelope.evidence.map((e) => e.ref).filter(Boolean) });
        // The model sees what bears on the answer: the result or the error, the evidence, the warnings, and in arm C
        // the notes the run proposed. The run's id, the script's hash, the sources and the budget are the same on
        // every call and are left out.
        const shown = {
          ok: envelope.ok,
          ...(envelope.ok ? { result_id: keep(envelope.result), result: envelope.result } : { error: envelope.error }),
          evidence: envelope.evidence,
          ...(c && envelope.notes?.length ? { notes: envelope.notes } : {}),
          ...(envelope.warnings.length ? { warnings: envelope.warnings } : {}),
        };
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
