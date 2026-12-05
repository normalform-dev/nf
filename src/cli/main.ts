#!/usr/bin/env node
// nf: the Normal Form command line. stdout carries one JSON document and nothing else; progress goes to stderr.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { connectPostgres } from "../adapters/postgres/index.js";
import { EXIT, SignOnError, UsageError } from "../runtime/errors.js";
import type { Limits } from "../runtime/meta.js";
import { type Mode, readMeta, run, type SourceSpec } from "../runtime/run.js";
import { type Config, loadConfig, resolveSource } from "./config.js";
import { tablesDts, tsconfig } from "./typesgen.js";

const VERSION = "0.1.0";
const HELP = `nf ${VERSION}: one script per question, one evidence envelope per run.

Usage:
  nf run <script.ts | -> [options]   Run a script and print its envelope
  nf check <script.ts | -> [--args]  Read and check meta and args. Sends nothing
  nf catalog [table] [--source s]    The catalog of a source, as JSON
  nf types [--source s] [--out dir] [--scripts dir]
                                     Write script.d.ts, tables.d.ts and a tsconfig.json that
                                     checks the scripts in --scripts (default ./scripts)

Options of run:
  --config <file>        nf.yaml (default: ./nf.yaml, or $NF_CONFIG)
  --source <a,b>         Sources to configure; the first is the default (default: the first in the config)
  --args <json|@file>    Arguments, checked against meta.args
  --mode <mode>          observe (default), propose or apply
  --approve <t1,t2>      Approved change tokens (apply mode)
  --budget <k=v,...>     Set limits (only lower than nf.yaml sets): statements, rows, seconds, estimatedRows, resultBytes
  --resume <run id>      Answer unchanged calls from an earlier run's journal
  --replay <run id>      Send nothing: answer every call from an earlier run's journal
  --runs-dir <dir>       Where run folders are kept (default: ~/.nf/runs, or runsDir in the config)
  --no-journal           Keep no run folder
  --quiet                No progress on stderr
  --compact              Print the envelope on one line

Exit codes: 0 returned, 1 script failed, 2 usage, 3 query failed, 4 refused, 5 sign-on, 6 budget spent, 7 approval.`;

const out = (doc: unknown, compact = false) => process.stdout.write(JSON.stringify(doc, null, compact ? 0 : 2) + "\n");
const err = (line: string) => process.stderr.write(line + "\n");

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
  const text = v.startsWith("@") ? readFileSync(v.slice(1), "utf8") : v;
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new UsageError(`--args is not JSON: ${(e as Error).message}`, "BAD_ARGS");
  }
}

function parseBudget(v: string | undefined, base?: Record<string, number>): Partial<Limits> {
  const b: Record<string, number> = { ...(base ?? {}) };
  for (const kv of (v ?? "").split(",").filter(Boolean)) {
    const [k, n] = kv.split("=");
    const num = Number(n);
    if (!k || !["statements", "rows", "seconds", "estimatedRows", "resultBytes"].includes(k) || !(num >= 0)) throw new UsageError(`--budget ${kv}: use statements=, rows=, seconds=, estimatedRows= or resultBytes= with a number`);
    b[k] = base?.[k] !== undefined ? Math.min(base[k]!, num) : num;
  }
  return b as Partial<Limits>;
}

