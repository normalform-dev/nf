// Saved scripts: files <name>.ts in the saved scripts folder, by default .nf/scripts beside nf.yaml (src/cli/folders.ts). A saved script is an ordinary script (meta and a default
// function) whose file starts with a block comment: a one-line description, then one line per parameter,
// `@param name type description`, with `name?` for one the caller may leave out. The script reads its values from
// the global args. The CLI lists, saves and runs them here, and the MCP server lists each one as a tool of its own,
// with inputSchema as the tool's input schema.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { SignOnError, StopError, UsageError } from "../runtime/errors.js";
import { hintOf } from "../runtime/hints.js";
import { writeNfGitignore } from "../runtime/nf-dir.js";
import {
  type RunOptions,
  type RunOutcome,
  readMeta,
  run,
} from "../runtime/run.js";

/** The types a @param line may name, and the JSON Schema type each stands for. They are the types of a Toolbox parameter, and object. */
const TYPES = {
  string: "string",
  integer: "integer",
  float: "number",
  boolean: "boolean",
  array: "array",
  object: "object",
} as const;
export type ParamType = keyof typeof TYPES;

export interface Param {
  name: string;
  type: ParamType;
  description: string;
  required: boolean;
}

export interface SavedScript {
  name: string;
  path: string;
  /** The header's description line, or meta.description when the file has no header. */
  description: string;
  /** The parameters of the @param lines, in their order. */
  params: Param[];
  /**
   * The JSON Schema of the args: the @param lines when there are any, else meta.args, else an object with no
   * properties. This is the input schema an MCP client sees.
   */
  inputSchema: Record<string, unknown>;
}

/** A saved script's name: a plain file name, which is also a valid MCP tool name. */
const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const PARAM = /^@param\s+([A-Za-z_$][\w$]*)(\?)?\s+(\S+)(?:\s+(.*))?$/;
const RUN_ID = /^run_[0-9a-f]{8,32}$/;

function checkName(name: string): void {
  if (!NAME.test(name))
    throw new UsageError(
      `${JSON.stringify(name)} is not a saved script name: use letters, digits, _ and -, starting with a letter`,
      "USAGE",
    );
}

/**
 * Read the header of a saved script: its leading block comment. A file without one has an empty description and
 * no params. A @param line with a type nf does not know, or a name given twice, is BAD_SCRIPT.
 */
export function parseHeader(
  text: string,
  where = "the script",
): { description: string; params: Param[] } {
  const m = /^\s*\/\*([\s\S]*?)\*\//.exec(text);
  if (!m) return { description: "", params: [] };
  const lines = m[1]!
    .split("\n")
    .map((l) => l.replace(/^\s*\*?\s?/, "").trim())
    .filter((l) => l && l !== "*");
  const params: Param[] = [];
  let description = "";
  for (const line of lines) {
    if (!line.startsWith("@")) {
      description ||= line;
      continue;
    }
    if (!line.startsWith("@param")) continue;
    const p = PARAM.exec(line);
    if (!p)
      throw new UsageError(
        `${where}: the line "${line}" is not @param name type description`,
        "BAD_SCRIPT",
      );
    const [, name, optional, type, desc] = p;
    if (!(type! in TYPES))
      throw new UsageError(
        `${where}: @param ${name} has the type ${type}; use ${Object.keys(TYPES).join(", ")}`,
        "BAD_SCRIPT",
      );
    if (params.some((x) => x.name === name))
      throw new UsageError(
        `${where}: @param ${name} is given twice`,
        "BAD_SCRIPT",
      );
    params.push({
      name: name!,
      type: type as ParamType,
      description: (desc ?? "").trim(),
      required: !optional,
    });
  }
  return { description, params };
}

/** The JSON Schema of a script's @param lines. A name not listed is refused, so a mistyped one fails with BAD_ARGS. */
export function paramsSchema(params: Param[]): Record<string, unknown> {
  return {
    type: "object",
    properties: Object.fromEntries(
      params.map((p) => [
        p.name,
        {
          type: TYPES[p.type],
          ...(p.description ? { description: p.description } : {}),
        },
      ]),
    ),
    required: params.filter((p) => p.required).map((p) => p.name),
    additionalProperties: false,
  };
}

/**
 * Load one saved script by name for a run: its text and its header, without reading its meta, which the run reads
 * itself. An unknown name is USAGE. `argsSchema` is the schema of its @param lines, present only when it has some,
 * which the run checks next to meta.args.
 */
export function loadSavedScript(
  dir: string,
  name: string,
): {
  name: string;
  path: string;
  text: string;
  description: string;
  params: Param[];
  argsSchema?: Record<string, unknown>;
} {
  checkName(name);
  const path = join(dir, `${name}.ts`);
  if (!existsSync(path))
    throw new UsageError(
      `no saved script ${name}: ${path} does not exist. nf scripts lists the saved scripts`,
      "USAGE",
    );
  const text = readFileSync(path, "utf8");
  const header = parseHeader(text, path);
  return {
    name,
    path,
    text,
    ...header,
    ...(header.params.length
      ? { argsSchema: paramsSchema(header.params) }
      : {}),
  };
}

/** Read one saved script by name, and check its header and its meta. */
export async function readSavedScript(
  dir: string,
  name: string,
): Promise<SavedScript> {
  const { text, argsSchema, ...script } = loadSavedScript(dir, name);
  const meta = await readMeta(text);
  return {
    ...script,
    description: script.description || meta.description,
    inputSchema: argsSchema ?? meta.args ?? { type: "object", properties: {} },
  };
}

/** The advice for a saved script that fails to be read for a reason that is not one of nf's own errors. */
const UNREADABLE_NEXT =
  "nf could not read the script for a reason that is not in its text, so tell the person its path and the message.";

