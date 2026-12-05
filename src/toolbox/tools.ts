// Named tools in a run. bindTools verifies the run's identity once, before the script starts, and returns what
// the bridge needs: the tools the run may call, and prepare(), which turns a script's tools.<name>({...}) into the
// statement and the values to bind. The bridge then runs that statement like a sql call, under the guard, the
// budgets and the journal. Verified claims live only in this closure: the sandbox never sees them, and the evidence
// holds a claim's value only where a parameter binds it.
import type { JWTPayload } from "jose";
import type { Adapter, DialectCard } from "../../spec/adapter.js";
import { StopError, UsageError } from "../runtime/errors.js";
import { render } from "../runtime/render.js";
import { verifyToken } from "./auth.js";
import { type BasicType, fitsType, type NamedTool, type TemplateParameter, templateRefs, type Toolbox, type ToolParameter } from "./load.js";

export interface BindOptions {
  /** A token for each auth service the run acts for, by service name. */
  identity?: Record<string, string>;
  /** Limit the run to the tools of this toolset. */
  toolset?: string;
  /** The run's sources. A tool whose source the run does not have is not offered. */
  sources: string[];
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
   * The statement and values of one call. `adapter` is the source's adapter, used to check template parameters
   * against the catalog; a replay has none and skips that check, because it sends nothing.
   */
  prepare(name: string, source: string, values: unknown, card: DialectCard, adapter: Adapter | undefined): Promise<PreparedTool>;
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
  const names = tb.toolsets[toolset];
  if (!names) throw new UsageError(`no toolset ${toolset}. Toolsets: ${Object.keys(tb.toolsets).join(", ") || "none"}`);
  return names.map((n) => tb.tools[n]!);
}

/**
 * Whether a value passes allowedValues and excludedValues. An entry matches a value equal to it, or, read as a
 * regular expression, the whole value. An allowed list admits only matching values, and an excluded list refuses them.
 */
function listProblem(p: { allowedValues?: string[]; excludedValues?: string[] }, v: unknown): string | null {
  const text = typeof v === "string" ? v : JSON.stringify(v);
  const matches = (entry: string) => entry === text || new RegExp(`^(?:${entry})$`).test(text);
  if (p.allowedValues && !p.allowedValues.some(matches)) return `${JSON.stringify(v)} is not among its allowed values`;
  if (p.excludedValues?.some(matches)) return `${JSON.stringify(v)} is among its excluded values`;
  return null;
}

function checkValue(tool: string, p: ToolParameter, v: unknown): void {
  if (p.type === "array") {
    if (!Array.isArray(v)) badArgs(tool, `${p.name} must be an array of ${p.items!.type}`);
    (v as unknown[]).forEach((x, i) => {
      if (!fitsType(p.items!.type, x)) badArgs(tool, `${p.name}[${i}] must be of type ${p.items!.type}`);
    });
    for (const x of v as unknown[]) {
      const why = listProblem(p, x);
      if (why) badArgs(tool, `${p.name}: ${why}`);
    }
    return;
  }
  if (!fitsType(p.type as BasicType, v)) badArgs(tool, `${p.name} must be of type ${p.type}, not ${JSON.stringify(v)}`);
  if (p.minValue !== undefined && (v as number) < p.minValue) badArgs(tool, `${p.name} must be at least ${p.minValue}`);
  if (p.maxValue !== undefined && (v as number) > p.maxValue) badArgs(tool, `${p.name} must be at most ${p.maxValue}`);
  const why = listProblem(p, v);
  if (why) badArgs(tool, `${p.name}: ${why}`);
}

const PLAIN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The parts of a name as sql.id takes them, and as the catalog stores them after the engine folds a plain name. */
function nameParts(value: string, card: DialectCard): { parts: string[]; stored: string[] } {
  const parts = value.split(".");
  const fold = card.identifiers.unquotedFold;
  const stored = parts.map((n) => (!PLAIN.test(n) ? n : fold === "lower" ? n.toLowerCase() : fold === "upper" ? n.toUpperCase() : n));
  return { parts, stored };
}

