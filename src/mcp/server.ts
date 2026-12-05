// nf mcp: Normal Form as an MCP server. It offers three fixed tools, search, describe and run, and one tool for
// each named tool of the Toolbox files and each saved script. Every tool call is one run through run(), so it has
// the guard, the budgets, the journal and a run folder like any nf run, and nf runs lists it. The server never
// applies a change: run offers observe and propose only, because applying needs a person's approval on the CLI.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import type { Adapter, CatalogColumn, CatalogTable } from "../../spec/adapter.js";
import { tablesDts } from "../cli/typesgen.js";
import { readNotes } from "../notes/index.js";
import { EXIT, UsageError } from "../runtime/errors.js";
import type { Limits } from "../runtime/meta.js";
import { type Mode, readMeta, run, type RunOptions, type RunOutcome, type SourceSpec } from "../runtime/run.js";
import { listSavedScripts, loadSavedScript, runSavedScript, type SavedScript } from "../scripts/index.js";
import { invokeTool, listTools, type Toolbox, toolsetTools } from "../toolbox/index.js";

/** The names of the fixed tools. A named tool or saved script of one of these names stops the server at start. */
export const FIXED_TOOLS = ["search", "describe", "run"] as const;

export interface McpOptions {
  /** The sources a call may use, built as nf run builds them; the first is the default. */
  sources: Record<string, SourceSpec>;
  /** nf.yaml, or the first Toolbox file when there is none: saved scripts are read from scripts/ beside it. */
  configPath: string;
  toolbox?: Toolbox;
  /** Offer only the named tools of this toolset. */
  toolset?: string;
  /** The tokens of the run's identity, by auth service, already verified once by the caller. */
  identity?: Record<string, string>;
  /** The highest mode the run tool allows. Default observe. */
  maxMode?: "observe" | "propose";
  /** Where run folders are kept. null keeps none. */
  runsDir: string | null;
  budget?: Partial<Limits>;
  notesDir?: string | null;
  tokenKeyFile?: string;
  traceTags?: boolean;
  /** Progress lines and warnings, for stderr. Never stdout, which carries the protocol. */
  progress?: (line: string) => void;
  version?: string;
}

type Json = Record<string, unknown>;
const text = (doc: unknown, isError = false): CallToolResult => ({ content: [{ type: "text", text: typeof doc === "string" ? doc : JSON.stringify(doc, null, 2) }], ...(isError ? { isError: true } : {}) });
/** A call that was refused before any run started: no run folder exists for it. */
const refuse = (message: string): CallToolResult => text(message, true);
/** The envelope of a run as the tool's result, an error when the run did not exit 0. */
const envelopeResult = (o: RunOutcome): CallToolResult => text(o.envelope, o.exit !== EXIT.ok);

/** Whether one of the fields holds the text, as catalog.search matches: the whole text, as a substring, in any case. */
const matches = (needle: string, ...fields: (string | null | undefined)[]) => fields.some((f) => f?.toLowerCase().includes(needle));

/** The most catalog rows search returns, as catalog.search does. */
export const SEARCH_LIMIT = 50;

/**
 * The limits that the two runs which read a whole catalog, search and describe without a statement, take in place
 * of those of nf.yaml. The adapter contract reads columns one table at a time, so their statements, the catalog rows
 * they read and the size of describe's result grow with the catalog and not with the question, and the budgets of
 * nf.yaml, sized for a script's own work, would stop them on a catalog of a few hundred tables, where nf types has no
 * limit. The seconds budget still applies to them, and bounds what they ask of the database.
 */
export const CATALOG_LIMITS = { statements: Number.MAX_SAFE_INTEGER, rows: Number.MAX_SAFE_INTEGER, resultBytes: Number.MAX_SAFE_INTEGER } as const;

// The script search runs. It builds catalog.search's rows as the phase 3 design defines them: the tables and
// columns whose names hold the text, and the accepted field notes whose text holds it, at most 50, tables first.
// catalog.search is not in the runtime yet, so the script reads catalog.tables of each source, catalog.columns of
// each table, and catalog.notes of each table that the host found an accepted note about whose text matches.
// catalog.notes leaves out a note that has gone stale.
const SEARCH_SCRIPT = `export const meta = { name: "mcp-search", description: "Finds the tables, columns and field notes that match the search text", sources: "many" };
export default async function (args) {
  const hit = (s) => s !== null && s !== undefined && String(s).toLowerCase().includes(args.text);
  const tables = [], columns = [], notes = [];
  for (const s of sources) {
    for (const t of await s.catalog.tables()) {
      const q = t.schema + "." + t.name;
      if (hit(t.name)) tables.push({ source: s.name, kind: "table", schema: t.schema, table: t.name, column: null, text: q });
      for (const c of await s.catalog.columns(q))
        if (hit(c.name)) columns.push({ source: s.name, kind: "column", schema: t.schema, table: t.name, column: c.name, text: q + "." + c.name + " " + c.nativeType });
    }
    for (const [source, q] of args.noteTables) {
      if (source !== s.name) continue;
      for (const n of await s.catalog.notes(q))
        if (hit(n.text)) notes.push({ source: s.name, kind: "note", schema: n.schema, table: n.table, column: n.column, text: n.text });
    }
  }
  return [...tables, ...columns, ...notes].slice(0, args.limit);
}
`;

