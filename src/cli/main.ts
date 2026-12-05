#!/usr/bin/env node
// nf: the Normal Form command line. stdout carries one JSON document and nothing else; progress goes to stderr.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { runConformance } from "../conformance/index.js";
import { acceptNote, checkNotes, type NotesConnect, type NoteStatus, rejectNote, STATUSES } from "../notes/index.js";
import { DbError, EXIT, exitOf, SignOnError, STOP_EXIT, StopError, UsageError } from "../runtime/errors.js";
import { hintOf } from "../runtime/hints.js";
import type { Limits } from "../runtime/meta.js";
import { ensureNfDir, ensureNfDirHolding } from "../runtime/nf-dir.js";
import { checkContract, type Mode, readMeta, run, type SourceSpec } from "../runtime/run.js";
import { loadToolbox } from "../toolbox/load.js";
import { toolsetTools } from "../toolbox/tools.js";
import { type Config, loadConfig, resolveSource } from "./config.js";
import { type ConnectorAdapter, conformancePath, connectSource } from "./connector.js";
import { tablesDts, tsconfig } from "./typesgen.js";
import { listSavedScripts, loadSavedScript, saveScriptFromRun, scriptsDir } from "../scripts/index.js";
import { listRuns, runsDirOf, showRun } from "./runs.js";
import { listSources } from "./sources.js";
import { serveStdio } from "../mcp/index.js";

const VERSION = "0.1.0";
const HELP = `nf ${VERSION}: one script per question, one evidence envelope per run.

Usage:
  nf run <script.ts | -> [options]   Run a script and print its envelope
  nf check <script.ts | -> [--args]  Read and check meta and args. Sends nothing
  nf catalog [table] [--source s]    The catalog of a source, as JSON
  nf types [--source s] [--out dir] [--scripts dir]
                                     Write script.d.ts, tables.d.ts and a tsconfig.json into --out (default
                                     .nf/types beside nf.yaml) that checks the scripts in --scripts (default
                                     scripts/ beside nf.yaml)
  nf adapter test [source]           Run the conformance suite against a source that holds the seeded
                                     shop, print its report and keep it in .nf/conformance/<source>.json
                                     beside nf.yaml
  nf sources [--check]               The sources, with type, engine and conformance level; --check signs on to
                                     each and makes a run's identity check
  nf runs                            The runs in the runs folder, newest first
  nf runs show <run id>              The envelope of one run
  nf scripts                         The saved scripts in scripts/ beside nf.yaml, with their parameters
  nf scripts save <name> --from-run <run id>
                                     Save a run's script as scripts/<name>.ts
  nf run --script <name> [options]   Run a saved script
  nf notes list [--status s]         The field notes, with their staleness checked against their sources
  nf notes accept <id> --by <name>   Accept a note, so that later runs see it
  nf notes reject <id>               Reject a note, so that no run sees it
  nf notes check                     Check every note's staleness, and mark the stale ones
  nf mcp [--mode observe|propose]    Serve the sources to an MCP client on stdio, with the tools search, describe
                                     and run, and one tool per named tool and saved script. Takes --config,
                                     --tools-file, --toolset, --budget, --runs-dir, --no-journal, --sql-commenter and
                                     --quiet; tokens come from NF_AUTH_<SERVICE>, not --auth. --mode is the highest mode
                                     the run tool allows (default observe); apply stays on the CLI. Without --config
                                     or NF_CONFIG it reads nf.yaml only in the folder it starts in, not its parents

Options of run:
  --config <file>        nf.yaml (default: $NF_CONFIG; without it the nearest nf.yaml or nf.yml from here up to the
                         repository root)
  --source <a,b>         Sources to configure; the first is the default (default: the first in the config)
  --args <json|@file>    Arguments, checked against meta.args
  --mode <mode>          observe (default), propose or apply
  --approve <t1,t2>      Approved change tokens (apply mode)
  --budget <k=v,...>     Set limits (only lower than nf.yaml sets): statements, rows, seconds, estimatedRows, resultBytes,
                         artifactBytes. Seconds may be fractional; the others are whole numbers
  --resume <run id>      Answer unchanged calls from an earlier run's journal
  --replay <run id>      Send nothing: answer every call from an earlier run's journal
  --runs-dir <dir>       Where run folders are kept (default: $NF_RUNS_DIR, then runsDir in the config, then ~/.nf/runs)
  --no-journal           Keep no run folder
  --script <name>        Run the saved script scripts/<name>.ts beside nf.yaml, in place of a script file
  --sql-commenter        Add /*nf_run='<id>',nf_ref='<ref>'*/ to each statement sent (also traceTags: true in nf.yaml)
  --quiet                No progress on stderr
  --compact              Print the JSON document on one line, whatever the command and even on failure
  --tools-file <file>    An MCP Toolbox tools.yaml whose sources and tools the run may use (repeatable).
                         When no nf.yaml or nf.yml is found, the files are the whole configuration
  --toolset <name>       Offer the script only the named tools of this Toolbox toolset
  --auth <service>=<file> A token for a Toolbox authService, read from the file (repeatable)

Exit codes: 0 returned, 1 script failed, 2 usage, 3 query failed, 4 refused, 5 sign-on, 6 budget spent, 7 approval.
nf adapter test exits 0 when the source reaches the level its card states, and 1 when it reaches a lower one.`;

