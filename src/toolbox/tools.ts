// Named tools in a run. bindTools verifies the run's identity once, before the script starts, and returns what
// the bridge needs: the tools the run may call, and prepare(), which turns a script's tools.<name>({...}) into the
// statement and the values to bind. The bridge then runs that statement like a sql call, under the guard, the
// budgets and the journal. Verified claims live only in this closure: the sandbox never sees them, and the evidence
// holds a claim's value only where a parameter binds it.
import type { JWTPayload } from "jose";
import type {
  CatalogColumn,
  CatalogTable,
  DialectCard,
} from "../../spec/adapter.js";
import { StopError, UsageError } from "../runtime/errors.js";
import { render } from "../runtime/render.js";
import { verifyToken } from "./auth.js";
import {
  type BasicType,
  fitsType,
  type NamedTool,
  type TemplateParameter,
  type Toolbox,
  type ToolParameter,
  templateRefs,
} from "./load.js";

export interface BindOptions {
  /** A token for each auth service the run acts for, by service name. */
  identity?: Record<string, string>;
  /** Limit the run to the tools of this toolset. */
  toolset?: string;
  /** The run's sources. A tool whose source the run does not have is not offered. */
  sources: string[];
}

/**
 * The catalog reads that check a template parameter. The bridge gives each call one that counts every read
 * against the run's statement budget, checks the time budget, and holds the source's concurrency slot while it reads.
 */
export interface CatalogReader {
  tables(): Promise<CatalogTable[]>;
  columns(table: string): Promise<CatalogColumn[]>;
}

export interface PreparedTool {
  /** The statement to send, in PostgreSQL's dialect, with $1, $2 ... and template parameters written as quoted names. */
  text: string;
  /** The values to bind, in the order of the tool's parameters. */
  params: unknown[];
}

export interface BoundTools {
  /** The tools the script may call, with the source each runs on. This is all the sandbox learns about them. */
  visible: { name: string; source: string }[];
  /** Things to report in the envelope, such as an authorization server reached over plain HTTP. */
  warnings: string[];
  /**
   * The statement and values of one call. `catalog` reads the source's catalog to check template parameters; a
   * replay has none and skips that check, because it sends nothing.
   */
  prepare(
    name: string,
    source: string,
    values: unknown,
    card: DialectCard,
    catalog: CatalogReader | undefined,
  ): Promise<PreparedTool>;
}

const badArgs = (tool: string, message: string): never => {
  throw new UsageError(`tools.${tool}: ${message}`, "BAD_ARGS");
};
const authRequired = (tool: string, message: string): never => {
  throw new StopError("AUTH_REQUIRED", `tools.${tool}: ${message}`);
};

/** The tools of a toolset, or every tool. An unknown toolset is a usage error. */
export function toolsetTools(tb: Toolbox, toolset?: string): NamedTool[] {
  if (toolset === undefined) return Object.values(tb.tools);
  const names = Object.hasOwn(tb.toolsets, toolset)
    ? tb.toolsets[toolset]
    : undefined;
  if (!names)
    throw new UsageError(
      `no toolset ${toolset}. Toolsets: ${Object.keys(tb.toolsets).join(", ") || "none"}`,
    );
  return names.map((n) => tb.tools[n]!);
}

/**
 * The tools a run offers its script: those of the toolset, or every tool, whose source the run has. The run reads
 * the script's meta with the same list, so that a script may read a tool at module scope.
 */
export function offeredTools(
  tb: Toolbox,
  opts: { toolset?: string; sources: string[] },
): NamedTool[] {
  return toolsetTools(tb, opts.toolset).filter((t) =>
    opts.sources.includes(t.source),
  );
}

/** A check a value fails: `rule` names the check without the value, and `message` says what is wrong with the value. */
type Problem = { rule: string; message: string };

/**
 * Whether a value passes allowedValues and excludedValues. An entry matches a value equal to it, or, read as a
 * regular expression, the whole value. An allowed list admits only matching values, and an excluded list refuses them.
 */
function listProblem(
  p: { allowedValues?: string[]; excludedValues?: string[] },
  v: unknown,
): Problem | null {
  const text = typeof v === "string" ? v : JSON.stringify(v);
  const matches = (entry: string) =>
    entry === text || new RegExp(`^(?:${entry})$`).test(text);
  if (p.allowedValues && !p.allowedValues.some(matches))
    return {
      rule: "allowedValues",
      message: `${JSON.stringify(v)} is not among its allowed values`,
    };
  if (p.excludedValues?.some(matches))
    return {
      rule: "excludedValues",
      message: `${JSON.stringify(v)} is among its excluded values`,
    };
  return null;
}

