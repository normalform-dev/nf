// Reading an MCP Toolbox tools.yaml as it is. The file is Toolbox's flat format: YAML documents separated by
// ---, each with a kind, a name and, for most kinds, a type. Sources, tools, toolsets (and groups) and auth
// services map to Normal Form; a document of any other kind is reported in a warning and skipped. Anything that
// would change what a tool does and that nf cannot honour stops the load with BAD_CONFIG, so that a tool never
// runs with a check its author wrote silently dropped.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseAllDocuments } from "yaml";
import type { PostgresConfig } from "../adapters/postgres/index.js";
import { UsageError } from "../runtime/errors.js";
import { lex } from "../runtime/lexer.js";

export type BasicType = "string" | "integer" | "float" | "boolean";
export type ParamType = BasicType | "array";

/** A tool parameter as Toolbox declares it. */
export interface ToolParameter {
  name: string;
  type: ParamType;
  description: string;
  /** False when the parameter has a default or says required: false. */
  required: boolean;
  /** Present when the file gives a default that is not null. */
  default?: unknown;
  /** For type array: the type of each item. */
  items?: { type: BasicType };
  allowedValues?: string[];
  excludedValues?: string[];
  minValue?: number;
  maxValue?: number;
  /**
   * The token claims this parameter is filled from, in order (Toolbox's authServices on a parameter). The host
   * fills it from the first service the run holds a verified token for, and the script may not pass it.
   */
  claims?: { service: string; field: string }[];
}

/** A template parameter. nf accepts only one that names an identifier, written as {{.name}} in the statement. */
export interface TemplateParameter {
  name: string;
  description: string;
  required: boolean;
  default?: string;
  allowedValues?: string[];
  excludedValues?: string[];
}

/** A kind: tool of type postgres-sql. */
export interface NamedTool {
  name: string;
  description: string;
  source: string;
  /** The statement as the file writes it, with $1, $2 ... for the parameters and {{.name}} for template parameters. */
  statement: string;
  parameters: ToolParameter[];
  templateParameters: TemplateParameter[];
  /** The auth services of which the run must hold one verified token to call the tool. Empty: none. */
  authRequired: string[];
  /** The file the tool came from. */
  file: string;
}

export interface AuthService {
  name: string;
  type: "generic" | "google";
  /** generic: the expected aud claim. */
  audience?: string;
  /** generic: the base URL whose /.well-known/openid-configuration names the key set. */
  authorizationServer?: string;
  /** google: the client id, which must be the token's audience. */
  clientId?: string;
  /** generic: scopes the token's scope claim must hold. */
  scopesRequired?: string[];
}

/** A kind: source of type postgres, with its connection fields as Toolbox writes them. */
export interface ToolboxSource {
  name: string;
  type: "postgres";
  host: string;
  port: number;
  database: string;
  user: string;
  password?: string;
  queryParams?: Record<string, string>;
  /** Seconds, as Toolbox writes it. */
  connectTimeout?: number;
  file: string;
}

export interface Toolbox {
  files: string[];
  sources: Record<string, ToolboxSource>;
  tools: Record<string, NamedTool>;
  /** kind: toolset, and the tools of kind: group, by name. */
  toolsets: Record<string, string[]>;
  authServices: Record<string, AuthService>;
  /** Documents skipped and fields ignored, for a person to read. */
  warnings: string[];
}

/** Toolbox's rule for a name, from MCP's naming guidance: 1 to 128 letters, digits, _, - and dots. */
const NAME = /^[A-Za-z0-9_.-]{1,128}$/;
/** nf's own rule for a source name, which a script passes to source(name). */
const SOURCE_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const BASIC = new Set(["string", "integer", "float", "boolean"]);
/** Kinds Toolbox has that nf does not use. They are skipped with a warning. */
const SKIPPED_KINDS = new Set([
  "prompt",
  "resource",
  "resourceTemplate",
  "embeddingModel",
]);
/** Fields of a tool that only describe it to an MCP client. nf ignores them without a warning. */
const TOOL_COSMETIC = new Set(["annotations", "ui"]);
const TOOL_FIELDS = new Set([
  "kind",
  "name",
  "type",
  "source",
  "description",
  "statement",
  "parameters",
  "templateParameters",
  "authRequired",
  ...TOOL_COSMETIC,
]);
const PARAM_FIELDS = new Set([
  "name",
  "type",
  "description",
  "required",
  "default",
  "items",
  "allowedValues",
  "excludedValues",
  "minValue",
  "maxValue",
  "authServices",
  "authSources",
  "escape",
  "secure",
]);
const SOURCE_FIELDS = new Set([
  "kind",
  "name",
  "type",
  "host",
  "port",
  "database",
  "user",
  "password",
  "queryParams",
  "queryExecMode",
  "sqlCommenter",
  "connectTimeout",
  "readOnly",
]);