/** Verify the run's identity and bind the toolbox's tools to the run. */
export async function bindTools(tb: Toolbox, opts: BindOptions): Promise<BoundTools> {
  // What the files skipped when they loaded, such as a prompt, belongs in the envelope of every run that uses them.
  const warnings: string[] = [...tb.warnings];
  const claims = new Map<string, JWTPayload>();
  for (const [service, token] of Object.entries(opts.identity ?? {})) {
    const s = tb.authServices[service];
    if (!s) throw new UsageError(`an identity was given for ${service}, which is not an authService. Auth services: ${Object.keys(tb.authServices).join(", ") || "none"}`);
    claims.set(service, await verifyToken(s, token));
    if (s.authorizationServer?.startsWith("http:")) warnings.push(`authService ${service}: its keys were fetched over plain HTTP from ${s.authorizationServer}`);
  }
  const offered = toolsetTools(tb, opts.toolset).filter((t) => opts.sources.includes(t.source));
  const byName = new Map(offered.map((t) => [t.name, t]));
  /** Table and column names per source, read once per run for template parameters. */
  const names = new Map<string, Promise<Set<string>>>();
  const catalogNames = (source: string, adapter: Adapter) => {
    let p = names.get(source);
    if (!p) {
      p = (async () => {
        const out = new Set<string>();
        for (const t of await adapter.catalog.tables()) {
          out.add(t.name);
          out.add(`${t.schema}.${t.name}`);
          for (const c of await adapter.catalog.columns(`${t.schema}.${t.name}`)) out.add(c.name);
        }
        return out;
      })();
      names.set(source, p);
    }
    return p;
  };

  const template = async (tool: NamedTool, p: TemplateParameter, v: unknown, card: DialectCard, adapter: Adapter | undefined) => {
    if (typeof v !== "string" || !v || v.includes("\0")) return badArgs(tool.name, `${p.name} must be the name of a table or a column`);
    const why = listProblem(p, v);
    if (why) badArgs(tool.name, `${p.name}: ${why}`);
    const { parts, stored } = nameParts(v, card);
    if (parts.length > 2 || parts.some((x) => !x)) badArgs(tool.name, `${p.name}: ${JSON.stringify(v)} is not a name of a table, schema.table, or a column`);
    if (adapter && !(await catalogNames(tool.source, adapter)).has(stored.join(".")))
      badArgs(tool.name, `${p.name}: ${JSON.stringify(v)} is not a table or a column of source ${tool.source}`);
    return render({ card, fragments: undefined as never }, [{ f: "id", args: parts }]).text;
  };

  return {
    visible: offered.map((t) => ({ name: t.name, source: t.source })),
    warnings,
    async prepare(name, source, values, card, adapter) {
      const tool = byName.get(name);
      if (tool && tool.source !== source) throw new UsageError(`tools.${name} runs on source ${tool.source}, not ${source}`, "SCRIPT_BAD_STATEMENT");
      if (!tool) throw new UsageError(`there is no tool ${name} in this run. Tools: ${[...byName.keys()].join(", ") || "none"}`, "SCRIPT_BAD_STATEMENT");
      const given = values === undefined || values === null ? {} : values;
      if (typeof given !== "object" || Array.isArray(given)) return badArgs(name, "pass the parameters as one object, such as { name: value }");
      const args = given as Record<string, unknown>;
      const declared = new Set([...tool.parameters.map((p) => p.name), ...tool.templateParameters.map((p) => p.name)]);
      for (const k of Object.keys(args)) {
        if (!declared.has(k)) badArgs(name, `it has no parameter ${k}. Parameters: ${tool.parameters.filter((p) => !p.claims).map((p) => p.name).concat(tool.templateParameters.map((p) => p.name)).join(", ") || "none"}`);
        if (tool.parameters.find((p) => p.name === k)?.claims) badArgs(name, `${k} is filled from the run's identity, and a script cannot pass it`);
      }
      if (tool.authRequired.length && !tool.authRequired.some((s) => claims.has(s)))
        authRequired(name, `the tool needs a verified token from ${tool.authRequired.join(" or ")}, and the run has none`);

      const params = tool.parameters.map((p) => {
        if (p.claims) {
          const from = p.claims.find((c) => claims.has(c.service));
          if (!from) return authRequired(name, `${p.name} is filled from a token of ${p.claims.map((c) => c.service).join(" or ")}, and the run has none`);
          const v = claims.get(from.service)![from.field];
          if (v === undefined) return authRequired(name, `the token of ${from.service} has no claim ${from.field}, which fills ${p.name}`);
          const fits = p.type === "array" ? Array.isArray(v) && v.every((x) => fitsType(p.items!.type, x)) : fitsType(p.type as BasicType, v);
          if (!fits) return authRequired(name, `the claim ${from.field} of the token of ${from.service} is not of type ${p.type}, which ${p.name} needs`);
          return v;
        }
        const v = args[p.name];
        if (v === undefined || v === null) {
          if (p.default !== undefined) return p.default;
          if (!p.required) return null;
          return badArgs(name, `${p.name} is required`);
        }
        checkValue(name, p, v);
        return v;
      });

      let text = tool.statement;
      for (const p of tool.templateParameters) {
        let v = args[p.name];
        if (v === undefined || v === null) {
          if (p.default !== undefined) v = p.default;
          else if (templateRefs(tool.statement).names.includes(p.name)) badArgs(name, `${p.name} is required`);
          else continue;
        }
        const id = await template(tool, p, v, card, adapter);
        text = text.replace(new RegExp(`\\{\\{\\s*\\.${p.name}\\s*\\}\\}`, "g"), () => id);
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
  parameters: { type: "object"; properties: Record<string, Record<string, unknown>>; required: string[]; additionalProperties: false };
  /** The toolsets (and groups) that hold the tool. */
  toolsets: string[];
  /** The auth services of which a call needs one verified token: authRequired, and the services that fill a parameter. */
  authRequired: string[];
}

const JSON_TYPE: Record<BasicType, string> = { string: "string", integer: "integer", float: "number", boolean: "boolean" };

/** The tools of a toolbox, or of one of its toolsets, for an MCP server to list. */
export function listTools(tb: Toolbox, opts: { toolset?: string } = {}): ToolListing[] {
  return toolsetTools(tb, opts.toolset).map((t) => {
    const properties: Record<string, Record<string, unknown>> = {};
    const required: string[] = [];
    for (const p of t.parameters) {
      if (p.claims) continue;
      const schema: Record<string, unknown> = p.type === "array" ? { type: "array", items: { type: JSON_TYPE[p.items!.type] } } : { type: JSON_TYPE[p.type as BasicType] };
      if (p.description) schema.description = p.description;
      if (p.default !== undefined) schema.default = p.default;
      if (p.minValue !== undefined) schema.minimum = p.minValue;
      if (p.maxValue !== undefined) schema.maximum = p.maxValue;
      properties[p.name] = schema;
      if (p.required) required.push(p.name);
    }
    for (const p of t.templateParameters) {
      properties[p.name] = { type: "string", ...(p.description ? { description: p.description } : {}), ...(p.default !== undefined ? { default: p.default } : {}) };
      if (p.required && p.default === undefined) required.push(p.name);
    }
    const auth = [...new Set([...t.authRequired, ...t.parameters.flatMap((p) => p.claims?.map((c) => c.service) ?? [])])];
    return {
      name: t.name, description: t.description, source: t.source,
      parameters: { type: "object", properties, required, additionalProperties: false },
      toolsets: Object.entries(tb.toolsets).filter(([, tools]) => tools.includes(t.name)).map(([n]) => n),
      authRequired: auth,
    };
  });
}

/** The environment variable that holds the token of an auth service for the MCP server: NF_AUTH_ and the name in upper case, with - as _. */
export const authEnvName = (service: string) => `NF_AUTH_${service.toUpperCase().replace(/[^A-Z0-9_]/g, "_")}`;

/**
 * The identity in environment variables NF_AUTH_<SERVICE>, one per auth service. Two services whose names map to
 * the same variable cannot be told apart, so that is a configuration error.
 */
export function identityFromEnv(tb: Toolbox, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const seen = new Map<string, string>();
  const out: Record<string, string> = {};
  for (const name of Object.keys(tb.authServices)) {
    const v = authEnvName(name);
    if (seen.has(v)) throw new UsageError(`the auth services ${seen.get(v)} and ${name} both read their token from ${v}`, "BAD_CONFIG");
    seen.set(v, name);
    if (env[v]) out[name] = env[v]!;
  }
  return out;
}