// The script describe runs for a statement: the engine's parser describes it, and nothing runs. A script may only
// write sql as a tagged template, so the statement is passed as a template with no values.
const DESCRIBE_STATEMENT_SCRIPT = `export const meta = { name: "mcp-describe", description: "Describes one statement without running it" };
export default async function (args) {
  const s = args.statement;
  return await sql(Object.assign([s], { raw: [s] })).describe();
}
`;

// The script describe runs for row types: the catalog of the tables asked for, or of every table.
const DESCRIBE_TABLES_SCRIPT = `export const meta = { name: "mcp-types", description: "Reads the catalog of tables for their row types" };
export default async function (args) {
  const all = await catalog.tables();
  const same = (want, t) => [t.name, t.schema + "." + t.name].some((n) => n.toLowerCase() === want.toLowerCase());
  const tables = args.tables ? all.filter((t) => args.tables.some((w) => same(w, t))) : all;
  const missing = (args.tables || []).filter((w) => !all.some((t) => same(w, t)));
  if (missing.length) throw new Error("no table " + missing.join(", ") + " in this source. catalog.tables lists " + all.length + " tables");
  const columns = {};
  for (const t of tables) columns[t.schema + "." + t.name] = await catalog.columns(t.schema + "." + t.name);
  return { tables, columns };
}
`;

const RUN_DESCRIPTION = `Run one Normal Form script against the database and return its evidence envelope as JSON: the result, every statement it sent, and the budget it spent.
A script is JavaScript or TypeScript with no imports: \`export const meta = { name: "kebab-name", description: "..." };\` then \`export default async function (args) { ... }\`. Its globals include the tagged template sql\`SELECT ... WHERE x = \${value}\` (values become bound parameters), sql.id(name), sql.decimal(expr, scale), sql.bucket(unit, expr), catalog.tables()/columns(t)/keys(t)/notes(t), parallel([() => ..., ...]), phase(title), log(text) and tools.<name>({...}) for named tools. Rows are strict: reading a column a statement did not return throws.
Use describe for the tables' row types and search to find tables, columns, named tools and saved scripts.
mode is observe (the default: reads only) or propose (a change runs in a transaction that is rolled back, and the envelope gives its token). This server never applies a change: apply it from the CLI with nf run --mode apply --approve <token>, after a person has approved the token.`;

/** A description that ends with a full stop, so that the server's own sentence can follow it. */
const sentence = (d: string) => (d.trim() && !/[.!?]$/.test(d.trim()) ? `${d.trim()}.` : d.trim());

/** The JSON Schema of a named tool or saved script, as a zod schema the SDK checks the arguments with and lists. */
function inputSchemaOf(schema: Record<string, unknown>, what: string, warn: (line: string) => void): z.ZodType {
  try {
    return z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]);
  } catch (e) {
    warn(`nf mcp: ${what}: its arguments schema cannot be offered to an MCP client (${(e as Error).message}), so the client sees an open object and the run checks the arguments`);
    return z.looseObject({});
  }
}

/**
 * Build the server: the three fixed tools, then one tool per named tool and saved script. A name that is taken
 * twice is BAD_CONFIG, because a client calls a tool by name. A saved script that cannot be read is left out with
 * a warning, as nf scripts lists it with its error.
 */
