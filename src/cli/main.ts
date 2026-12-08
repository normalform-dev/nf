#!/usr/bin/env node
// nf: the NormalForm command line. stdout carries one JSON document and nothing else; progress goes to stderr. The
// exceptions are help and nf guide, which print text for agents and people, and nf mcp, which speaks the protocol.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Adapter } from "../../spec/adapter.js";
import { attachedToolNames } from "../adapters/toolbox/index.js";
import { runConformance } from "../conformance/index.js";
import { serveStdio } from "../mcp/index.js";
import {
  acceptNote,
  checkNotes,
  type NoteStatus,
  type NotesConnect,
  rejectNote,
  STATUSES,
} from "../notes/index.js";
import {
  DbError,
  EXIT,
  exitOf,
  SignOnError,
  STOP_EXIT,
  StopError,
  UsageError,
} from "../runtime/errors.js";
import { hintOf } from "../runtime/hints.js";
import type { Limits } from "../runtime/meta.js";
import { ensureNfDir, ensureNfDirHolding } from "../runtime/nf-dir.js";
import {
  checkContract,
  configuredSourceNext,
  type Mode,
  readMeta,
  run,
  type SourceSpec,
} from "../runtime/run.js";
import {
  listSavedScripts,
  loadSavedScript,
  saveScriptFromRun,
} from "../scripts/index.js";
import { loadToolbox } from "../toolbox/load.js";
import { toolsetTools } from "../toolbox/tools.js";
import { type Config, loadConfig, resolveSource } from "./config.js";
import {
  type ConnectorAdapter,
  conformancePath,
  connectSource,
} from "./connector.js";
import {
  earlierLedger,
  earlierRunsNext,
  type Folder,
  folderWarnings,
  notesFolderOf,
  projectFolder,
  runsFolder,
} from "./folders.js";
import { guideCommand } from "./guide.js";
import {
  BUDGET_KEYS,
  commandHelp,
  formOf,
  formOptions,
  OPTIONS,
  type OptionDoc,
  type OptionValues,
  optionsOf,
  parseOptionsOf,
  shortOf,
  TOP_COMMANDS,
  topHelp,
  VERSION,
} from "./options.js";
import { listRuns, showRun } from "./runs.js";
import { listSources } from "./sources.js";
import { tablesDts, tsconfig } from "./typesgen.js";

// --compact is read from the raw arguments, so that it also holds for a failure before or inside option parsing.
const COMPACT = process.argv.slice(2).includes("--compact");
const out = (doc: unknown) =>
  process.stdout.write(`${JSON.stringify(doc, null, COMPACT ? 0 : 2)}\n`);
const err = (line: string) => process.stderr.write(`${line}\n`);

const unknownCommand = (cmd: string) =>
  new UsageError(
    `unknown command ${cmd}: give the command first, then its options. Commands: ${TOP_COMMANDS.join(", ")}`,
  );

function readScript(file: string | undefined): { text: string; path: string } {
  if (!file) throw new UsageError("give a script file, or - for stdin");
  if (file === "-") return { text: readFileSync(0, "utf8"), path: "<stdin>" };
  try {
    return { text: readFileSync(file, "utf8"), path: resolve(file) };
  } catch (e) {
    throw new UsageError(`cannot read ${file}: ${(e as Error).message}`);
  }
}

function parseJsonArg(v: string | undefined): unknown {
  if (v === undefined) return {};
  let text = v;
  if (v.startsWith("@")) {
    try {
      text = readFileSync(v.slice(1), "utf8");
    } catch (e) {
      throw new UsageError(
        `--args ${v}: cannot read the file: ${(e as Error).message}`,
        "BAD_ARGS",
      );
    }
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new UsageError(
      `--args is not JSON: ${(e as Error).message}`,
      "BAD_ARGS",
    );
  }
}

function parseBudget(
  v: string | undefined,
  base?: Record<string, number>,
): Partial<Limits> {
  const b: Record<string, number> = { ...(base ?? {}) };
  if (v === undefined) return b;
  for (const kv of v.split(",")) {
    const eq = kv.indexOf("=");
    const k = kv.slice(0, eq).trim();
    const n = kv.slice(eq + 1).trim();
    // Only seconds may be fractional: the other meters count statements, rows and bytes, and the envelope
    // reports their limits as integers. A plain decimal pattern also refuses an empty value, which Number() reads as 0.
    const pattern = k === "seconds" ? /^\d+(\.\d+)?$/ : /^\d+$/;
    const num = Number(n);
    if (
      eq < 0 ||
      !(BUDGET_KEYS as readonly string[]).includes(k) ||
      !pattern.test(n) ||
      !Number.isFinite(num)
    )
      throw new UsageError(
        `--budget ${kv}: use key=value with a key of ${BUDGET_KEYS.join(", ")}, and a whole number of 0 or more (seconds may be fractional)`,
      );
    b[k] = base?.[k] !== undefined ? Math.min(base[k]!, num) : num;
  }
  return b as Partial<Limits>;
}