const bad = (file: string, message: string): never => {
  throw new UsageError(`${file}: ${message}`, "BAD_CONFIG");
};

// Toolbox's own pattern: ${NAME} or ${NAME:default}. A variable that is unset or empty takes the default; with no
// default it stops the load. ${NAME:} is an optional variable whose default is the empty string.
const ENV = /\$\{(\w+)(:([^}]*))?\}/g;

/**
 * Fill in ${NAME} and ${NAME:default} in every string value. Toolbox replaces them in the file's text before it
 * parses the YAML; nf replaces them in each parsed string instead, so that a value from the environment can never
 * add YAML structure, such as a second field, to the file. A reference inside a YAML comment is ignored either way.
 */
export function expandEnv(
  v: unknown,
  file: string,
  env: NodeJS.ProcessEnv = process.env,
): unknown {
  if (typeof v === "string")
    return v.replace(
      ENV,
      (
        _m,
        name: string,
        hasDefault: string | undefined,
        dflt: string | undefined,
      ) => {
        const val = env[name];
        if (val !== undefined && val !== "") return val;
        if (hasDefault !== undefined) return dflt ?? "";
        return bad(
          file,
          `the environment variable ${name} is not set, and \${${name}} has no default`,
        );
      },
    );
  if (Array.isArray(v)) return v.map((x) => expandEnv(x, file, env));
  if (v && typeof v === "object")
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [k, expandEnv(x, file, env)]),
    );
  return v;
}

const isMap = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const str = (
  file: string,
  where: string,
  v: unknown,
  required = true,
): string | undefined => {
  if (v === undefined || v === null)
    return required ? bad(file, `${where} is missing`) : undefined;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (typeof v !== "string") return bad(file, `${where} must be a string`);
  return v;
};
const strList = (
  file: string,
  where: string,
  v: unknown,
): string[] | undefined => {
  if (v === undefined || v === null) return undefined;
  if (
    !Array.isArray(v) ||
    v.some(
      (x) =>
        typeof x !== "string" &&
        typeof x !== "number" &&
        typeof x !== "boolean",
    )
  )
    return bad(file, `${where} must be a list of strings`);
  return v.map(String);
};
const num = (file: string, where: string, v: unknown): number | undefined => {
  if (v === undefined || v === null) return undefined;
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n))
    return bad(file, `${where} must be a number`);
  return n;
};
const bool = (file: string, where: string, v: unknown): boolean | undefined => {
  if (v === undefined || v === null) return undefined;
  if (v === true || v === "true") return true;
  if (v === false || v === "false") return false;
  return bad(file, `${where} must be true or false`);
};

/** Check a value against a declared basic type. The same check serves defaults here and values at call time. */
export function fitsType(type: BasicType, v: unknown): boolean {
  if (type === "string") return typeof v === "string";
  if (type === "integer")
    return typeof v === "number" && Number.isSafeInteger(v);
  if (type === "float") return typeof v === "number" && Number.isFinite(v);
  return typeof v === "boolean";
}

