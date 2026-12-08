// nf mcp: NormalForm as an MCP server. It offers four fixed tools, search, describe, run and guide, and one tool for
// each named tool of the Toolbox files and each saved script. Every tool call is one run through run(), so it has
// the guard, the budgets, the journal and a run folder like any nf run, and nf runs lists it. The server never
// applies a change: run offers observe and propose only, because applying needs a person's approval on the CLI.

import type { ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import type {
  Adapter,
  CatalogColumn,
  CatalogKey,
  CatalogTable,
} from "../../spec/adapter.js";
import { type GuideInput, guideText, SKELETON } from "../cli/guide.js";
import { surface } from "../cli/surface.js";
import { tablesDts } from "../cli/typesgen.js";
import {
  type Code,
  EXIT,
  SignOnError,
  StopError,
  UsageError,
} from "../runtime/errors.js";
import { hintOf } from "../runtime/hints.js";
import { type Limits, resolveLimits } from "../runtime/meta.js";
import {
  type Mode,
  type RunOptions,
  type RunOutcome,
  readMeta,
  run,
  type SourceSpec,
} from "../runtime/run.js";
import {
  listSavedScripts,
  loadSavedScript,
  runSavedScript,
  type SavedScript,
} from "../scripts/index.js";
import {
  invokeTool,
  listTools,
  type Toolbox,
  toolsetTools,
} from "../toolbox/index.js";

/** The names of the fixed tools. A named tool or saved script of one of these names stops the server at start. */
export const FIXED_TOOLS = ["search", "describe", "run", "guide"] as const;

export interface McpOptions {
  /** The sources a call may use, built as nf run builds them; the first is the default. */
  sources: Record<string, SourceSpec>;
  /** nf.yaml, or the first Toolbox file when there is none. */
  configPath: string;
  /** The saved scripts folder; each script in it is a tool. null offers none. */
  scriptsDir: string | null;
  toolbox?: Toolbox;
  /** Offer only the named tools of this toolset. */
  toolset?: string;
  /** The tokens of the run's identity, by auth service, already verified once by the caller. */
  identity?: Record<string, string>;
  /** The highest mode the run tool allows. Default observe. */
  maxMode?: "observe" | "propose";
  /** Where run folders are kept. null keeps none. */
  runsDir: string | null;
  storeResult?: boolean;
  budget?: Partial<Limits>;
  notesDir?: string | null;
  tokenKeyFile?: string;
  traceTags?: boolean;
  /** Progress lines and warnings, for stderr. Never stdout, which carries the protocol. */
  progress?: (line: string) => void;
  version?: string;
}

type Json = Record<string, unknown>;
const text = (doc: unknown, isError = false): CallToolResult => ({
  content: [
    {
      type: "text",
      text: typeof doc === "string" ? doc : JSON.stringify(doc, null, 2),
    },
  ],
  ...(isError ? { isError: true } : {}),
});
/**
 * A call that was refused before any run started: no run folder exists for it. Its text is JSON with the error's
 * code and message, and the next step and the guide topic that an envelope's error carries.
 */
const refuse = (code: Code, message: string, next?: string): CallToolResult =>
  text({ error: { code, message, ...hintOf(code, next) } }, true);
/** A tool's handler whose own refusals, such as a saved script deleted since the server started, come back as refuse() does. */
const refusing = async (
  f: () => Promise<CallToolResult>,
): Promise<CallToolResult> => {
  try {
    return await f();
  } catch (e) {
    if (
      e instanceof UsageError ||
      e instanceof SignOnError ||
      e instanceof StopError
    )
      return refuse(e.code, e.message, e.next);
    throw e;
  }
};
/** The envelope of a run as the tool's result, an error when the run did not exit 0. */
const envelopeResult = (o: RunOutcome): CallToolResult =>
  text(o.envelope, o.exit !== EXIT.ok);

/** Whether one of the fields holds the text, as catalog.search matches: the whole text, as a substring, in any case. */
const matches = (needle: string, ...fields: (string | null | undefined)[]) =>
  fields.some((f) => f?.toLowerCase().includes(needle));

/** The most catalog rows search returns, as catalog.search does. */
export const SEARCH_LIMIT = 50;

/**
 * The limits that the run which reads a whole catalog, describe without a statement, takes in place of those of
 * nf.yaml. The adapter contract reads columns one table at a time, so its statements, the catalog rows
 * it reads and the size of its result grow with the catalog and not with the question, and the budgets of
 * nf.yaml, sized for a script's own work, would stop it on a catalog of a few hundred tables, where nf types has no
 * limit. The seconds budget still applies to it, and bounds what it asks of the database.
 */
export const CATALOG_LIMITS = {
  statements: Number.MAX_SAFE_INTEGER,
  rows: Number.MAX_SAFE_INTEGER,
  resultBytes: Number.MAX_SAFE_INTEGER,
} as const;

// The script search runs: catalog.search, which searches every source of the run and reads only the catalogs and
// the notes folder. The run gets every source, so the search covers them all.
const SEARCH_SCRIPT = `export const meta = { name: "mcp-search", description: "Finds the tables, columns and field notes that match the search text", sources: "many" };
export default async function (args) {
  return await catalog.search(args.text);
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

// The script describe runs for row types: the catalog of the tables asked for, or of every table, with their keys.
const DESCRIBE_TABLES_SCRIPT = `export const meta = { name: "mcp-types", description: "Reads the catalog of tables for their row types" };
export default async function (args) {
  const all = await catalog.tables();
  const same = (want, t) => [t.name, t.schema + "." + t.name].some((n) => n.toLowerCase() === want.toLowerCase());
  const tables = args.tables ? all.filter((t) => args.tables.some((w) => same(w, t))) : all;
  const missing = (args.tables || []).filter((w) => !all.some((t) => same(w, t)));
  if (missing.length) return { missing, names: all.map((t) => t.name) };
  const columns = {};
  const keys = {};
  for (const t of tables) {
    const q = t.schema + "." + t.name;
    columns[q] = await catalog.columns(q);
    keys[q] = await catalog.keys(q);
  }
  return { tables, columns, keys };
}
`;

/**
 * The run tool's description: what a call does, the skeleton of a script, one line per global, and where the rest
 * is. The globals' lines come from src/generated/surface.json, so they follow spec/script.d.ts.
 */
export function runDescription(): string {
  const script = SKELETON.split("\n").slice(1, -1).join("\n");
  return [
    "Run one NormalForm script against the database and return its evidence envelope as JSON: the result, every statement it sent, and the budget it spent. Write one script per question.",
    "",
    "A script is TypeScript with no imports. Pass its text as script and its arguments as args:",
    "",
    script,
    "",
    "Its globals:",
    ...surface().globalsIndex.map((l) => `- ${l}`),
    "",
    "mode is observe (the default: reads only) or propose (a change runs in a transaction that is rolled back, and the envelope gives its token). This server never applies a change: a person applies it from the CLI with nf run --mode apply --approve <token>.",
    "Read ok, then result; when ok is false, error.next says what to do. Call guide first for the sources, the SQL of the fragments on each engine and the error codes, and guide with a topic, such as local or BUDGET_EXCEEDED, for any part in full.",
  ].join("\n");
}

/**
 * The server's MCP instructions, which a client shows its model. They carry the skill's rules for a client that
 * cannot install one, in at most 2,000 characters, because clients cut longer instructions.
 */
export const INSTRUCTIONS = [
  "NormalForm answers questions about databases. You write one TypeScript script per question, and the run tool runs it and returns an evidence envelope.",
  "1. Call guide first. It lists the sources, what each engine supports, every script global and the error codes. Do not rely on a remembered API; guide with a topic, such as catalog.profile or a code, prints any part in full.",
  "2. Use search to find tables, columns and field notes, and describe for the row types of tables.",
  "3. Write one script per question and call run. Aggregate in SQL, and return the answer, not raw rows. The return value is the answer, so it holds only the columns and rows the question asks for, with no helper or diagnostic columns.",
  "4. Read ok, then result, warnings and evidence. A warning that a result was cut at its row limit means the answer may be incomplete.",
  "5. When ok is false, follow error.next. Never work around a refusal (REFUSED, READ_ONLY, DENIED, RESTRICTED) by rephrasing a statement, and never raise a budget to get past a limit: restructure the script instead.",
  "6. Never apply a change. Propose it (mode propose, when the server allows it), then stop and give the person the change's token, its affected rows and its sample. Only a person applies it, with nf run --mode apply on the command line.",
  "7. Report the answer with the run id, so that a person can check the evidence with nf runs show.",
].join("\n");

/** A description that ends with a full stop, so that the server's own sentence can follow it. */
const sentence = (d: string) =>
  d.trim() && !/[.!?]$/.test(d.trim()) ? `${d.trim()}.` : d.trim();

/** The JSON Schema of a named tool or saved script, as a zod schema the SDK checks the arguments with and lists. */
function inputSchemaOf(
  schema: Record<string, unknown>,
  what: string,
  warn: (line: string) => void,
): z.ZodType {
  try {
    return z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]);
  } catch (e) {
    warn(
      `nf mcp: ${what}: its arguments schema cannot be offered to an MCP client (${(e as Error).message}), so the client sees an open object and the run checks the arguments`,
    );
    return z.looseObject({});
  }
}

const isMap = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

/** Whether a saved script's arguments schema leaves the name source free for the tool's own source argument. */
const takesSource = (schema: Record<string, unknown>) =>
  schema.type === "object" &&
  !(isMap(schema.properties) && Object.hasOwn(schema.properties, "source"));

/** A saved script's arguments schema with the optional source argument that picks the run's default source. */
function withSource(schema: Record<string, unknown>): Record<string, unknown> {
  if (!takesSource(schema)) return schema;
  return {
    ...schema,
    properties: {
      ...(isMap(schema.properties) ? schema.properties : {}),
      source: {
        type: "string",
        description:
          "The run's default source, as the run tool's source argument. Default: the server's first source",
      },
    },
  };
}

/**
 * Build the server: the three fixed tools, then one tool per named tool and saved script. A name that is taken
 * twice is BAD_CONFIG, because a client calls a tool by name. A saved script that cannot be read is left out with
 * a warning, as nf scripts lists it with its error.
 */
export async function createMcpServer(o: McpOptions): Promise<McpServer> {
  const warn = o.progress ?? (() => {});
  const names = Object.keys(o.sources);
  if (!names.length)
    throw new UsageError("nf mcp needs at least one source", "BAD_CONFIG");
  const maxMode = o.maxMode ?? "observe";
  const tools = o.toolbox
    ? listTools(
        o.toolbox,
        o.toolset !== undefined ? { toolset: o.toolset } : {},
      )
    : [];
  const visibleTools = o.toolbox
    ? toolsetTools(o.toolbox, o.toolset).map((t) => ({
        name: t.name,
        source: t.source,
      }))
    : undefined;
  const scripts: SavedScript[] = [];
  for (const s of o.scriptsDir ? await listSavedScripts(o.scriptsDir) : []) {
    if ("error" in s)
      warn(
        `nf mcp: the saved script ${s.name} is left out: ${s.error.message}`,
      );
    else scripts.push(s);
  }
  const taken = new Map<string, string>(
    FIXED_TOOLS.map((n) => [n, "a fixed tool of nf mcp"]),
  );
  const entries: [string, string][] = [
    ...tools.map((t): [string, string] => [t.name, `the named tool ${t.name}`]),
    ...scripts.map((s): [string, string] => [
      s.name,
      `the saved script ${s.name}`,
    ]),
  ];
  for (const [name, what] of entries) {
    const other = taken.get(name);
    if (other)
      throw new UsageError(
        `${what} has the MCP tool name of ${other}: rename one of them, or leave the named tool out with --toolset`,
        "BAD_CONFIG",
      );
    taken.set(name, what);
  }

  // What every run of this server shares with nf run.
  const common = (): Omit<RunOptions, "script" | "sources"> => ({
    runsDir: o.runsDir,
    storeResult: o.storeResult,
    ...(o.budget ? { budget: o.budget } : {}),
    progress: warn,
    ...(o.notesDir !== undefined ? { notesDir: o.notesDir } : {}),
    ...(o.tokenKeyFile ? { tokenKeyFile: o.tokenKeyFile } : {}),
    traceTags: o.traceTags === true,
    // This server takes no --source: a script gets every source when its meta says sources: "many".
    missingSourceNext: (s) =>
      isSource(s)
        ? `Set meta.sources to "many" in the script, so that the run tool gives it every source of this server: ${names.join(", ")}. The run's source argument picks the default.`
        : `This server has no source ${s}. Its sources: ${names.join(", ")}.`,
    ...(o.toolbox
      ? {
          toolbox: o.toolbox,
          identity: o.identity ?? {},
          ...(o.toolset !== undefined ? { toolset: o.toolset } : {}),
        }
      : {}),
  });
  const pick = (list: string[]) =>
    Object.fromEntries(list.map((n) => [n, o.sources[n]!]));
  /** Whether the configuration has this source. Object.hasOwn, because a name such as __proto__ is in every object. */
  const isSource = (s: string) => Object.hasOwn(o.sources, s);
  /** The options of a run that reads a whole catalog: those of every run, with CATALOG_LIMITS. */
  const catalogRun = (): Omit<RunOptions, "script" | "sources"> => ({
    ...common(),
    budget: { ...o.budget, ...CATALOG_LIMITS },
  });
  const unknownSource = (s: string) =>
    refuse(
      "NO_SOURCE",
      `there is no source ${s}. Sources: ${names.join(", ")}`,
      `Pick one of these sources: ${names.join(", ")}.`,
    );
  /** The sources of a script's run: the default one, and every other one too when its meta says sources: "many". */
  async function sourcesFor(
    script: string,
    first: string,
  ): Promise<{ sources: Record<string, SourceSpec>; defaultSource: string }> {
    let many = false;
    try {
      many = (await readMeta(script, names, visibleTools)).sources === "many";
    } catch {
      // The run reads the meta again and reports the same problem in its envelope.
    }
    return {
      sources: pick(
        many ? [first, ...names.filter((n) => n !== first)] : [first],
      ),
      defaultSource: first,
    };
  }

  const server = new McpServer(
    { name: "nf", version: o.version ?? "0.1.0" },
    { instructions: INSTRUCTIONS },
  );
  /** Each tool's input schema and handler, by name, for the call handler at the end, which checks the arguments itself. */
  const callable = new Map<
    string,
    {
      schema: z.ZodType;
      handle: (
        args: unknown,
        extra: unknown,
      ) => CallToolResult | Promise<CallToolResult>;
    }
  >();
  const register = <S extends z.ZodRawShape | z.ZodType>(
    name: string,
    config: { description: string; inputSchema: S },
    handle: ToolCallback<S>,
  ) => {
    server.registerTool(name, config, handle);
    callable.set(name, {
      schema:
        config.inputSchema instanceof z.ZodType
          ? config.inputSchema
          : z.object(config.inputSchema as z.ZodRawShape),
      handle: handle as never,
    });
  };

  register(
    "search",
    {
      description: `Find the tables and columns whose names hold the text, in the default schema of every source, the accepted field notes whose text holds it, and the named tools and saved scripts whose name or description holds it. The text is matched whole and in any case, so give one word or part of a name, such as region. It returns at most ${SEARCH_LIMIT} tables, columns and notes, tables first. Each saved script or named tool it finds is also a tool of this server that you can call by its name.`,
      inputSchema: {
        text: z
          .string()
          .describe("The text to look for, such as region or order_date"),
      },
    },
    async ({ text: t }) => {
      const needle = t.trim().toLowerCase();
      if (!needle)
        return refuse("BAD_ARGS", "search: give the text to look for in text");
      const out = await run({
        ...common(),
        script: SEARCH_SCRIPT,
        args: { text: t.trim() },
        sources: o.sources,
        defaultSource: names[0]!,
      });
      if (out.exit !== EXIT.ok) return envelopeResult(out);
      return text({
        run: out.envelope.run.id,
        catalog: out.envelope.result,
        tools: tools
          .filter((x) => matches(needle, x.name, x.description))
          .map((x) => ({
            name: x.name,
            description: x.description,
            source: x.source,
          })),
        scripts: scripts
          .filter((x) => matches(needle, x.name, x.description))
          .map((x) => ({ name: x.name, description: x.description })),
      });
    },
  );

  register(
    "describe",
    {
      description:
        "Without a statement: the TypeScript row type of each table in a source's default schema (or of the tables named), as nf types writes it, with each table's keys and accepted field notes, and each column's native type, whether it may be null and whether it is restricted. With a statement: the columns it would return, from the engine's own parser, without running it.",
      inputSchema: {
        source: z
          .string()
          .optional()
          .describe(
            `The source. Default: ${names[0]}. Sources: ${names.join(", ")}`,
          ),
        tables: z
          .array(z.string())
          .optional()
          .describe("Only these tables, by name or as schema.name"),
        statement: z
          .string()
          .optional()
          .describe("One SELECT statement to describe"),
      },
    },
    async ({ source, tables, statement }) => {
      const name = source ?? names[0]!;
      if (!isSource(name)) return unknownSource(name);
      if (statement !== undefined && tables !== undefined)
        return refuse(
          "BAD_ARGS",
          "describe takes tables or a statement, not both",
        );
      if (statement !== undefined) {
        if (!statement.trim())
          return refuse("BAD_ARGS", "describe: the statement is empty");
        const out = await run({
          ...common(),
          script: DESCRIBE_STATEMENT_SCRIPT,
          args: { statement },
          sources: pick([name]),
        });
        if (out.exit !== EXIT.ok) return envelopeResult(out);
        return text({
          run: out.envelope.run.id,
          source: name,
          columns: out.envelope.result,
        });
      }
      if (tables !== undefined && !tables.length)
        return refuse(
          "BAD_ARGS",
          "describe: tables is empty; leave it out for every table",
        );
      // The adapter the run connects is kept, because nf types names a row's keys by its rowKey, which the mapepire
      // adapter has and the contract does not.
      let adapter: Adapter | undefined;
      const spec = o.sources[name]!;
      const out = await run({
        ...catalogRun(),
        script: DESCRIBE_TABLES_SCRIPT,
        args: { tables: tables ?? null },
        sources: {
          [name]: {
            ...spec,
            connect: async () => (adapter = await spec.connect()),
          },
        },
      });
      if (out.exit !== EXIT.ok || !adapter) return envelopeResult(out);
      const absent = out.envelope.result as {
        missing?: string[];
        names?: string[];
      };
      if (absent.missing)
        return refuse(
          "UNKNOWN_TABLE",
          `source ${name} has no table ${absent.missing.join(", ")} in its default schema. Tables: ${absent.names!.join(", ") || "none"}`,
          "Call describe with tables the message lists, or without tables for every table of the default schema; search finds a table by part of its name.",
        );
      const r = out.envelope.result as {
        tables: CatalogTable[];
        columns: Record<string, CatalogColumn[]>;
        keys: Record<string, CatalogKey[]>;
      };
      const fromRun = Object.assign(Object.create(adapter) as Adapter, {
        catalog: {
          tables: async () => r.tables,
          columns: async (q: string) => r.columns[q] ?? [],
          keys: async (q: string) => r.keys[q] ?? [],
        },
      });
      // The same notes and restricted columns that nf types reads from nf.yaml.
      return text(
        await tablesDts(fromRun, undefined, {
          notesDir: o.notesDir ?? null,
          ...(spec.restricted ? { restricted: spec.restricted } : {}),
        }),
      );
    },
  );

  register(
    "run",
    {
      description: runDescription(),
      inputSchema: {
        script: z.string().describe("The script's text"),
        args: z
          .unknown()
          .optional()
          .describe("The script's arguments, checked against meta.args"),
        mode: z
          .string()
          .optional()
          .describe(
            maxMode === "propose"
              ? "observe (default) or propose"
              : "observe (the only mode this server was started with)",
          ),
        source: z
          .string()
          .optional()
          .describe(
            `The default source. Default: ${names[0]}. A script whose meta says sources: "many" also gets the others`,
          ),
      },
    },
    async ({ script, args, mode, source }) => {
      const m = mode ?? "observe";
      if (m === "apply")
        return refuse(
          "REFUSED",
          "run: this server never applies a change; a person applies it from the CLI with nf run --mode apply --approve <token>, after approving the token that a propose run gave",
          "Stop and give the person the change's token, its affected rows and its sample from the propose run; only the person applies it.",
        );
      if (m !== "observe" && m !== "propose")
        return refuse("BAD_ARGS", `run: mode ${m}: use observe or propose`);
      if (m === "propose" && maxMode === "observe")
        return refuse(
          "REFUSED",
          "run: this server was started for observe mode only; start it with nf mcp --mode propose to propose changes",
          "Stop and tell the person that proposing a change needs the server started with nf mcp --mode propose.",
        );
      if (!script.trim()) return refuse("BAD_ARGS", "run: the script is empty");
      const first = source ?? names[0]!;
      if (!isSource(first)) return unknownSource(first);
      const out = await run({
        ...common(),
        script,
        args: args ?? {},
        mode: m as Mode,
        ...(await sourcesFor(script, first)),
      });
      return envelopeResult(out);
    },
  );

  // The same text as nf guide, for this server's sources, modes, limits, tools and saved scripts.
  const guideInput = (): GuideInput => ({
    configPath: o.configPath,
    sources: names.map((name) => {
      const spec = o.sources[name]!;
      return {
        entry: {
          name,
          from: o.configPath,
          type: "",
          engine: null,
          connect: spec.connect,
          allowWritableReader: spec.allowWritableReader === true,
          allowUnsafeIdentity: spec.allowUnsafeIdentity === true,
        },
        ...(spec.restricted ? { restricted: spec.restricted } : {}),
      };
    }),
    modes: maxMode === "propose" ? ["observe", "propose"] : ["observe"],
    limits: resolveLimits(o.budget, undefined),
    notesDir: o.notesDir ?? null,
    runsDir: o.runsDir,
    scriptsDir: o.scriptsDir,
    tools,
    scripts: scripts.map((s) => ({
      name: s.name,
      description: s.description,
      params: s.params,
    })),
    mcp: true,
  });
  register(
    "guide",
    {
      description:
        "Call this first. It returns, as Markdown, how to write and run a script, each source with what its engine supports and the SQL of the portable fragments there, what this server allows, every script global, and the error codes with what to do next. With a topic, such as script, local, catalog.profile, envelope, errors, examples or an error code such as BUDGET_EXCEEDED, it returns that part in full.",
      inputSchema: {
        topic: z
          .string()
          .optional()
          .describe(
            "One topic, such as script, local, catalog.profile, BUDGET_EXCEEDED or example revenue. Leave it out for the overview",
          ),
      },
    },
    async ({ topic }) => {
      // An error's see reads "nf guide <CODE>", the command line's form, so a topic given that way is read as the code.
      const t = topic?.trim().replace(/^nf\s+guide(\s+|$)/, "") ?? "";
      const words = t ? t.split(/\s+/) : [];
      return refusing(async () => text(await guideText(guideInput(), words)));
    },
  );

  for (const t of tools) {
    const auth = t.authRequired.length
      ? ` It acts for the token of ${t.authRequired.join(" or ")}, which the server was started with.`
      : "";
    register(
      t.name,
      {
        description: `${sentence(t.description)}${auth} A named tool of source ${t.source}; returns the run's envelope, whose result is the rows.`,
        inputSchema: inputSchemaOf(
          t.parameters,
          `the named tool ${t.name}`,
          warn,
        ),
      },
      async (values: unknown) =>
        refusing(async () => {
          const c = common();
          return envelopeResult(
            await invokeTool(o.toolbox!, t.name, values as Json, {
              ...(isSource(t.source)
                ? { sources: { [t.source]: o.sources[t.source]! } }
                : {}),
              ...(o.identity ? { identity: o.identity } : {}),
              ...(o.toolset !== undefined ? { toolset: o.toolset } : {}),
              runsDir: o.runsDir,
              storeResult: o.storeResult,
              ...(c.budget ? { budget: c.budget } : {}),
              progress: warn,
              ...(c.tokenKeyFile ? { tokenKeyFile: c.tokenKeyFile } : {}),
              traceTags: c.traceTags === true,
            }),
          );
        }),
    );
  }

  for (const s of scripts) {
    register(
      s.name,
      {
        description: `${sentence(s.description)} A saved script; runs in observe mode and returns the run's envelope.`,
        inputSchema: inputSchemaOf(
          withSource(s.inputSchema),
          `the saved script ${s.name}`,
          warn,
        ),
      },
      async (values: unknown) =>
        refusing(async () => {
          // A script whose own arguments have no source takes the run's default source as a source argument, as
          // the run tool does, so that a saved script that calls a named tool of another source can reach it.
          let args = values;
          let first = names[0]!;
          if (takesSource(s.inputSchema) && isMap(values)) {
            const { source, ...rest } = values;
            args = rest;
            if (source !== undefined) first = String(source);
          }
          if (!isSource(first)) return unknownSource(first);
          let body: string;
          try {
            body = loadSavedScript(o.scriptsDir!, s.name).text;
          } catch (e) {
            if (e instanceof UsageError && e.code === "USAGE")
              return refuse(
                e.code,
                e.message,
                `The saved script ${s.name} was removed after this server started, so stop and tell the person to restart nf mcp, which then offers the saved scripts its folder holds.`,
              );
            throw e;
          }
          return envelopeResult(
            await runSavedScript(o.scriptsDir!, s.name, {
              ...common(),
              args,
              mode: "observe",
              ...(await sourcesFor(body, first)),
            }),
          );
        }),
    );
  }
  // The SDK answers a call to an unknown tool, or one whose arguments fail the tool's input schema, with plain text.
  // nf answers both as refuse() does, so that they carry next and see as every other refusal does, and gives a call
  // that passes to the tool's handler with the parsed arguments, as the SDK would. This replaces the SDK's handler,
  // so it is set after the last tool.
  server.server.setRequestHandler(
    CallToolRequestSchema,
    async ({ params }, extra) => {
      const tool = callable.get(params.name);
      const list = [...callable.keys()].join(", ");
      if (!tool)
        return refuse(
          "USAGE",
          `there is no tool ${params.name}. Tools: ${list}`,
          `Call one of these tools: ${list}. The guide tool explains each one.`,
        );
      const parsed = await tool.schema.safeParseAsync(params.arguments ?? {});
      if (!parsed.success) {
        const why = parsed.error.issues
          .map(
            (i) =>
              `${i.path.length ? i.path.join(".") : "the arguments"}: ${i.message}`,
          )
          .join("; ");
        return refuse(
          "BAD_ARGS",
          `${params.name}: ${why}`,
          `Call ${params.name} with the arguments its input schema lists, of the types it gives.`,
        );
      }
      try {
        return await tool.handle(parsed.data, extra);
      } catch (e) {
        // A fault inside the handler, such as a saved script that can no longer be read, may come before any run
        // starts, so its advice names the tool rather than INTERNAL's default, which asks for a run id.
        return refuse(
          "INTERNAL",
          (e as Error)?.message ?? String(e),
          `This is a fault in nf, not in the call, so stop and tell the person the tool ${params.name} and the message.`,
        );
      }
    },
  );
  return server;
}