function sourceSpecs(cfg: Config, names: string[]): Record<string, SourceSpec> {
  const specs: Record<string, SourceSpec> = {};
  for (const name of names) {
    const s = resolveSource(cfg, name);
    specs[name] = {
      connect: () => connectSource(s, cfg.path),
      allowWritableReader: s.allowWritableReader === true,
      // loadConfig accepts allowSpecialAuthorities only on a Db2 for i source.
      allowUnsafeIdentity:
        s.type === "mapepire" &&
        s.engine === "db2i" &&
        s.allowSpecialAuthorities === true,
      ...(s.restricted ? { restricted: s.restricted } : {}),
      notesAccept: s.notes?.accept ?? "auto",
      ...(s.block ? { block: s.block } : {}),
      ...attachedTools(cfg, name),
    };
  }
  return specs;
}

/** The tools a toolbox source's Toolbox file attaches to it, which a replay offers too, though it connects to nothing. */
function attachedTools(cfg: Config, name: string): { tools?: string[] } {
  if (cfg.sources[name]?.type !== "toolbox") return {};
  const s = resolveSource(cfg, name);
  return { tools: attachedToolNames(s.file!, s.source) };
}

/** --auth <service>=<token file>, repeated: the run's identity. The token is read from the file, never from the command line. */
function parseAuth(items: string[]): Record<string, string> {
  // No prototype, so that a service named toString or __proto__ is a name like any other.
  const identity: Record<string, string> = Object.create(null);
  for (const item of items) {
    const eq = item.indexOf("=");
    const service = item.slice(0, eq).trim();
    const file = item.slice(eq + 1).trim();
    if (eq < 1 || !service || !file)
      throw new UsageError(
        `--auth ${item}: use <service>=<file that holds the token>`,
      );
    if (service in identity)
      throw new UsageError(`--auth: ${service} is given twice`);
    try {
      identity[service] = readFileSync(file, "utf8").trim();
    } catch (e) {
      throw new UsageError(
        `--auth ${service}: cannot read the token file ${file}: ${(e as Error).message}`,
      );
    }
  }
  return identity;
}

/** The text of a refused option, with the options the command takes. */
function unknownOption(cmd: string, e: Error & { code?: string }): UsageError {
  if (e instanceof UsageError) return e;
  const flag = /'(-[^' ]*)/.exec(e.message)?.[1];
  if (e.code !== "ERR_PARSE_ARGS_UNKNOWN_OPTION" || !flag)
    return new UsageError(e.message);
  // A short form that another command takes is named with its long name, such as -s (--source) on nf mcp.
  const known = /^-[A-Za-z]$/.test(flag)
    ? (OPTIONS as readonly OptionDoc[]).find((o) => o.short === flag[1])
    : undefined;
  const long = known ? `--${known.name}` : flag;
  if (cmd === "mcp" && long === "--auth")
    return new UsageError(
      "nf mcp takes no --auth: it reads each token from the environment variable NF_AUTH_<SERVICE>",
    );
  if (cmd === "mcp" && long === "--source")
    return new UsageError(
      "nf mcp takes no --source: it serves every source of the configuration, and a call picks one with its source argument",
    );
  return new UsageError(
    `nf ${cmd} takes no ${known ? `${flag} (${long})` : flag}. It takes --${optionsOf(
      cmd,
    )
      .map((o) => o.name)
      .join(", --")}`,
  );
}

/**
 * The arguments with each short option checked: one letter to a word, and a value as -c nf.yaml or -c=nf.yaml.
 * A word such as -c=nf.yaml becomes --config=nf.yaml, whatever the option's type or command, so that parseArgs and
 * unknownOption answer for it as they do for the long form. parseArgs would read -qc as -q -c and -cq as --config q,
 * so a word that starts with one dash and the letter of an option, and goes on with anything but =, stops with USAGE
 * rather than be read some way the caller did not mean. The word after a string option, such as the -prod.yaml of
 * --config -prod.yaml, is its value and is left for parseArgs to judge, and so is a word whose letter no option has
 * and every word after --.
 */