/** The first check of its parameter that a value fails, or null: the type, minValue, maxValue, allowedValues, excludedValues. */
function valueProblem(p: ToolParameter, v: unknown): Problem | null {
  if (p.type === "array") {
    if (!Array.isArray(v))
      return {
        rule: "type array",
        message: `${p.name} must be an array of ${p.items!.type}`,
      };
    const i = v.findIndex((x) => !fitsType(p.items!.type, x));
    if (i >= 0)
      return {
        rule: "type array",
        message: `${p.name}[${i}] must be of type ${p.items!.type}`,
      };
    for (const x of v) {
      const why = listProblem(p, x);
      if (why) return { rule: why.rule, message: `${p.name}: ${why.message}` };
    }
    return null;
  }
  if (!fitsType(p.type as BasicType, v))
    return {
      rule: `type ${p.type}`,
      message: `${p.name} must be of type ${p.type}, not ${JSON.stringify(v)}`,
    };
  if (p.minValue !== undefined && (v as number) < p.minValue)
    return {
      rule: "minValue",
      message: `${p.name} must be at least ${p.minValue}`,
    };
  if (p.maxValue !== undefined && (v as number) > p.maxValue)
    return {
      rule: "maxValue",
      message: `${p.name} must be at most ${p.maxValue}`,
    };
  const why = listProblem(p, v);
  return why ? { rule: why.rule, message: `${p.name}: ${why.message}` } : null;
}