// --compact is read from the raw arguments, so that it also holds for a failure before or inside option parsing.
const COMPACT = process.argv.slice(2).includes("--compact");
const out = (doc: unknown) => process.stdout.write(JSON.stringify(doc, null, COMPACT ? 0 : 2) + "\n");
const err = (line: string) => process.stderr.write(line + "\n");

const COMMANDS = ["run", "check", "catalog", "types", "adapter", "sources", "runs", "scripts", "notes", "mcp"];
const unknownCommand = (cmd: string) => new UsageError(`unknown command ${cmd}: give the command first, then its options. Commands: ${COMMANDS.join(", ")}`);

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
      throw new UsageError(`--args ${v}: cannot read the file: ${(e as Error).message}`, "BAD_ARGS");
    }
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new UsageError(`--args is not JSON: ${(e as Error).message}`, "BAD_ARGS");
  }
}

/** The options nf mcp takes. It refuses the others, such as --source and --auth, rather than ignore them. */
const MCP_OPTIONS = new Set(["config", "mode", "budget", "runs-dir", "no-journal", "quiet", "compact", "sql-commenter", "tools-file", "toolset"]);

const BUDGET_KEYS = ["statements", "rows", "seconds", "estimatedRows", "resultBytes", "artifactBytes"];

function parseBudget(v: string | undefined, base?: Record<string, number>): Partial<Limits> {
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
    if (eq < 0 || !BUDGET_KEYS.includes(k) || !pattern.test(n) || !Number.isFinite(num))
      throw new UsageError(`--budget ${kv}: use key=value with a key of ${BUDGET_KEYS.join(", ")}, and a whole number of 0 or more (seconds may be fractional)`);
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
      allowUnsafeIdentity: s.type === "mapepire" && s.engine === "db2i" && s.allowSpecialAuthorities === true,
      ...(s.restricted ? { restricted: s.restricted } : {}),
    };
  }
  return specs;
}