function parameter(file: string, where: string, p: unknown): ToolParameter {
  if (!isMap(p)) return bad(file, `${where} must be a map`);
  const name = str(file, `${where}.name`, p.name)!;
  where = `${where} (${name})`;
  for (const k of Object.keys(p))
    if (!PARAM_FIELDS.has(k))
      bad(file, `${where}: nf does not know the field ${k}`);
  const type = str(file, `${where}.type`, p.type)!;
  if (type === "map")
    bad(file, `${where}: nf does not support parameters of type map`);
  if (!BASIC.has(type) && type !== "array")
    bad(
      file,
      `${where}.type ${JSON.stringify(type)}: use string, integer, float, boolean or array`,
    );
  // A secure parameter is supplied by the calling application out of band (MCP's secureArguments). nf has no such
  // channel yet, and binding it from the script would hand the model the value Toolbox keeps from it.
  if (p.secure === true)
    bad(file, `${where}: secure parameters are not supported yet`);
  if (p.escape !== undefined)
    bad(file, `${where}: escape applies only to a template parameter`);
  const out: ToolParameter = {
    name,
    type: type as ParamType,
    description: str(file, `${where}.description`, p.description, false) ?? "",
    required: true,
  };
  if (type === "array") {
    if (!isMap(p.items)) bad(file, `${where}: an array parameter needs items`);
    const itemType = str(
      file,
      `${where}.items.type`,
      (p.items as Record<string, unknown>).type,
    )!;
    if (!BASIC.has(itemType))
      bad(
        file,
        `${where}.items.type ${JSON.stringify(itemType)}: an item is a string, integer, float or boolean`,
      );
    out.items = { type: itemType as BasicType };
  }
  const required = bool(file, `${where}.required`, p.required);
  // Toolbox reads default: null as no default at all, so the parameter stays required.
  if (p.default !== undefined && p.default !== null) {
    const ok =
      type === "array"
        ? Array.isArray(p.default) &&
          p.default.every((x) => fitsType(out.items!.type, x))
        : fitsType(type as BasicType, p.default);
    if (!ok)
      bad(
        file,
        `${where}.default ${JSON.stringify(p.default)} is not of type ${type}`,
      );
    out.default = p.default;
    out.required = false;
  } else if (required === false) out.required = false;
  const allowed = strList(file, `${where}.allowedValues`, p.allowedValues);
  const excluded = strList(file, `${where}.excludedValues`, p.excludedValues);
  if (allowed) out.allowedValues = allowed;
  if (excluded) out.excludedValues = excluded;
  for (const re of [...(allowed ?? []), ...(excluded ?? [])]) {
    try {
      new RegExp(re);
    } catch {
      bad(file, `${where}: ${JSON.stringify(re)} is not a regular expression`);
    }
  }
  const min = num(file, `${where}.minValue`, p.minValue);
  const max = num(file, `${where}.maxValue`, p.maxValue);
  if (
    (min !== undefined || max !== undefined) &&
    type !== "integer" &&
    type !== "float"
  )
    bad(file, `${where}: minValue and maxValue apply to integer and float`);
  if (min !== undefined) out.minValue = min;
  if (max !== undefined) out.maxValue = max;
  // authSources is the older name of authServices, which Toolbox still reads.
  const auth = p.authServices ?? p.authSources;
  if (auth !== undefined && auth !== null) {
    if (!Array.isArray(auth) || !auth.length)
      bad(file, `${where}.authServices must be a list of { name, field }`);
    out.claims = (auth as unknown[]).map((a, i) => {
      if (!isMap(a))
        return bad(
          file,
          `${where}.authServices[${i}] must be a map with name and field`,
        );
      return {
        service: str(file, `${where}.authServices[${i}].name`, a.name)!,
        field: str(file, `${where}.authServices[${i}].field`, a.field)!,
      };
    });
    // The value comes from the token, so a default would let a call without a token run as somebody.
    if (!out.required)
      bad(
        file,
        `${where}: a parameter filled from a token claim cannot be optional or have a default`,
      );
  }
  return out;
}

const TEMPLATE = /\{\{([\s\S]*?)\}\}/g;
const TEMPLATE_REF = /^\s*\.([A-Za-z_][A-Za-z0-9_]*)\s*$/;