function shortForms(args: string[]): string[] {
  const all = OPTIONS as readonly OptionDoc[];
  let value = false;
  let done = false;
  return args.map((a) => {
    const isValue = value;
    value = false;
    if (done || isValue) return a;
    if (a === "--") {
      done = true;
      return a;
    }
    const long = /^--([^=]+)$/.exec(a)?.[1];
    const o = long
      ? all.find((o) => o.name === long)
      : /^-[A-Za-z]/.test(a)
        ? all.find((o) => o.short === a[1])
        : undefined;
    if (long || a.length === 2) {
      value = o?.type === "string";
      return a;
    }
    if (!o) return a;
    if (a[2] === "=") return `--${o.name}${a.slice(2)}`;
    throw new UsageError(
      `${a}: give each short option as a word of its own, such as -q -c nf.yaml, and its value as -c nf.yaml or -c=nf.yaml`,
    );
  });
}

/**
 * Create the runs folder with mode 700. A runs folder inside the .nf beside nf.yaml, as the default is, journals
 * rows there, so that .nf gets its .gitignore too: that file ignores everything in .nf except notes/ and scripts/,
 * so a runs folder of any other name inside .nf stays out of git as well.
 */
function makeRunsDir(cfg: Config, runsDir: string): string {
  try {
    mkdirSync(runsDir, { recursive: true, mode: 0o700 });
    ensureNfDirHolding(join(dirname(cfg.path), ".nf"), runsDir);
  } catch (e) {
    throw new UsageError(
      `cannot create the runs folder ${runsDir}: ${(e as Error).message}`,
    );
  }
  return runsDir;
}

/** The advice of NO_SUCH_RUN for --resume and --replay, when there is one. */
const withNext = (next: string | undefined) =>
  next ? { missingRunNext: next } : {};

/** The names a schema or table given on the command line may have in the catalog: as written, and folded on an engine that folds to upper case. */
const spellings = (adapter: Adapter, name: string) =>
  adapter.card?.identifiers?.unquotedFold === "upper"
    ? [name, name.toUpperCase()]
    : [name];

/**
 * Refuse a --schema the catalog does not list, before nf catalog lists no tables or nf types replaces tables.d.ts
 * with a file that declares none.
 */
async function checkSchema(
  adapter: Adapter,
  schema: string | undefined,
): Promise<void> {
  if (schema === undefined) return;
  const schemas = (await adapter.catalog.schemas()).map((s) => s.schema);
  const want = spellings(adapter, schema);
  if (!schemas.some((s) => want.includes(s)))
    throw new UsageError(
      `schema ${schema} is not in source ${adapter.name}. Schemas: ${schemas.join(", ") || "none"}`,
      "USAGE",
      "Pass --schema one of the schemas the message lists, or leave it out for the default schema.",
    );
}

/** The most table names an unknown table's message lists. */
const LISTED_TABLES = 20;

/**
 * Refuse a table that nf catalog was given and whose columns came back empty, when the catalog does not list it:
 * a mistyped name is an error, not a table without columns.
 */
async function checkTable(adapter: Adapter, table: string): Promise<void> {
  const dot = table.lastIndexOf(".");
  const schema = dot > 0 ? table.slice(0, dot) : undefined;
  const name = dot > 0 ? table.slice(dot + 1) : table;
  const want = spellings(adapter, name.replace(/^"(.*)"$/, "$1"));
  const tables = await adapter.catalog.tables(schema).catch(() => []);
  if (tables.some((t) => want.includes(t.name))) return;
  const names = tables.map((t) => t.name);
  const listed =
    names.length > LISTED_TABLES
      ? `${names.slice(0, LISTED_TABLES).join(", ")} and ${names.length - LISTED_TABLES} more`
      : names.join(", ") || "none";
  throw new UsageError(
    `source ${adapter.name} has no table ${table}. Tables${schema ? ` in ${schema}` : ""}: ${listed}`,
    "UNKNOWN_TABLE",
    "Pick a table the message lists, or run nf catalog to list the tables of the default schema (nf catalog --schema <schema> for another), and write a table of another schema as schema.table.",
  );
}