function sourceSpecs(cfg: Config, names: string[]): Record<string, SourceSpec> {
  const specs: Record<string, SourceSpec> = {};
  for (const name of names) {
    const s = resolveSource(cfg, name);
    specs[name] = { connect: () => connectPostgres(s), allowWritableReader: s.allowWritableReader === true };
  }
  return specs;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    err(HELP);
    return cmd ? EXIT.ok : EXIT.usage;
  }
  if (cmd === "--version" || cmd === "-v") {
    out({ version: VERSION });
    return EXIT.ok;
  }
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      config: { type: "string" }, source: { type: "string" }, args: { type: "string" }, mode: { type: "string" },
      approve: { type: "string" }, budget: { type: "string" }, resume: { type: "string" }, replay: { type: "string" },
      "runs-dir": { type: "string" }, "no-journal": { type: "boolean" }, quiet: { type: "boolean" }, compact: { type: "boolean" },
      out: { type: "string" }, schema: { type: "string" }, scripts: { type: "string" },
    },
  });

  if (cmd === "check") {
    const script = readScript(positionals[0]);
    const meta = await readMeta(script.text);
    const { schemaErrors } = await import("../runtime/meta.js");
    const problems = schemaErrors(meta.args, parseJsonArg(values.args));
    if (problems.length) throw new UsageError(`args do not match meta.args: ${problems.join("; ")}`, "BAD_ARGS");
    out({ ok: true, script: script.path, meta });
    return EXIT.ok;
  }

  const cfg = loadConfig(values.config);
  const names = values.source ? values.source.split(",").map((s) => s.trim()).filter(Boolean) : [Object.keys(cfg.sources)[0]!];

  if (cmd === "run") {
    const script = readScript(positionals[0]);
    const mode = (values.mode ?? "observe") as Mode;
    const runsDir = values["no-journal"] ? null : resolve(values["runs-dir"] ?? process.env.NF_RUNS_DIR ?? cfg.runsDir ?? join(homedir(), ".nf", "runs"));
    if (runsDir) mkdirSync(runsDir, { recursive: true, mode: 0o700 });
    const outcome = await run({
      script: script.text,
      scriptPath: script.path,
      args: parseJsonArg(values.args),
      sources: values.replay ? Object.fromEntries(names.map((n) => [n, { connect: () => Promise.reject(new Error("a replay connects to nothing")) }])) : sourceSpecs(cfg, names),
      defaultSource: names[0],
      mode,
      approve: values.approve?.split(",").map((s) => s.trim()).filter(Boolean),
      budget: parseBudget(values.budget, cfg.budget),
      runsDir,
      ...(values.resume ? { resume: values.resume } : {}),
      ...(values.replay ? { replay: values.replay } : {}),
      progress: values.quiet ? () => {} : err,
    });
    out(outcome.envelope, values.compact);
    return outcome.exit;
  }

  if (cmd === "catalog" || cmd === "types") {
    if (names.length !== 1) throw new UsageError(`${cmd} reads one source`);
    const s = resolveSource(cfg, names[0]!);
    const adapter = await connectPostgres(s);
    try {
      if (cmd === "catalog") {
        const table = positionals[0];
        if (table) out({ source: adapter.name, columns: await adapter.catalog.columns(table), keys: await adapter.catalog.keys(table) }, values.compact);
        else out({ source: adapter.name, card: adapter.card, identity: adapter.identity, schemas: await adapter.catalog.schemas(), tables: await adapter.catalog.tables(values.schema) }, values.compact);
        return EXIT.ok;
      }
      const dir = resolve(values.out ?? join(".nf", "types"));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "script.d.ts"), readFileSync(new URL("../../spec/script.d.ts", import.meta.url), "utf8"));
      writeFileSync(join(dir, "tables.d.ts"), await tablesDts(adapter, values.schema));
      writeFileSync(join(dir, "tsconfig.json"), JSON.stringify(tsconfig(relative(dir, resolve(values.scripts ?? "scripts")) || "."), null, 2) + "\n");
      out({ ok: true, wrote: ["script.d.ts", "tables.d.ts", "tsconfig.json"].map((f) => join(dir, f)) });
      return EXIT.ok;
    } finally {
      await adapter.close();
    }
  }
  throw new UsageError(`unknown command ${cmd}. Commands: run, check, catalog, types`);
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    const code = e instanceof UsageError ? EXIT.usage : e instanceof SignOnError ? EXIT.signOn : EXIT.script;
    out({ ok: false, error: { code: (e as { code?: string }).code ?? "INTERNAL", message: (e as Error).message } });
    process.exit(code);
  },
);