function templateParameter(
  file: string,
  where: string,
  p: unknown,
): TemplateParameter {
  if (!isMap(p)) return bad(file, `${where} must be a map`);
  const name = str(file, `${where}.name`, p.name)!;
  where = `${where} (${name})`;
  // Toolbox writes a template parameter into the statement's text, which is open to SQL injection. nf accepts one
  // only as a name, which it checks against the catalog and quotes as sql.id does; anything else fails to load.
  if (p.type !== "string")
    bad(
      file,
      `${where}: nf accepts a template parameter only as an identifier, of type string`,
    );
  for (const k of Object.keys(p))
    if (
      ![
        "name",
        "type",
        "description",
        "required",
        "default",
        "allowedValues",
        "excludedValues",
        "escape",
      ].includes(k)
    )
      bad(file, `${where}: nf does not know the field ${k}`);
  const out: TemplateParameter = {
    name,
    description: str(file, `${where}.description`, p.description, false) ?? "",
    required: true,
  };
  if (p.default !== undefined && p.default !== null) {
    if (typeof p.default !== "string")
      bad(file, `${where}.default must be a string`);
    out.default = p.default as string;
    out.required = false;
  } else if (bool(file, `${where}.required`, p.required) === false)
    out.required = false;
  const allowed = strList(file, `${where}.allowedValues`, p.allowedValues);
  const excluded = strList(file, `${where}.excludedValues`, p.excludedValues);
  if (allowed) out.allowedValues = allowed;
  if (excluded) out.excludedValues = excluded;
  return out;
}

/**
 * Words that make a statement that starts as a read write: a data-modifying WITH holds INSERT, UPDATE, DELETE or
 * MERGE, and SELECT ... INTO creates a table. A utility command such as COPY or DROP cannot stand inside a query.
 */
const WRITE_WORDS = new Set(["INSERT", "DELETE", "MERGE", "INTO"]);
const READ_STARTS = new Set(["SELECT", "WITH", "VALUES", "TABLE"]);

/**
 * Why a statement is not a read, or null. A named tool runs on the read path, so a statement that writes is refused
 * when the file loads; changes go through propose. The check reads the statement with nf's SQL lexer, so a word
 * inside a string or a comment does not count: the statement must start with SELECT, WITH, VALUES or TABLE, hold
 * one statement only, and use none of the words that write, as a data-modifying WITH or SELECT ... INTO does. UPDATE
 * is allowed only in FOR UPDATE and FOR NO KEY UPDATE, which lock and do not write. This is a check of intent: the
 * reading identity and the engine's read-only session are what actually stop a write.
 */
export function writeProblem(statement: string): string | null {
  // A template parameter stands for a name.
  const tokens = lex(statement.replace(TEMPLATE, " x "), {
    quote: '"',
    dollarQuotes: true,
  });
  let i = 0;
  while (
    tokens[i]?.kind === "punct" &&
    (tokens[i] as { text: string }).text === "("
  )
    i++;
  const first = tokens[i];
  if (
    !first ||
    first.kind !== "word" ||
    first.quoted ||
    !READ_STARTS.has(first.text.toUpperCase())
  )
    return "it does not start with SELECT, WITH, VALUES or TABLE";
  for (let j = 0; j < tokens.length; j++) {
    const t = tokens[j]!;
    if (t.kind === "punct" && t.text === ";" && tokens.slice(j + 1).length)
      return "it holds more than one statement";
    if (t.kind !== "word" || t.quoted) continue;
    const w = t.text.toUpperCase();
    if (WRITE_WORDS.has(w)) return `it uses ${w}`;
    if (w === "UPDATE") {
      const prev = tokens[j - 1];
      const prevWord =
        prev?.kind === "word" && !prev.quoted ? prev.text.toUpperCase() : "";
      if (prevWord !== "FOR" && prevWord !== "KEY") return "it uses UPDATE";
    }
  }
  return null;
}

/** The names of the template parameters a statement uses, or the text of the first use that is not {{.name}}. */
export function templateRefs(statement: string): {
  names: string[];
  badUse?: string;
} {
  const names: string[] = [];
  for (const m of statement.matchAll(TEMPLATE)) {
    const ref = TEMPLATE_REF.exec(m[1]!);
    if (!ref) return { names, badUse: m[0] };
    names.push(ref[1]!);
  }
  return { names };
}