/** Help prints text on stdout and exits 0, so that an agent whose shell tool keeps only stdout reads it. */
function help(text: string): number {
  process.stdout.write(`${text}\n`);
  return EXIT.ok;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd) {
    err(topHelp());
    // stdout carries one JSON document even here, so a caller that reads only stdout still sees why nf failed.
    throw new UsageError(
      `give a command: ${TOP_COMMANDS.join(", ")}`,
      "USAGE",
      "Run nf guide to see your sources and everything a script can use, or nf --help for the commands.",
    );
  }
  const helpShort = `-${shortOf("help")}`;
  if (cmd === "--help" || cmd === helpShort) return help(topHelp());
  if (cmd === "help") {
    // nf help --help and nf help -h ask for the help of help itself.
    const topic = rest
      .map((a) => (a === "--help" || a === helpShort ? "help" : a))
      .join(" ");
    if (!topic) return help(topHelp());
    if (TOP_COMMANDS.includes(topic) || topic === "help")
      return help(commandHelp(topic));
    throw unknownCommand(topic);
  }
  // nf -v printed the version before -V existed, and still does; -v is no option letter of any command.
  if (cmd === "--version" || cmd === `-${shortOf("version")}` || cmd === "-v") {
    out({ version: VERSION });
    return EXIT.ok;
  }
  // The command comes first. Anything else, an option included, is refused here, before a config is looked for.
  if (!TOP_COMMANDS.includes(cmd)) throw unknownCommand(cmd);
  // --help anywhere after the command prints its help, even when the rest of the line would not parse.
  const wantsHelp = rest.some((a) => a === "--help" || a === helpShort);
  // parseArgs throws a plain error for an unknown option or a missing value; that is a usage error, not a script failure.
  let parsed: { values: Record<string, unknown>; positionals: string[] };
  try {
    parsed = parseArgs({
      args: shortForms(rest),
      allowPositionals: true,
      options: parseOptionsOf(cmd),
    });
  } catch (e) {
    if (wantsHelp) return help(commandHelp(cmd));
    throw unknownOption(cmd, e as Error);
  }
  if (parsed.values.help) return help(commandHelp(cmd));
  const { positionals } = parsed;
  const values = parsed.values as OptionValues;
  // The parse takes the options of every form of the command, so an option of a sibling form, such as --by on
  // notes reject, is refused here, before a config is looked for.
  const form = formOf(cmd, positionals);
  if (form) {
    const takes = formOptions(form).map((o) => o.name);
    const extra = Object.keys(values).find((k) => !takes.includes(k));
    if (extra)
      throw new UsageError(
        `nf ${form} takes no --${extra}. It takes --${takes.join(", --")}`,
      );
  }

  // Each command that takes at most one argument refuses a second, before a config is looked for, so that nf run
  // a.ts b.ts never runs a.ts alone as if both had run.
  const most = { run: 1, check: 1, catalog: 1, types: 0 }[
    cmd as "run" | "check" | "catalog" | "types"
  ];
  if (most !== undefined && positionals.length > most)
    throw new UsageError(
      most
        ? `nf ${cmd} takes one ${cmd === "catalog" ? "table" : "script file"}, and was given ${positionals.length}: ${positionals.join(" ")}`
        : `nf ${cmd} takes no argument, and was given ${positionals.join(" ")}`,
    );

  if (cmd === "check") {
    const script = readScript(positionals[0]);
    // check reads no nf.yaml, so it knows the named tools of --tools-file only: a script that reads a tool at
    // module scope loads with them.
    const files = values["tools-file"] ?? [];
    const tools = files.length
      ? toolsetTools(loadToolbox(files), values.toolset).map((t) => ({
          name: t.name,
          source: t.source,
        }))
      : undefined;
    const meta = await readMeta(script.text, undefined, tools);
    const { schemaErrors } = await import("../runtime/meta.js");
    const problems = schemaErrors(meta.args, parseJsonArg(values.args));
    if (problems.length)
      throw new UsageError(
        `args do not match meta.args: ${problems.join("; ")}`,
        "BAD_ARGS",
      );
    out({ ok: true, script: script.path, meta });
    return EXIT.ok;
  }

  if (cmd === "runs") {
    const [sub, id, ...extra] = positionals;
    if (
      (sub !== undefined && sub !== "show") ||
      extra.length ||
      (sub === undefined && id !== undefined)
    )
      throw new UsageError("nf runs takes no argument, or show <run id>");
    // The runs folder needs no nf.yaml when --runs-dir or NF_RUNS_DIR names it, or when there is none to read.
    let config: Config | null = null;
    if (!values["runs-dir"] && !process.env.NF_RUNS_DIR) {
      try {
        config = loadConfig(values.config);
      } catch (e) {
        if (
          !(
            e instanceof UsageError &&
            e.code === "NO_CONFIG" &&
            !values.config &&
            !process.env.NF_CONFIG
          )
        )
          throw e;
      }
    }
    const folder = runsFolder(values["runs-dir"], config);
    const runsDir = folder.path;
    const earlier = earlierRunsNext(folder);
    if (sub === "show") {
      out(showRun(runsDir, id, earlier));
      return EXIT.ok;
    }
    const runs = listRuns(runsDir);
    if (!runs.length && earlier) err(`nf runs: ${earlier}`);
    out({ runsDir, runs });
    return EXIT.ok;
  }

  if (cmd === "guide") {
    process.stdout.write(
      await guideCommand({
        topic: positionals,
        all: values.all === true,
        offline: values.offline === true,
        ...(values.source !== undefined ? { source: values.source } : {}),
        ...(values.config !== undefined ? { config: values.config } : {}),
        toolsFiles: values["tools-file"] ?? [],
        folders: {
          runs: values["runs-dir"],
          notes: values["notes-dir"],
          scripts: values["scripts-dir"],
        },
        warn: (line) => err(`nf guide: ${line}`),
      }),
    );
    return EXIT.ok;
  }

  // nf mcp reads nf.yaml from the folder it starts in and no further, because the MCP client chooses that folder.
  const cfg = loadConfig(values.config, {
    toolsFiles: values["tools-file"] ?? [],
    walk: cmd !== "mcp",
  });
  // The folders of this project, each resolved only when the command uses it.
  const notesFolder = () => notesFolderOf(values["notes-dir"], cfg);
  const scriptsFolder = () =>
    projectFolder("scripts", values["scripts-dir"], cfg);
  const warnOn = (...folders: (Folder | null)[]) => {
    for (const w of folderWarnings(...folders)) err(`nf ${cmd}: ${w}`);
  };
  const names = values.source
    ? values.source
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [Object.keys(cfg.sources)[0]!];

  if (cmd === "sources") {
    if (positionals.length)
      throw new UsageError("nf sources takes no argument");
    const sources = await listSources(cfg, { check: values.check === true });
    out({ sources });
    const failed = sources.find((s) => s.check && !s.check.ok);
    return failed ? exitOf(failed.check!.error!.code) : EXIT.ok;
  }

  if (cmd === "scripts") {
    const [sub, name, ...extra] = positionals;
    const scripts = scriptsFolder();
    if (sub === undefined) {
      warnOn(scripts);
      out({
        dir: scripts.path,
        scripts: await listSavedScripts(scripts.path),
      });
      return EXIT.ok;
    }
    if (sub !== "save" || !name || extra.length || !values["from-run"])
      throw new UsageError(
        "nf scripts takes no argument, or save <name> --from-run <run id>",
      );
    warnOn(scripts);
    const runs = runsFolder(values["runs-dir"], cfg);
    out({
      ok: true,
      ...(await saveScriptFromRun(
        scripts.path,
        runs.path,
        name,
        values["from-run"],
        earlierRunsNext(runs),
      )),
    });
    return EXIT.ok;
  }

  if (cmd === "run") {
    if (values.script !== undefined && positionals[0] !== undefined)
      throw new UsageError("give a script file or --script <name>, not both");
    const notes = notesFolder();
    // The saved scripts folder matters to a run only when it runs a saved script.
    const scripts = values.script !== undefined ? scriptsFolder() : undefined;
    let saved: ReturnType<typeof loadSavedScript> | undefined;
    let script: { text: string; path?: string };
    let mode: Mode;
    let args: unknown;
    let budget: ReturnType<typeof parseBudget>;
    let identity: ReturnType<typeof parseAuth>;
    let runs: Folder;
    let runsDir: string | null;
    // The folders' warnings reach the envelope of a run. A command that stops before it has one writes them to
    // stderr instead, and a saved script that is missing from a folder kept from before #66 also names the
    // warning in its error's next, because the script may be in the new folder.
    try {
      try {
        saved =
          values.script !== undefined
            ? loadSavedScript(scripts!.path, values.script)
            : undefined;
      } catch (e) {
        if (e instanceof UsageError && scripts?.warning && !e.next)
          e.next = `nf ${cmd}: ${scripts.warning}`;
        throw e;
      }
      script = saved
        ? { text: saved.text, path: saved.path }
        : readScript(positionals[0]);
      mode = (values.mode ?? "observe") as Mode;
      // The flags are checked before the runs folder is created, so that a mistyped flag leaves nothing behind.
      if (!["observe", "propose", "apply"].includes(mode))
        throw new UsageError(`--mode ${mode}: use observe, propose or apply`);
      args = parseJsonArg(values.args);
      budget = parseBudget(values.budget, cfg.budget);
      identity = parseAuth(values.auth ?? []);
      if (
        (values.toolset !== undefined || Object.keys(identity).length) &&
        !cfg.toolbox
      )
        throw new UsageError(
          "--toolset and --auth need an MCP Toolbox file: list it under toolbox: in nf.yaml, or pass --tools-file",
        );
      runs = runsFolder(values["runs-dir"], cfg);
      runsDir = values["no-journal"] ? null : makeRunsDir(cfg, runs.path);
    } catch (e) {
      warnOn(notes, scripts ?? null);
      throw e;
    }
    const ledger = earlierLedger(runs);
    const outcome = await run({
      script: script.text,
      scriptPath: script.path,
      args,
      sources: values.replay
        ? Object.fromEntries(
            names.map((n) => [
              n,
              {
                connect: () =>
                  Promise.reject(new Error("a replay connects to nothing")),
                ...attachedTools(cfg, n),
              },
            ]),
          )
        : sourceSpecs(cfg, names),
      // A replay without --source keeps the default source of the run it replays.
      ...(values.replay && !values.source ? {} : { defaultSource: names[0] }),
      mode,
      approve: values.approve
        ?.split(",")
        .map((s) => s.trim())
        .filter(Boolean),
      budget,
      runsDir,
      storeResult: !values["no-store-result"] && cfg.storeResult !== false,
      ...(ledger ? { earlierLedgers: [ledger] } : {}),
      ...(values.resume ? { resume: values.resume } : {}),
      ...(values.replay ? { replay: values.replay } : {}),
      ...withNext(earlierRunsNext(runs)),
      missingSourceNext: configuredSourceNext(Object.keys(cfg.sources)),
      warnings: folderWarnings(notes, scripts),
      progress: values.quiet ? () => {} : err,
      notesDir: notes?.path ?? null,
      tokenKeyFile: join(dirname(cfg.path), ".nf", "token.key"),
      traceTags: values["sql-commenter"] === true || cfg.traceTags === true,
      ...(saved?.argsSchema ? { argsSchema: saved.argsSchema } : {}),
      ...(cfg.toolbox
        ? {
            toolbox: cfg.toolbox,
            identity,
            ...(values.toolset !== undefined
              ? { toolset: values.toolset }
              : {}),
          }
        : {}),
    });
    out(outcome.envelope);
    return outcome.exit;
  }

  if (cmd === "mcp") {
    if (positionals.length) throw new UsageError("nf mcp takes no argument");
    const maxMode = values.mode ?? "observe";
    if (maxMode !== "observe" && maxMode !== "propose")
      throw new UsageError(
        `--mode ${maxMode}: nf mcp serves observe or propose; apply a change from the CLI with nf run --mode apply --approve <token>`,
      );
    if (values.toolset !== undefined && !cfg.toolbox)
      throw new UsageError(
        "--toolset needs an MCP Toolbox file: list it under toolbox: in nf.yaml, or pass --tools-file",
      );
    // An unknown toolset is refused here, before the server starts.
    if (values.toolset !== undefined)
      toolsetTools(cfg.toolbox!, values.toolset);
    const runsDir = values["no-journal"]
      ? null
      : makeRunsDir(cfg, runsFolder(values["runs-dir"], cfg).path);
    const notes = notesFolder();
    const scripts = scriptsFolder();
    // stdout carries the protocol, so the folders' warnings go to stderr, once, as the server starts.
    warnOn(notes, scripts);
    // Every source of the configuration: a call picks the ones it uses.
    await serveStdio({
      sources: sourceSpecs(cfg, Object.keys(cfg.sources)),
      configPath: cfg.path,
      scriptsDir: scripts.path,
      ...(cfg.toolbox ? { toolbox: cfg.toolbox } : {}),
      ...(values.toolset !== undefined ? { toolset: values.toolset } : {}),
      maxMode,
      runsDir,
      storeResult: !values["no-store-result"] && cfg.storeResult !== false,
      budget: parseBudget(values.budget, cfg.budget),
      notesDir: notes?.path ?? null,
      tokenKeyFile: join(dirname(cfg.path), ".nf", "token.key"),
      traceTags: values["sql-commenter"] === true || cfg.traceTags === true,
      progress: values.quiet ? () => {} : err,
      version: VERSION,
    });
    return EXIT.ok;
  }

  if (cmd === "notes") {
    const [sub, id, ...extra] = positionals;
    const configured = Object.keys(cfg.sources);
    const notes = notesFolder();
    if (!notes)
      throw new UsageError(
        "this configuration is made of MCP Toolbox files alone, so it has no field notes folder: pass --notes-dir, or set NF_NOTES_DIR",
      );
    warnOn(notes);
    const dir = notes.path;
    // A notes command reads only the catalog, after the same contract check as a run.
    const connect: NotesConnect = async (source) => {
      const adapter = await connectSource(resolveSource(cfg, source), cfg.path);
      try {
        checkContract(source, adapter.card?.contract);
      } catch (e) {
        await adapter.close();
        throw e;
      }
      return {
        columns: (t) => adapter.catalog.columns(t),
        close: () => adapter.close(),
      };
    };
    if ((sub === "list" || sub === "check") && !id) {
      const status = values.status;
      // nf notes check takes no --status: the check of each form's options refused it already.
      if (status !== undefined && !STATUSES.includes(status as NoteStatus))
        throw new UsageError(`--status ${status}: use ${STATUSES.join(", ")}`);
      const r = await checkNotes(dir, configured, connect);
      if (sub === "list") {
        out({
          notes: r.notes.filter(
            (n) => status === undefined || n.status === status,
          ),
          invalid: r.invalid,
          unchecked: r.unchecked,
        });
        return EXIT.ok;
      }
      out({
        ok: !r.invalid.length,
        checked: r.notes.length,
        stale: r.stale,
        invalid: r.invalid,
        unchecked: r.unchecked,
      });
      return r.invalid.length ? EXIT.script : EXIT.ok;
    }
    if (sub === "accept" && id && !extra.length) {
      if (!values.by)
        throw new UsageError(
          "nf notes accept <id> --by <name>: name the person who accepts the note",
        );
      out({
        ok: true,
        note: await acceptNote(dir, id, values.by, configured, connect),
      });
      return EXIT.ok;
    }
    if (sub === "reject" && id && !extra.length) {
      out({ ok: true, note: rejectNote(dir, id) });
      return EXIT.ok;
    }
    throw new UsageError(
      "nf notes takes list [--status s], accept <id> --by <name>, reject <id> or check",
    );
  }

  if (cmd === "adapter") {
    const [sub, source, ...extra] = positionals;
    if (sub !== "test" || extra.length)
      throw new UsageError(
        "nf adapter takes one subcommand: nf adapter test [source]",
      );
    if (source && values.source)
      throw new UsageError(
        "nf adapter test: name the source once, as an argument or with --source",
      );
    const name = source ?? (names.length === 1 ? names[0] : undefined);
    if (!name) throw new UsageError("nf adapter test reads one source");
    const s = resolveSource(cfg, name);
    // The suite connects once for its own calls and once more for each run; the first adapter names the connector.
    let connector: ConnectorAdapter["connector"] | undefined;
    const report = await runConformance({
      connect: async () => {
        const adapter = await connectSource(s, cfg.path);
        connector ??= (adapter as Partial<ConnectorAdapter>).connector;
        return adapter;
      },
      allowWritableReader: s.allowWritableReader === true,
      allowUnsafeIdentity:
        s.type === "mapepire" &&
        s.engine === "db2i" &&
        s.allowSpecialAuthorities === true,
    });
    const doc = {
      source: name,
      connector: connector
        ? { package: connector.package, version: connector.version }
        : null,
      ...report,
    };
    const file = conformancePath(dirname(cfg.path), name);
    try {
      ensureNfDir(join(dirname(cfg.path), ".nf"));
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
    } catch (e) {
      throw new UsageError(
        `cannot write the conformance report to ${file}: ${(e as Error).message}`,
      );
    }
    out(doc);
    return report.reached === report.declared ? EXIT.ok : EXIT.script;
  }

  if (cmd === "catalog" || cmd === "types") {
    if (names.length !== 1) throw new UsageError(`${cmd} reads one source`);
    const s = resolveSource(cfg, names[0]!);
    const adapter = await connectSource(s, cfg.path);
    try {
      // The same check a run makes before its script starts.
      checkContract(names[0]!, adapter.card?.contract);
      await checkSchema(adapter, values.schema);
      if (cmd === "catalog") {
        const table = positionals[0];
        if (table) {
          const columns = await adapter.catalog.columns(table);
          if (!columns.length) await checkTable(adapter, table);
          out({
            source: adapter.name,
            columns,
            keys: await adapter.catalog.keys(table),
          });
        } else
          out({
            source: adapter.name,
            card: adapter.card,
            identity: adapter.identity,
            schemas: await adapter.catalog.schemas(),
            tables: await adapter.catalog.tables(values.schema),
          });
        return EXIT.ok;
      }
      // The defaults sit beside nf.yaml, and --scripts defaults to the saved scripts folder that nf scripts reads.
      // A value on the command line is relative to the current folder, as every path there is.
      const nfDir = join(dirname(cfg.path), ".nf");
      const dir = resolve(values.out ?? join(nfDir, "types"));
      const notes = notesFolder();
      const saved = values.scripts === undefined ? scriptsFolder() : undefined;
      warnOn(notes, ...(saved ? [saved] : []));
      const scripts = resolve(values.scripts ?? saved!.path);
      const tables = await tablesDts(adapter, values.schema, {
        notesDir: notes?.path ?? null,
        ...(s.restricted ? { restricted: s.restricted } : {}),
      });
      try {
        mkdirSync(dir, { recursive: true });
        ensureNfDirHolding(nfDir, dir);
        writeFileSync(
          join(dir, "script.d.ts"),
          readFileSync(
            new URL("../../spec/script.d.ts", import.meta.url),
            "utf8",
          ),
        );
        writeFileSync(join(dir, "tables.d.ts"), tables);
        writeFileSync(
          join(dir, "tsconfig.json"),
          JSON.stringify(tsconfig(relative(dir, scripts) || "."), null, 2) +
            "\n",
        );
      } catch (e) {
        throw new UsageError(
          `cannot write the types to ${dir}: ${(e as Error).message}`,
        );
      }
      out({
        ok: true,
        wrote: ["script.d.ts", "tables.d.ts", "tsconfig.json"].map((f) =>
          join(dir, f),
        ),
      });
      return EXIT.ok;
    } finally {
      await adapter.close();
    }
  }
  throw unknownCommand(cmd);
}