/**
 * The saved scripts in the folder dir, by name. A script that cannot be read, such as one with a bad
 * @param line or bad meta, is listed with its error, with next and see, instead of stopping the list. Only nf's own
 * errors keep their code; anything else, such as a file that cannot be opened (EACCES), is listed as INTERNAL, so
 * that every code a caller sees is in the reference.
 */
export async function listSavedScripts(dir: string): Promise<
  (
    | SavedScript
    | {
        name: string;
        path: string;
        error: { code: string; message: string; next: string; see: string };
      }
  )[]
> {
  if (!existsSync(dir)) return [];
  const names = readdirSync(dir)
    .filter(
      (f) =>
        f.endsWith(".ts") && !f.endsWith(".d.ts") && NAME.test(f.slice(0, -3)),
    )
    .map((f) => f.slice(0, -3))
    .sort();
  const out = [];
  for (const name of names) {
    try {
      out.push(await readSavedScript(dir, name));
    } catch (e) {
      const own =
        e instanceof UsageError ||
        e instanceof StopError ||
        e instanceof SignOnError;
      const code = own ? e.code : "INTERNAL";
      out.push({
        name,
        path: join(dir, `${name}.ts`),
        error: {
          code,
          message: (e as Error).message,
          ...hintOf(code, own ? e.next : UNREADABLE_NEXT),
        },
      });
    }
  }
  return out;
}

const PARAM_TYPE: Record<string, ParamType> = {
  string: "string",
  integer: "integer",
  number: "float",
  boolean: "boolean",
  array: "array",
  object: "object",
};

/**
 * Save the script of an earlier run as <name>.ts in the folder dir, with a header written from its meta: meta.description, and
 * a @param line for each property of meta.args. A script that already starts with a block comment keeps it as its
 * header and is saved unchanged. An existing file is never replaced. missingNext is the advice when runsDir lacks the run.
 */
export async function saveScriptFromRun(
  dir: string,
  runsDir: string,
  name: string,
  runId: string,
  missingNext?: string,
): Promise<{ name: string; path: string }> {
  checkName(name);
  if (!RUN_ID.test(runId))
    throw new UsageError(
      `${JSON.stringify(runId)} is not a run id`,
      "BAD_RUN_ID",
    );
  const from = join(runsDir, runId, "script.ts");
  if (!existsSync(from))
    throw new UsageError(
      `run ${runId} is not in ${runsDir}, or kept no script`,
      "NO_SUCH_RUN",
      missingNext,
    );
  const path = join(dir, `${name}.ts`);
  if (existsSync(path))
    throw new UsageError(
      `${path} already exists: choose another name, or delete the file first`,
      "USAGE",
    );
  const text = readFileSync(from, "utf8");
  const meta = await readMeta(text);
  // A script that already starts with a header, such as a run of a saved script, is saved as it is: a second header
  // in front of it would hide its @param lines, because only the leading block comment is read.
  if (/^\s*\/\*/.test(text)) {
    parseHeader(text, `the script of run ${runId}`);
    return write(dir, path, text);
  }
  const props = (meta.args?.properties ?? {}) as Record<
    string,
    { type?: unknown; description?: unknown }
  >;
  const required = new Set(
    Array.isArray(meta.args?.required) ? (meta.args.required as string[]) : [],
  );
  const lines = [meta.description.replace(/\s+/g, " ").trim()];
  for (const [prop, schema] of Object.entries(props)) {
    const type =
      typeof schema?.type === "string" ? PARAM_TYPE[schema.type] : undefined;
    if (!type || !/^[A-Za-z_$][\w$]*$/.test(prop))
      throw new UsageError(
        `meta.args.properties.${prop}: a @param line needs a plain name and one type of ${Object.keys(PARAM_TYPE).join(", ")}`,
        "USAGE",
      );
    const desc =
      typeof schema.description === "string"
        ? ` ${schema.description.replace(/\s+/g, " ").trim()}`
        : "";
    lines.push(`@param ${prop}${required.has(prop) ? "" : "?"} ${type}${desc}`);
  }
  const header = `/**\n${lines.map((l) => ` * ${l.replace(/\*\//g, "* /")}`).join("\n")}\n */\n`;
  return write(dir, path, header + text);
}

/**
 * Write a new saved script, never over a file that exists. A folder inside a .nf folder, as the default .nf/scripts
 * is, gives that .nf its .gitignore, which leaves saved scripts to be committed.
 */
function write(
  dir: string,
  path: string,
  text: string,
): { name: string; path: string } {
  try {
    mkdirSync(dir, { recursive: true });
    writeNfGitignore(dirname(dir));
    writeFileSync(path, text, { flag: "wx" });
  } catch (e) {
    throw new UsageError(
      `cannot write ${path}: ${(e as Error).message}`,
      "USAGE",
    );
  }
  return { name: basename(path, ".ts"), path };
}

/**
 * Run a saved script: its args are checked against meta.args and against its @param lines, and a mismatch ends the
 * run with BAD_ARGS in its envelope. The caller gives the sources and the other run options, as for run(). The script
 * is loaded before the run starts, so an unknown name (USAGE) or a malformed header (BAD_SCRIPT) rejects the promise
 * with a UsageError instead of resolving to an envelope, as nf run prints a failure document for them.
 */
export async function runSavedScript(
  dir: string,
  name: string,
  options: Omit<RunOptions, "script" | "scriptPath" | "argsSchema">,
): Promise<RunOutcome> {
  const script = loadSavedScript(dir, name);
  return run({
    ...options,
    script: script.text,
    scriptPath: script.path,
    ...(script.argsSchema ? { argsSchema: script.argsSchema } : {}),
  });
}