function tool(
  file: string,
  d: Record<string, unknown>,
  name: string,
): NamedTool {
  const where = `tool ${name}`;
  const type = str(file, `${where}: type`, d.type)!;
  if (type !== "postgres-sql")
    bad(
      file,
      `${where}: nf runs tools of type postgres-sql, not ${JSON.stringify(type)}`,
    );
  for (const k of Object.keys(d)) {
    if (TOOL_FIELDS.has(k)) continue;
    // Tool-level scopes belong to Toolbox's MCP-wide authorization, which nf does not support.
    if (k === "scopesRequired")
      bad(
        file,
        `${where}: scopesRequired belongs to MCP authorization (mcpEnabled), which nf does not support`,
      );
    bad(file, `${where}: nf does not know the field ${k}`);
  }
  const statement = str(file, `${where}: statement`, d.statement)!;
  if (!statement.trim()) bad(file, `${where}: the statement is empty`);
  const problem = writeProblem(statement);
  if (problem)
    bad(
      file,
      `${where}: the statement is not a read (${problem}). A named tool runs on the read path; a change goes through propose in a script`,
    );
  if (
    d.parameters !== undefined &&
    d.parameters !== null &&
    !Array.isArray(d.parameters)
  )
    bad(file, `${where}: parameters must be a list`);
  if (
    d.templateParameters !== undefined &&
    d.templateParameters !== null &&
    !Array.isArray(d.templateParameters)
  )
    bad(file, `${where}: templateParameters must be a list`);
  const parameters = ((d.parameters as unknown[] | undefined) ?? []).map(
    (p, i) => parameter(file, `${where}: parameters[${i}]`, p),
  );
  const templateParameters = (
    (d.templateParameters as unknown[] | undefined) ?? []
  ).map((p, i) =>
    templateParameter(file, `${where}: templateParameters[${i}]`, p),
  );
  const all = [
    ...parameters.map((p) => p.name),
    ...templateParameters.map((p) => p.name),
  ];
  const dup = all.find((n, i) => all.indexOf(n) !== i);
  if (dup) bad(file, `${where}: the parameter ${dup} is declared twice`);
  const refs = templateRefs(statement);
  if (refs.badUse)
    bad(
      file,
      `${where}: ${refs.badUse} is not a template parameter nf accepts. nf accepts {{.name}} for a template parameter that names a table or a column`,
    );
  for (const n of refs.names)
    if (!templateParameters.some((p) => p.name === n))
      bad(
        file,
        `${where}: the statement uses {{.${n}}}, and no template parameter ${n} is declared`,
      );
  const authRequired =
    strList(file, `${where}: authRequired`, d.authRequired) ?? [];
  return {
    name,
    description: str(file, `${where}: description`, d.description, false) ?? "",
    source: str(file, `${where}: source`, d.source)!,
    statement,
    parameters,
    templateParameters,
    authRequired,
    file,
  };
}

function source(
  file: string,
  d: Record<string, unknown>,
  name: string,
  warnings: string[],
): ToolboxSource {
  const where = `source ${name}`;
  const type = str(file, `${where}: type`, d.type)!;
  if (type !== "postgres")
    bad(
      file,
      `${where}: nf has no adapter for Toolbox sources of type ${JSON.stringify(type)}; it maps type postgres to its PostgreSQL adapter`,
    );
  if (!SOURCE_NAME.test(name))
    bad(
      file,
      `${where}: a source name starts with a letter or _ and holds letters, digits, _ and -`,
    );
  for (const k of Object.keys(d))
    if (!SOURCE_FIELDS.has(k))
      bad(file, `${where}: nf does not know the field ${k}`);
  for (const k of ["queryExecMode", "sqlCommenter"])
    if (d[k] !== undefined) warnings.push(`${file}: ${where}: nf ignores ${k}`);
  const port = num(
    file,
    `${where}: port`,
    d.port ?? bad(file, `${where}: port is missing`),
  )!;
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    bad(file, `${where}: port must be a whole number from 1 to 65535`);
  const out: ToolboxSource = {
    name,
    type: "postgres",
    host: str(file, `${where}: host`, d.host)!,
    port,
    database: str(file, `${where}: database`, d.database)!,
    user: str(file, `${where}: user`, d.user)!,
    file,
  };
  const password = str(file, `${where}: password`, d.password, false);
  if (password !== undefined) out.password = password;
  if (d.queryParams !== undefined && d.queryParams !== null) {
    if (!isMap(d.queryParams)) bad(file, `${where}: queryParams must be a map`);
    out.queryParams = Object.fromEntries(
      Object.entries(d.queryParams as Record<string, unknown>).map(([k, v]) => [
        k,
        str(file, `${where}: queryParams.${k}`, v)!,
      ]),
    );
  }
  const timeout = num(file, `${where}: connectTimeout`, d.connectTimeout);
  if (timeout !== undefined) {
    if (!Number.isInteger(timeout) || timeout < 1)
      bad(
        file,
        `${where}: connectTimeout is a whole number of seconds, 1 or more`,
      );
    out.connectTimeout = timeout;
  }
  return out;
}