/** The command whose help a USAGE failure points to: the command nf was given, when it is one. */
const helpFor = (argv: string[]) =>
  argv[0] && TOP_COMMANDS.includes(argv[0])
    ? `nf ${argv[0]} --help`
    : "nf --help";

// process.exit drops what a pipe has not taken yet, and on macOS stdout to a pipe is asynchronous, so nf exits
// only once every write to stdout has been handed on.
const exit = (code: number) =>
  process.stdout.write("", () => process.exit(code));

main(process.argv.slice(2)).then(
  (code) => exit(code),
  (e) => {
    // Only nf's own errors carry a documented code. Anything else, such as a Node system error with a code like
    // ENOENT, is a fault in nf and is reported as INTERNAL, so that every code a caller sees is in the reference.
    let code = "INTERNAL";
    let status: number = EXIT.script;
    // The raise site's own next, which only nf's own errors carry; the code's entry in hints.ts is the default.
    let own: string | undefined;
    if (e instanceof UsageError)
      [code, status, own] = [e.code, exitOf(e.code), e.next];
    else if (e instanceof SignOnError)
      [code, status, own] = [e.code, EXIT.signOn, e.next];
    else if (e instanceof DbError)
      [code, status] = [e.code, STOP_EXIT[e.code] ?? EXIT.query];
    else if (e instanceof StopError && process.argv[2] === "mcp")
      [code, status, own] = [e.code, STOP_EXIT[e.code] ?? EXIT.script, e.next];
    let message = (e as Error).message;
    // Every USAGE message ends by naming the help that lists what the command takes.
    if (code === "USAGE")
      message = `${message.replace(/[.\s]+$/, "")}. Run ${helpFor(process.argv.slice(2))}.`;
    const { next, see } = hintOf(code, own);
    // stdout of nf mcp carries only the protocol, so its failures go to stderr.
    if (process.argv[2] === "mcp") {
      err(`nf mcp: ${code}: ${message}`);
      err(`nf mcp: next: ${next}`);
    } else out({ ok: false, error: { code, message, next, see } });
    exit(status);
  },
);