const PLAIN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The parts of a name as sql.id takes them, and as the catalog stores them after the engine folds a plain name. */
function nameParts(
  value: string,
  card: DialectCard,
): { parts: string[]; stored: string[] } {
  const parts = value.split(".");
  const fold = card.identifiers.unquotedFold;
  const stored = parts.map((n) =>
    !PLAIN.test(n)
      ? n
      : fold === "lower"
        ? n.toLowerCase()
        : fold === "upper"
          ? n.toUpperCase()
          : n,
  );
  return { parts, stored };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Verify the run's identity and bind the toolbox's tools to the run. */
export async function bindTools(
  tb: Toolbox,
  opts: BindOptions,
): Promise<BoundTools> {
  // What the files skipped when they loaded, such as a prompt, belongs in the envelope of every run that uses them.
  const warnings: string[] = [...tb.warnings];
  const claims = new Map<string, JWTPayload>();
  for (const [service, token] of Object.entries(opts.identity ?? {})) {
    const s = Object.hasOwn(tb.authServices, service)
      ? tb.authServices[service]
      : undefined;
    if (!s)
      throw new UsageError(
        `an identity was given for ${service}, which is not an authService. Auth services: ${Object.keys(tb.authServices).join(", ") || "none"}`,
      );
    claims.set(service, await verifyToken(s, token));
    if (s.authorizationServer?.startsWith("http:"))
      warnings.push(
        `authService ${service}: its keys were fetched over plain HTTP from ${s.authorizationServer}`,
      );
  }
  const offered = offeredTools(tb, opts);
  const byName = new Map(offered.map((t) => [t.name, t]));

  // The catalog reads of template parameters, kept for the run: the tables of each source, and the column names of
  // each table. A read that fails is not kept, so that a later call reads again.
  const reads = new Map<string, Promise<unknown>>();
  const once = <T>(key: string, read: () => Promise<T>): Promise<T> => {
    let p = reads.get(key) as Promise<T> | undefined;
    if (!p) {
      p = read();
      reads.set(key, p);
      p.catch(() => reads.delete(key));
    }
    return p;
  };
  const tablesOf = (source: string, catalog: CatalogReader) =>
    once(`${source}\0`, () => catalog.tables());
  const columnsOf = (source: string, t: CatalogTable, catalog: CatalogReader) =>
    once(
      `${source}\0${t.schema}.${t.name}`,
      async () =>
        new Set(
          (await catalog.columns(`${t.schema}.${t.name}`)).map((c) => c.name),
        ),
    );

  type Given = {
    p: TemplateParameter;
    v: string;
    parts: string[];
    stored: string;
  };
  /**
   * Check the template parameters' values against the catalog with a bounded number of reads: the source's tables
   * once, then, for a value that is not a table, the columns of the tables the call reads, which are those that a
   * template parameter names and those whose name the statement holds. Tables are matched first, whatever order the
   * parameters are declared in, so a column can belong to a table that another parameter names.
   */
  const checkNames = async (
    tool: NamedTool,
    given: Given[],
    catalog: CatalogReader,
  ) => {
    const tables = await tablesOf(tool.source, catalog);
    const read = new Set<CatalogTable>();
    const columns: Given[] = [];
    for (const g of given) {
      const t = tables.find(
        (x) => x.name === g.stored || `${x.schema}.${x.name}` === g.stored,
      );
      if (t) read.add(t);
      else if (g.parts.length === 1) columns.push(g);
      else
        badArgs(
          tool.name,
          `${g.p.name}: ${JSON.stringify(g.v)} is not a table of source ${tool.source}`,
        );
    }
    if (!columns.length) return;
    for (const t of tables)
      if (
        new RegExp(`(^|[^\\w$])${escapeRe(t.name)}([^\\w$]|$)`, "i").test(
          tool.statement,
        )
      )
        read.add(t);
    for (const g of columns) {
      let found = false;
      for (const t of read) {
        found = (await columnsOf(tool.source, t, catalog)).has(g.stored);
        if (found) break;
      }
      if (!found)
        badArgs(
          tool.name,
          `${g.p.name}: ${JSON.stringify(g.v)} is not a table of source ${tool.source}, nor a column of a table the tool reads`,
        );
    }
  };

  return {
    visible: offered.map((t) => ({ name: t.name, source: t.source })),
    warnings,
    async prepare(name, source, values, card, catalog) {
      const tool = byName.get(name);
      if (tool && tool.source !== source)
        throw new UsageError(
          `tools.${name} runs on source ${tool.source}, not ${source}`,
          "SCRIPT_BAD_STATEMENT",
        );
      if (!tool)
        throw new UsageError(
          `there is no tool ${name} in this run. Tools: ${[...byName.keys()].join(", ") || "none"}`,
          "SCRIPT_BAD_STATEMENT",
        );
      const given = values === undefined || values === null ? {} : values;
      if (typeof given !== "object" || Array.isArray(given))
        return badArgs(
          name,
          "pass the parameters as one object, such as { name: value }",
        );
      const args = given as Record<string, unknown>;
      const declared = new Set([
        ...tool.parameters.map((p) => p.name),
        ...tool.templateParameters.map((p) => p.name),
      ]);
      for (const k of Object.keys(args)) {
        if (!declared.has(k))
          badArgs(
            name,
            `it has no parameter ${k}. Parameters: ${
              tool.parameters
                .filter((p) => !p.claims)
                .map((p) => p.name)
                .concat(tool.templateParameters.map((p) => p.name))
                .join(", ") || "none"
            }`,
          );
        if (tool.parameters.find((p) => p.name === k)?.claims)
          badArgs(
            name,
            `${k} is filled from the run's identity, and a script cannot pass it`,
          );
      }
      if (
        tool.authRequired.length &&
        !tool.authRequired.some((s) => claims.has(s))
      )
        authRequired(
          name,
          `the tool needs a verified token from ${tool.authRequired.join(" or ")}, and the run has none`,
        );

      const params = tool.parameters.map((p) => {
        if (p.claims) {
          const from = p.claims.find((c) => claims.has(c.service));
          if (!from)
            return authRequired(
              name,
              `${p.name} is filled from a token of ${p.claims.map((c) => c.service).join(" or ")}, and the run has none`,
            );
          const v = claims.get(from.service)![from.field];
          if (v === undefined)
            return authRequired(
              name,
              `the token of ${from.service} has no claim ${from.field}, which fills ${p.name}`,
            );
          // A claim's value passes every check its parameter declares, as a value from the script does. The message
          // names the check and not the value, which belongs to the token.
          const why = valueProblem(p, v);
          if (why)
            return authRequired(
              name,
              `the claim ${from.field} of the token of ${from.service} fails the ${why.rule} check of ${p.name}`,
            );
          return v;
        }
        const v = args[p.name];
        if (v === undefined || v === null) {
          if (p.default !== undefined) return p.default;
          if (!p.required) return null;
          return badArgs(name, `${p.name} is required`);
        }
        const why = valueProblem(p, v);
        if (why) badArgs(name, why.message);
        return v;
      });

      const refs = templateRefs(tool.statement).names;
      const names: Given[] = [];
      for (const p of tool.templateParameters) {
        let v = args[p.name];
        if (v === undefined || v === null) {
          if (p.default !== undefined) v = p.default;
          else if (refs.includes(p.name))
            badArgs(name, `${p.name} is required`);
          else continue;
        }
        if (typeof v !== "string" || !v || v.includes("\0"))
          return badArgs(
            name,
            `${p.name} must be the name of a table or a column`,
          );
        const why = listProblem(p, v);
        if (why) badArgs(name, `${p.name}: ${why.message}`);
        const { parts, stored } = nameParts(v, card);
        if (parts.length > 2 || parts.some((x) => !x))
          badArgs(
            name,
            `${p.name}: ${JSON.stringify(v)} is not a name of a table, schema.table, or a column`,
          );
        names.push({ p, v, parts, stored: stored.join(".") });
      }
      if (catalog && names.length) await checkNames(tool, names, catalog);

      let text = tool.statement;
      for (const g of names) {
        const id = render({ card, fragments: undefined as never }, [
          { f: "id", args: g.parts },
        ]).text;
        text = text.replace(
          new RegExp(`\\{\\{\\s*\\.${g.p.name}\\s*\\}\\}`, "g"),
          () => id,
        );
      }
      // One trailing semicolon, as Toolbox's examples write, is dropped: the bridge may wrap the statement.
      text = text.trim().replace(/;\s*$/, "").trimEnd();
      return { text, params };
    },
  };
}

/** One tool as an MCP server lists it: its parameters as a JSON Schema, without the ones the identity fills. */
export interface ToolListing {
  name: string;
  description: string;
  source: string;
  /** A JSON Schema of the object the tool takes. */
  parameters: {
    type: "object";
    properties: Record<string, Record<string, unknown>>;
    required: string[];
    additionalProperties: false;
  };
  /** The toolsets (and groups) that hold the tool. */
  toolsets: string[];
  /** The auth services of which a call needs one verified token: authRequired, and the services that fill a parameter. */
  authRequired: string[];
}

const JSON_TYPE: Record<BasicType, string> = {
  string: "string",
  integer: "integer",
  float: "number",
  boolean: "boolean",
};

/** The tools of a toolbox, or of one of its toolsets, for an MCP server to list. */
export function listTools(
  tb: Toolbox,
  opts: { toolset?: string } = {},
): ToolListing[] {
  return toolsetTools(tb, opts.toolset).map((t) => {
    const properties: Record<string, Record<string, unknown>> = {};
    const required: string[] = [];
    for (const p of t.parameters) {
      if (p.claims) continue;
      const schema: Record<string, unknown> =
        p.type === "array"
          ? { type: "array", items: { type: JSON_TYPE[p.items!.type] } }
          : { type: JSON_TYPE[p.type as BasicType] };
      if (p.description) schema.description = p.description;
      if (p.default !== undefined) schema.default = p.default;
      if (p.minValue !== undefined) schema.minimum = p.minValue;
      if (p.maxValue !== undefined) schema.maximum = p.maxValue;
      properties[p.name] = schema;
      if (p.required) required.push(p.name);
    }
    // A template parameter that the statement uses needs a value to write a name in its place, so without a default
    // it is required even when the file says required: false, as prepare() treats it.
    const refs = templateRefs(t.statement).names;
    for (const p of t.templateParameters) {
      properties[p.name] = {
        type: "string",
        ...(p.description ? { description: p.description } : {}),
        ...(p.default !== undefined ? { default: p.default } : {}),
      };
      if (p.default === undefined && (p.required || refs.includes(p.name)))
        required.push(p.name);
    }
    const auth = [
      ...new Set([
        ...t.authRequired,
        ...t.parameters.flatMap((p) => p.claims?.map((c) => c.service) ?? []),
      ]),
    ];
    return {
      name: t.name,
      description: t.description,
      source: t.source,
      parameters: {
        type: "object",
        properties,
        required,
        additionalProperties: false,
      },
      toolsets: Object.entries(tb.toolsets)
        .filter(([, tools]) => tools.includes(t.name))
        .map(([n]) => n),
      authRequired: auth,
    };
  });
}

/** The environment variable that holds the token of an auth service for the MCP server: NF_AUTH_ and the name in upper case, with - as _. */
export const authEnvName = (service: string) =>
  `NF_AUTH_${service.toUpperCase().replace(/[^A-Z0-9_]/g, "_")}`;

/**
 * The identity in environment variables NF_AUTH_<SERVICE>, one per auth service. Two services whose names map to
 * the same variable cannot be told apart, so that is a configuration error.
 */
export function identityFromEnv(
  tb: Toolbox,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const seen = new Map<string, string>();
  const out: Record<string, string> = {};
  for (const name of Object.keys(tb.authServices)) {
    const v = authEnvName(name);
    if (seen.has(v))
      throw new UsageError(
        `the auth services ${seen.get(v)} and ${name} both read their token from ${v}`,
        "BAD_CONFIG",
      );
    seen.set(v, name);
    if (env[v]) out[name] = env[v]!;
  }
  return out;
}