/** --auth <service>=<token file>, repeated: the run's identity. The token is read from the file, never from the command line. */
function parseAuth(items: string[]): Record<string, string> {
  // No prototype, so that a service named toString or __proto__ is a name like any other.
  const identity: Record<string, string> = Object.create(null);
  for (const item of items) {
    const eq = item.indexOf("=");
    const service = item.slice(0, eq).trim();
    const file = item.slice(eq + 1).trim();
    if (eq < 1 || !service || !file) throw new UsageError(`--auth ${item}: use <service>=<file that holds the token>`);
    if (service in identity) throw new UsageError(`--auth: ${service} is given twice`);
    try {
      identity[service] = readFileSync(file, "utf8").trim();
    } catch (e) {
      throw new UsageError(`--auth ${service}: cannot read the token file ${file}: ${(e as Error).message}`);
    }
  }
  return identity;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    err(HELP);
    // stdout carries one JSON document even here, so a caller that reads only stdout still sees why nf failed.
    if (!cmd) throw new UsageError(`give a command: ${COMMANDS.join(", ")}`);
    return EXIT.ok;
  }
  if (cmd === "--version" || cmd === "-v") {
    out({ version: VERSION });
    return EXIT.ok;
  }
  // The command comes first. Anything else, an option included, is refused here, before a config is looked for.
  if (!COMMANDS.includes(cmd)) throw unknownCommand(cmd);
  // parseArgs throws a plain error for an unknown option or a missing value; that is a usage error, not a script failure.
  let parsed;
  try {
    parsed = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        config: { type: "string" }, source: { type: "string" }, args: { type: "string" }, mode: { type: "string" },
        approve: { type: "string" }, budget: { type: "string" }, resume: { type: "string" }, replay: { type: "string" },
        "runs-dir": { type: "string" }, "no-journal": { type: "boolean" }, quiet: { type: "boolean" }, compact: { type: "boolean" },
        out: { type: "string" }, schema: { type: "string" }, scripts: { type: "string" }, status: { type: "string" }, by: { type: "string" },
        check: { type: "boolean" },
        script: { type: "string" },
        "sql-commenter": { type: "boolean" },
        "from-run": { type: "string" },
        "tools-file": { type: "string", multiple: true }, toolset: { type: "string" }, auth: { type: "string", multiple: true },
      },
    });
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  const { values, positionals } = parsed;

  if (cmd === "check") {
    const script = readScript(positionals[0]);
    // check reads no nf.yaml, so it knows the named tools of --tools-file only: a script that reads a tool at
    // module scope loads with them.
    const files = values["tools-file"] ?? [];
    const tools = files.length ? toolsetTools(loadToolbox(files), values.toolset).map((t) => ({ name: t.name, source: t.source })) : undefined;
    const meta = await readMeta(script.text, undefined, tools);
    const { schemaErrors } = await import("../runtime/meta.js");
    const problems = schemaErrors(meta.args, parseJsonArg(values.args));
    if (problems.length) throw new UsageError(`args do not match meta.args: ${problems.join("; ")}`, "BAD_ARGS");
    out({ ok: true, script: script.path, meta });
    return EXIT.ok;
  }

  if (cmd === "runs") {
    const [sub, id, ...extra] = positionals;
    if ((sub !== undefined && sub !== "show") || extra.length || (sub === undefined && id !== undefined)) throw new UsageError("nf runs takes no argument, or show <run id>");
    // The runs folder needs no nf.yaml when --runs-dir or NF_RUNS_DIR names it, or when there is none to read.
    let configRunsDir: string | undefined;
    if (!values["runs-dir"] && !process.env.NF_RUNS_DIR) {
      try {
        configRunsDir = loadConfig(values.config).runsDir;
      } catch (e) {
        if (!(e instanceof UsageError && e.code === "NO_CONFIG" && !values.config && !process.env.NF_CONFIG)) throw e;
      }
    }
    const runsDir = runsDirOf(values["runs-dir"], configRunsDir);
    out(sub === "show" ? showRun(runsDir, id) : { runsDir, runs: listRuns(runsDir) });
    return EXIT.ok;
  }

  // nf mcp refuses an option it does not use before a config is looked for, as an unknown option is refused.
  if (cmd === "mcp") {
    const unused = Object.keys(values).filter((k) => !MCP_OPTIONS.has(k));
    if (unused.includes("auth")) throw new UsageError("nf mcp takes no --auth: it reads each token from the environment variable NF_AUTH_<SERVICE>");
    if (unused.includes("source")) throw new UsageError("nf mcp takes no --source: it serves every source of the configuration, and a call picks one with its source argument");
    if (unused.length) throw new UsageError(`nf mcp takes no --${unused[0]}. It takes --${[...MCP_OPTIONS].join(", --")}`);
  }

  // nf mcp reads nf.yaml from the folder it starts in and no further, because the MCP client chooses that folder.
  const cfg = loadConfig(values.config, { toolsFiles: values["tools-file"] ?? [], walk: cmd !== "mcp" });
  const names =values.source ? values.source.split(",").map((s) => s.trim()).filter(Boolean) : [Object.keys(cfg.sources)[0]!];

  if (cmd === "sources") {
    if (positionals.length) throw new UsageError("nf sources takes no argument");
    const sources = await listSources(cfg, { check: values.check === true });
    out({ sources });
    const failed = sources.find((s) => s.check && !s.check.ok);
    return failed ? exitOf(failed.check!.error!.code) : EXIT.ok;
  }

  if (cmd === "scripts") {
    const [sub, name, ...extra] = positionals;
    if (sub === undefined) {
      out({ dir: scriptsDir(cfg.path), scripts: await listSavedScripts(cfg.path) });
      return EXIT.ok;
    }
    if (sub !== "save" || !name || extra.length || !values["from-run"]) throw new UsageError("nf scripts takes no argument, or save <name> --from-run <run id>");
    out({ ok: true, ...(await saveScriptFromRun(cfg.path, runsDirOf(values["runs-dir"], cfg.runsDir), name, values["from-run"])) });
    return EXIT.ok;
  }

  if (cmd === "run") {
    if (values.script !== undefined && positionals[0] !== undefined) throw new UsageError("give a script file or --script <name>, not both");
    const saved = values.script !== undefined ? loadSavedScript(cfg.path, values.script) : undefined;
    const script = saved ? { text: saved.text, path: saved.path } : readScript(positionals[0]);
    const mode = (values.mode ?? "observe") as Mode;
    // The flags are checked before the runs folder is created, so that a mistyped flag leaves nothing behind.
    if (!["observe", "propose", "apply"].includes(mode)) throw new UsageError(`--mode ${mode}: use observe, propose or apply`);
    const args = parseJsonArg(values.args);
    const budget = parseBudget(values.budget, cfg.budget);
    const identity = parseAuth(values.auth ?? []);
    if ((values.toolset !== undefined || Object.keys(identity).length) && !cfg.toolbox)
      throw new UsageError("--toolset and --auth need an MCP Toolbox file: list it under toolbox: in nf.yaml, or pass --tools-file");
    const runsDir = values["no-journal"] ? null : runsDirOf(values["runs-dir"], cfg.runsDir);
    if (runsDir) {
      try {
        mkdirSync(runsDir, { recursive: true, mode: 0o700 });
        // A runs folder inside the .nf beside nf.yaml journals rows there, so that .nf gets its .gitignore too.
        ensureNfDirHolding(join(dirname(cfg.path), ".nf"), runsDir);
      } catch (e) {
        throw new UsageError(`cannot create the runs folder ${runsDir}: ${(e as Error).message}`);
      }
    }
    const outcome = await run({
      script: script.text,
      scriptPath: script.path,
      args,
      sources: values.replay ? Object.fromEntries(names.map((n) => [n, { connect: () => Promise.reject(new Error("a replay connects to nothing")) }])) : sourceSpecs(cfg, names),
      // A replay without --source keeps the default source of the run it replays.
      ...(values.replay && !values.source ? {} : { defaultSource: names[0] }),
      mode,
      approve: values.approve?.split(",").map((s) => s.trim()).filter(Boolean),
      budget,
      runsDir,
      ...(values.resume ? { resume: values.resume } : {}),
      ...(values.replay ? { replay: values.replay } : {}),
      progress: values.quiet ? () => {} : err,
      notesDir: cfg.notesDir,
      tokenKeyFile: join(dirname(cfg.path), ".nf", "token.key"),
      traceTags: values["sql-commenter"] === true || cfg.traceTags === true,
      ...(saved?.argsSchema ? { argsSchema: saved.argsSchema } : {}),
      ...(cfg.toolbox ? { toolbox: cfg.toolbox, identity, ...(values.toolset !== undefined ? { toolset: values.toolset } : {}) } : {}),
    });
    out(outcome.envelope);
    return outcome.exit;
  }

  if (cmd === "mcp") {
    if (positionals.length) throw new UsageError("nf mcp takes no argument");
    const maxMode = values.mode ?? "observe";
    if (maxMode !== "observe" && maxMode !== "propose")
      throw new UsageError(`--mode ${maxMode}: nf mcp serves observe or propose; apply a change from the CLI with nf run --mode apply --approve <token>`);
    if (values.toolset !== undefined && !cfg.toolbox) throw new UsageError("--toolset needs an MCP Toolbox file: list it under toolbox: in nf.yaml, or pass --tools-file");
    // An unknown toolset is refused here, before the server starts.
    if (values.toolset !== undefined) toolsetTools(cfg.toolbox!, values.toolset);
    const runsDir = values["no-journal"] ? null : runsDirOf(values["runs-dir"], cfg.runsDir);
    if (runsDir) {
      try {
        mkdirSync(runsDir, { recursive: true, mode: 0o700 });
        // A runs folder inside the .nf beside nf.yaml journals rows there, so that .nf gets its .gitignore too.
        ensureNfDirHolding(join(dirname(cfg.path), ".nf"), runsDir);
      } catch (e) {
        throw new UsageError(`cannot create the runs folder ${runsDir}: ${(e as Error).message}`);
      }
    }
    // Every source of the configuration: a call picks the ones it uses.
    await serveStdio({
      sources: sourceSpecs(cfg, Object.keys(cfg.sources)),
      configPath: cfg.path,
      ...(cfg.toolbox ? { toolbox: cfg.toolbox } : {}),
      ...(values.toolset !== undefined ? { toolset: values.toolset } : {}),
      maxMode,
      runsDir,
      budget: parseBudget(values.budget, cfg.budget),
      notesDir: cfg.notesDir,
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
    const dir = cfg.notesDir ?? join(dirname(cfg.path), "notes");
    // A notes command reads only the catalog, after the same contract check as a run.
    const connect: NotesConnect = async (source) => {
      const adapter = await connectSource(resolveSource(cfg, source), cfg.path);
      try {
        checkContract(source, adapter.card?.contract);
      } catch (e) {
        await adapter.close();
        throw e;
      }
      return { columns: (t) => adapter.catalog.columns(t), close: () => adapter.close() };
    };
    if ((sub === "list" || sub === "check") && !id) {
      const status = values.status;
      if (status !== undefined && (sub !== "list" || !STATUSES.includes(status as NoteStatus)))
        throw new UsageError(sub === "list" ? `--status ${status}: use ${STATUSES.join(", ")}` : "nf notes check takes no --status");
      const r = await checkNotes(dir, configured, connect);
      if (sub === "list") {
        out({ notes: r.notes.filter((n) => status === undefined || n.status === status), invalid: r.invalid, unchecked: r.unchecked });
        return EXIT.ok;
      }
      out({ ok: !r.invalid.length, checked: r.notes.length, stale: r.stale, invalid: r.invalid, unchecked: r.unchecked });
      return r.invalid.length ? EXIT.script : EXIT.ok;
    }
    if (sub === "accept" && id && !extra.length) {
      if (!values.by) throw new UsageError("nf notes accept <id> --by <name>: name the person who accepts the note");
      out({ ok: true, note: await acceptNote(dir, id, values.by, configured, connect) });
      return EXIT.ok;
    }
    if (sub === "reject" && id && !extra.length) {
      out({ ok: true, note: rejectNote(dir, id) });
      return EXIT.ok;
    }
    throw new UsageError("nf notes takes list [--status s], accept <id> --by <name>, reject <id> or check");
  }

  if (cmd === "adapter") {
    const [sub, source, ...extra] = positionals;
    if (sub !== "test" || extra.length) throw new UsageError("nf adapter takes one subcommand: nf adapter test [source]");
    if (source && values.source) throw new UsageError("nf adapter test: name the source once, as an argument or with --source");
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
      allowUnsafeIdentity: s.type === "mapepire" && s.engine === "db2i" && s.allowSpecialAuthorities === true,
    });
    const doc = { source: name, connector: connector ? { package: connector.package, version: connector.version } : null, ...report };
    const file = conformancePath(dirname(cfg.path), name);
    try {
      ensureNfDir(join(dirname(cfg.path), ".nf"));
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(doc, null, 2) + "\n");
    } catch (e) {
      throw new UsageError(`cannot write the conformance report to ${file}: ${(e as Error).message}`);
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
      if (cmd === "catalog") {
        const table = positionals[0];
        if (table) out({ source: adapter.name, columns: await adapter.catalog.columns(table), keys: await adapter.catalog.keys(table) });
        else out({ source: adapter.name, card: adapter.card, identity: adapter.identity, schemas: await adapter.catalog.schemas(), tables: await adapter.catalog.tables(values.schema) });
        return EXIT.ok;
      }
      // The defaults sit beside nf.yaml, so that they agree with nf scripts about where scripts/ is. A value on
      // the command line is relative to the current folder, as every path there is.
      const nfDir = join(dirname(cfg.path), ".nf");
      const dir = resolve(values.out ?? join(nfDir, "types"));
      const scripts = resolve(values.scripts ?? join(dirname(cfg.path), "scripts"));
      const tables = await tablesDts(adapter, values.schema, { notesDir: cfg.notesDir ?? null, ...(s.restricted ? { restricted: s.restricted } : {}) });
      try {
        mkdirSync(dir, { recursive: true });
        ensureNfDirHolding(nfDir, dir);
        writeFileSync(join(dir, "script.d.ts"), readFileSync(new URL("../../spec/script.d.ts", import.meta.url), "utf8"));
        writeFileSync(join(dir, "tables.d.ts"), tables);
        writeFileSync(join(dir, "tsconfig.json"), JSON.stringify(tsconfig(relative(dir, scripts) || "."), null, 2) + "\n");
      } catch (e) {
        throw new UsageError(`cannot write the types to ${dir}: ${(e as Error).message}`);
      }
      out({ ok: true, wrote: ["script.d.ts", "tables.d.ts", "tsconfig.json"].map((f) => join(dir, f)) });
      return EXIT.ok;
    } finally {
      await adapter.close();
    }
  }
  throw unknownCommand(cmd);
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    // Only nf's own errors carry a documented code. Anything else, such as a Node system error with a code like
    // ENOENT, is a fault in nf and is reported as INTERNAL, so that every code a caller sees is in the reference.
    let code = "INTERNAL";
    let exit: number = EXIT.script;
    if (e instanceof UsageError) [code, exit] = [e.code, exitOf(e.code)];
    else if (e instanceof SignOnError) [code, exit] = [e.code, EXIT.signOn];
    else if (e instanceof DbError) [code, exit] = [e.code, STOP_EXIT[e.code] ?? EXIT.query];
    else if (e instanceof StopError && process.argv[2] === "mcp") [code, exit] = [e.code, STOP_EXIT[e.code] ?? EXIT.script];
    const message = (e as Error).message;
    // A raise site may carry its own advice in next; otherwise the code's entry gives it.
    const { next, see } = hintOf(code, (e as { next?: unknown }).next as string | undefined);
    // stdout of nf mcp carries only the protocol, so its failures go to stderr.
    if (process.argv[2] === "mcp") {
      err(`nf mcp: ${code}: ${message}`);
      err(`nf mcp: next: ${next}`);
    } else out({ ok: false, error: { code, message, next, see } });
    process.exit(exit);
  },
);