function authService(
  file: string,
  d: Record<string, unknown>,
  name: string,
): AuthService {
  const where = `authService ${name}`;
  const type = str(file, `${where}: type`, d.type)!;
  if (type !== "generic" && type !== "google")
    bad(
      file,
      `${where}: nf verifies tokens of auth services of type generic and google, not ${JSON.stringify(type)}`,
    );
  // MCP authorization guards the whole server with a bearer token; nf supports only tokens that a run holds.
  if (bool(file, `${where}: mcpEnabled`, d.mcpEnabled))
    bad(
      file,
      `${where}: mcpEnabled (MCP authorization of the whole server) is not supported`,
    );
  const known =
    type === "generic"
      ? [
          "kind",
          "name",
          "type",
          "audience",
          "authorizationServer",
          "mcpEnabled",
          "scopesRequired",
        ]
      : ["kind", "name", "type", "clientId", "mcpEnabled"];
  for (const k of Object.keys(d))
    if (!known.includes(k))
      bad(
        file,
        `${where}: nf does not support the field ${k} on a ${type} auth service`,
      );
  if (type === "google")
    return {
      name,
      type,
      clientId: str(file, `${where}: clientId`, d.clientId)!,
    };
  const server = str(
    file,
    `${where}: authorizationServer`,
    d.authorizationServer,
  )!;
  let url: URL;
  try {
    url = new URL(server);
  } catch {
    return bad(
      file,
      `${where}: authorizationServer ${JSON.stringify(server)} is not a URL`,
    );
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    bad(file, `${where}: authorizationServer must be an http or https URL`);
  const out: AuthService = {
    name,
    type: "generic",
    audience: str(file, `${where}: audience`, d.audience)!,
    authorizationServer: server,
  };
  const scopes = strList(file, `${where}: scopesRequired`, d.scopesRequired);
  if (scopes?.length) out.scopesRequired = scopes;
  return out;
}

/**
 * The settings of the native PostgreSQL adapter for a Toolbox source. queryParams become the query of a connection
 * URL, which node-postgres reads (sslmode, application_name and the like), and the separate fields win over its parts.
 */
export function postgresConfig(s: ToolboxSource): PostgresConfig {
  return {
    name: s.name,
    host: s.host,
    port: s.port,
    database: s.database,
    user: s.user,
    ...(s.password !== undefined ? { password: s.password } : {}),
    ...(s.queryParams && Object.keys(s.queryParams).length
      ? { url: `postgresql:///?${new URLSearchParams(s.queryParams)}` }
      : {}),
    ...(s.connectTimeout !== undefined
      ? { connectTimeoutMs: s.connectTimeout * 1000 }
      : {}),
  };
}

/** Read one or more tools.yaml files into one Toolbox. Names are unique per kind across all the files, as in Toolbox. */
export function loadToolbox(
  paths: string[],
  env: NodeJS.ProcessEnv = process.env,
): Toolbox {
  // The maps have no prototype, so that a name such as constructor or __proto__ is a name like any other.
  const tb: Toolbox = {
    files: [],
    sources: Object.create(null),
    tools: Object.create(null),
    toolsets: Object.create(null),
    authServices: Object.create(null),
    warnings: [],
  };
  for (const p of paths) {
    const file = resolve(p);
    tb.files.push(file);
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (e) {
      throw new UsageError(
        `cannot read the Toolbox file ${p}: ${(e as Error).message}`,
        "BAD_CONFIG",
      );
    }
    const docs = parseAllDocuments(text);
    if (!Array.isArray(docs)) bad(file, "not a YAML stream");
    for (const doc of docs as ReturnType<typeof parseAllDocuments> &
      unknown[]) {
      if (doc.errors.length) bad(file, doc.errors[0]!.message);
      const raw: unknown = doc.toJS();
      if (raw === null || raw === undefined) continue;
      if (!isMap(raw))
        bad(file, "each document must be a map with kind and name");
      const d = raw as Record<string, unknown>;
      if (d.kind === undefined) {
        const old = [
          "sources",
          "tools",
          "toolsets",
          "authServices",
          "authSources",
        ].find((k) => k in d);
        bad(
          file,
          old
            ? `the document uses the older format with a ${old}: map. nf reads Toolbox's flat format, one document per resource with kind and name; Toolbox's migrate command converts a file`
            : "a document has no kind",
        );
      }
      // Toolbox fills in ${VAR} before it reads anything, so the kind and the name are filled in before they are
      // checked. The rest of a document is filled in only when nf uses it, so that a variable in a skipped prompt
      // need not be set.
      const kind = expandEnv(str(file, "kind", d.kind)!, file, env) as string;
      if (SKIPPED_KINDS.has(kind)) {
        tb.warnings.push(
          `${file}: skipped the ${kind} ${JSON.stringify(d.name ?? "")}: nf does not use kind ${kind}`,
        );
        continue;
      }
      const name = expandEnv(
        str(file, `a ${kind}'s name`, d.name)!,
        file,
        env,
      ) as string;
      if (!NAME.test(name))
        bad(
          file,
          `${kind} ${JSON.stringify(name)}: a name holds 1 to 128 letters, digits, _, - and dots`,
        );
      const e = expandEnv(d, file, env) as Record<string, unknown>;
      const once = (map: Record<string, unknown>, what: string) => {
        if (Object.hasOwn(map, name))
          bad(file, `${what} ${name} is defined twice`);
      };
      if (kind === "source") {
        once(tb.sources, "source");
        tb.sources[name] = source(file, e, name, tb.warnings);
      } else if (kind === "tool") {
        once(tb.tools, "tool");
        tb.tools[name] = tool(file, e, name);
      } else if (kind === "toolset" || kind === "group") {
        // A toolset is a group that holds only tools. nf uses a group's tools and skips its prompts and resources.
        once(tb.toolsets, "toolset or group");
        const tools = strList(file, `${kind} ${name}: tools`, e.tools) ?? [];
        const other = ["prompts", "resources", "resourceTemplates"].filter(
          (k) => Array.isArray(e[k]) && (e[k] as unknown[]).length,
        );
        if (other.length)
          tb.warnings.push(
            `${file}: group ${name}: nf uses its tools and skips its ${other.join(", ")}`,
          );
        tb.toolsets[name] = tools;
      } else if (kind === "authService" || kind === "authSource") {
        once(tb.authServices, "authService");
        tb.authServices[name] = authService(file, e, name);
      } else {
        tb.warnings.push(
          `${file}: skipped the document ${name} of kind ${kind}: nf does not know that kind`,
        );
      }
    }
  }
  // References between documents, once every file is read.
  for (const t of Object.values(tb.tools)) {
    if (!Object.hasOwn(tb.sources, t.source))
      bad(t.file, `tool ${t.name}: its source ${t.source} is not defined`);
    for (const s of t.authRequired)
      if (!Object.hasOwn(tb.authServices, s))
        bad(
          t.file,
          `tool ${t.name}: authRequired names ${s}, which is not an authService`,
        );
    for (const p of t.parameters)
      for (const c of p.claims ?? [])
        if (!Object.hasOwn(tb.authServices, c.service))
          bad(
            t.file,
            `tool ${t.name}: parameter ${p.name} is filled from ${c.service}, which is not an authService`,
          );
  }
  for (const [name, tools] of Object.entries(tb.toolsets))
    for (const t of tools)
      if (!Object.hasOwn(tb.tools, t))
        bad(
          tb.files.join(", "),
          `toolset ${name} names the tool ${t}, which is not defined`,
        );
  return tb;
}