export async function createMcpServer(o: McpOptions): Promise<McpServer> {
  const warn = o.progress ?? (() => {});
  const names = Object.keys(o.sources);
  if (!names.length) throw new UsageError("nf mcp needs at least one source", "BAD_CONFIG");
  const maxMode = o.maxMode ?? "observe";
  const tools = o.toolbox ? listTools(o.toolbox, o.toolset !== undefined ? { toolset: o.toolset } : {}) : [];
  const visibleTools = o.toolbox ? toolsetTools(o.toolbox, o.toolset).map((t) => ({ name: t.name, source: t.source })) : undefined;
  const scripts: SavedScript[] = [];
  for (const s of await listSavedScripts(o.configPath)) {
    if ("error" in s) warn(`nf mcp: the saved script ${s.name} is left out: ${s.error.message}`);
    else scripts.push(s);
  }
  const taken = new Map<string, string>(FIXED_TOOLS.map((n) => [n, "a fixed tool of nf mcp"]));
  const entries: [string, string][] = [...tools.map((t): [string, string] => [t.name, `the named tool ${t.name}`]), ...scripts.map((s): [string, string] => [s.name, `the saved script ${s.name}`])];
  for (const [name, what] of entries) {
    const other = taken.get(name);
    if (other) throw new UsageError(`${what} has the MCP tool name of ${other}: rename one of them, or leave the named tool out with --toolset`, "BAD_CONFIG");
    taken.set(name, what);
  }

  // What every run of this server shares with nf run.
  const common = (): Omit<RunOptions, "script" | "sources"> => ({
    runsDir: o.runsDir,
    ...(o.budget ? { budget: o.budget } : {}),
    progress: warn,
    ...(o.notesDir !== undefined ? { notesDir: o.notesDir } : {}),
    ...(o.tokenKeyFile ? { tokenKeyFile: o.tokenKeyFile } : {}),
    traceTags: o.traceTags === true,
    ...(o.toolbox ? { toolbox: o.toolbox, identity: o.identity ?? {}, ...(o.toolset !== undefined ? { toolset: o.toolset } : {}) } : {}),
  });
  const pick = (list: string[]) => Object.fromEntries(list.map((n) => [n, o.sources[n]!]));
  /** Whether the configuration has this source. Object.hasOwn, because a name such as __proto__ is in every object. */
  const isSource = (s: string) => Object.hasOwn(o.sources, s);
  /** The options of a run that reads a whole catalog: those of every run, with CATALOG_LIMITS. */
  const catalogRun = (): Omit<RunOptions, "script" | "sources"> => ({ ...common(), budget: { ...o.budget, ...CATALOG_LIMITS } });
  /**
   * The [source, table] pairs that an accepted field note whose text holds the needle is about, read from the note
   * files. search reads only these with catalog.notes, which leaves out a note that has gone stale. A list rather
   * than an object keyed by source, so that a source named like a prototype member, such as toString, reads nothing.
   */
  const noteTables = (needle: string): [string, string][] => {
    const out: [string, string][] = [];
    if (!o.notesDir) return out;
    for (const n of names) {
      const accepted = readNotes(o.notesDir, n).notes.map((f) => f.note).filter((x) => x.status === "accepted" && matches(needle, x.text));
      for (const t of new Set(accepted.map((x) => `${x.subject.schema}.${x.subject.table}`))) out.push([n, t]);
    }
    return out;
  };
  const unknownSource = (s: string) => refuse(`there is no source ${s}. Sources: ${names.join(", ")}`);
  /** The sources of a script's run: the default one, and every other one too when its meta says sources: "many". */
  async function sourcesFor(script: string, first: string): Promise<{ sources: Record<string, SourceSpec>; defaultSource: string }> {
    let many = false;
    try {
      many = (await readMeta(script, names, visibleTools)).sources === "many";
    } catch {
      // The run reads the meta again and reports the same problem in its envelope.
    }
    return { sources: pick(many ? [first, ...names.filter((n) => n !== first)] : [first]), defaultSource: first };
  }

  const server = new McpServer({ name: "nf", version: o.version ?? "0.1.0" });

  server.registerTool(
    "search",
    {
      description: `Find the tables and columns whose names hold the text, in the default schema of every source, the accepted field notes whose text holds it, and the named tools and saved scripts whose name or description holds it. The text is matched whole and in any case, so give one word or part of a name, such as region. It returns at most ${SEARCH_LIMIT} tables, columns and notes, tables first. Each saved script or named tool it finds is also a tool of this server that you can call by its name.`,
      inputSchema: { text: z.string().describe("The text to look for, such as region or order_date") },
    },
    async ({ text: t }) => {
      const needle = t.trim().toLowerCase();
      if (!needle) return refuse("search: give the text to look for in text");
      const out = await run({ ...catalogRun(), script: SEARCH_SCRIPT, args: { text: needle, limit: SEARCH_LIMIT, noteTables: noteTables(needle) }, sources: o.sources, defaultSource: names[0]! });
      if (out.exit !== EXIT.ok) return envelopeResult(out);
      return text({
        run: out.envelope.run.id,
        catalog: out.envelope.result,
        tools: tools.filter((x) => matches(needle, x.name, x.description)).map((x) => ({ name: x.name, description: x.description, source: x.source })),
        scripts: scripts.filter((x) => matches(needle, x.name, x.description)).map((x) => ({ name: x.name, description: x.description })),
      });
    },
  );

  server.registerTool(
    "describe",
    {
      description: "Without a statement: the TypeScript row type of each table in a source's default schema (or of the tables named), as nf types writes it, with each column's native type and whether it may be null. With a statement: the columns it would return, from the engine's own parser, without running it.",
      inputSchema: {
        source: z.string().optional().describe(`The source. Default: ${names[0]}. Sources: ${names.join(", ")}`),
        tables: z.array(z.string()).optional().describe("Only these tables, by name or as schema.name"),
        statement: z.string().optional().describe("One SELECT statement to describe"),
      },
    },
    async ({ source, tables, statement }) => {
      const name = source ?? names[0]!;
      if (!isSource(name)) return unknownSource(name);
      if (statement !== undefined && tables !== undefined) return refuse("describe takes tables or a statement, not both");
      if (statement !== undefined) {
        if (!statement.trim()) return refuse("describe: the statement is empty");
        const out = await run({ ...common(), script: DESCRIBE_STATEMENT_SCRIPT, args: { statement }, sources: pick([name]) });
        if (out.exit !== EXIT.ok) return envelopeResult(out);
        return text({ run: out.envelope.run.id, source: name, columns: out.envelope.result });
      }
      if (tables !== undefined && !tables.length) return refuse("describe: tables is empty; leave it out for every table");
      // The adapter the run connects is kept, because nf types names a row's keys by its rowKey, which the mapepire
      // adapter has and the contract does not.
      let adapter: Adapter | undefined;
      const spec = o.sources[name]!;
      const out = await run({
        ...catalogRun(), script: DESCRIBE_TABLES_SCRIPT, args: { tables: tables ?? null },
        sources: { [name]: { ...spec, connect: async () => (adapter = await spec.connect()) } },
      });
      if (out.exit !== EXIT.ok || !adapter) return envelopeResult(out);
      const r = out.envelope.result as { tables: CatalogTable[]; columns: Record<string, CatalogColumn[]> };
      const fromRun = Object.assign(Object.create(adapter) as Adapter, {
        catalog: { tables: async () => r.tables, columns: async (q: string) => r.columns[q] ?? [] },
      });
      return text(await tablesDts(fromRun));
    },
  );

  server.registerTool(
    "run",
    {
      description: RUN_DESCRIPTION,
      inputSchema: {
        script: z.string().describe("The script's text"),
        args: z.unknown().optional().describe("The script's arguments, checked against meta.args"),
        mode: z.string().optional().describe(maxMode === "propose" ? "observe (default) or propose" : "observe (the only mode this server was started with)"),
        source: z.string().optional().describe(`The default source. Default: ${names[0]}. A script whose meta says sources: "many" also gets the others`),
      },
    },
    async ({ script, args, mode, source }) => {
      const m = mode ?? "observe";
      if (m === "apply") return refuse("run: this server never applies a change. Apply it from the CLI with nf run --mode apply --approve <token>, after a person has approved the token that a propose run gave");
      if (m !== "observe" && m !== "propose") return refuse(`run: mode ${m}: use observe or propose`);
      if (m === "propose" && maxMode === "observe") return refuse("run: this server was started for observe mode only; start it with nf mcp --mode propose to propose changes");
      if (!script.trim()) return refuse("run: the script is empty");
      const first = source ?? names[0]!;
      if (!isSource(first)) return unknownSource(first);
      const out = await run({ ...common(), script, args: args ?? {}, mode: m as Mode, ...(await sourcesFor(script, first)) });
      return envelopeResult(out);
    },
  );

  for (const t of tools) {
    const auth = t.authRequired.length ? ` It acts for the token of ${t.authRequired.join(" or ")}, which the server was started with.` : "";
    server.registerTool(
      t.name,
      { description: `${sentence(t.description)}${auth} A named tool of source ${t.source}; returns the run's envelope, whose result is the rows.`, inputSchema: inputSchemaOf(t.parameters, `the named tool ${t.name}`, warn) },
      async (values: unknown) => {
        const c = common();
        return envelopeResult(await invokeTool(o.toolbox!, t.name, values as Json, {
          ...(isSource(t.source) ? { sources: { [t.source]: o.sources[t.source]! } } : {}),
          ...(o.identity ? { identity: o.identity } : {}),
          ...(o.toolset !== undefined ? { toolset: o.toolset } : {}),
          runsDir: o.runsDir, ...(c.budget ? { budget: c.budget } : {}), progress: warn,
          ...(c.tokenKeyFile ? { tokenKeyFile: c.tokenKeyFile } : {}), traceTags: c.traceTags === true,
        }));
      },
    );
  }

  for (const s of scripts) {
    server.registerTool(
      s.name,
      { description: `${sentence(s.description)} A saved script; runs in observe mode and returns the run's envelope.`, inputSchema: inputSchemaOf(s.inputSchema, `the saved script ${s.name}`, warn) },
      async (values: unknown) => {
        const { text: body } = loadSavedScript(o.configPath, s.name);
        return envelopeResult(await runSavedScript(o.configPath, s.name, { ...common(), args: values, mode: "observe", ...(await sourcesFor(body, names[0]!)) }));
      },
    );
  }
  return server;
}
