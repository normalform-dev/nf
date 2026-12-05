// The examples suite without a database: every example starts with its Question and Uses lines, is listed in
// manifest.json and README.md, names only real parts of the script API and type-checks against spec/script.d.ts;
// together the examples use every global, member and meta field; and every error code that a script fixes has a
// recovery pair in examples/recover or a reason in EXEMPT, as does every cause of REFUSED in REFUSED_CAUSES.
// test/pg/examples.test.ts runs them.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { CODES } from "../../src/runtime/errors.js";
import { type Manifest, type RecoveryRun, readHeader, surfaceNames } from "./examples-lib.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const scriptsDir = join(root, "examples", "scripts");
const recoverDir = join(root, "examples", "recover");
const scripts = readdirSync(scriptsDir).filter((f) => f.endsWith(".ts")).sort();
const manifest = JSON.parse(readFileSync(join(scriptsDir, "manifest.json"), "utf8")) as Manifest;
const text = (file: string) => readFileSync(file, "utf8");
const pairs = readdirSync(recoverDir).sort().flatMap((code) => readdirSync(join(recoverDir, code)).sort().map((cause) => ({ code, cause, dir: join(recoverDir, code, cause) })));

/**
 * The codes a script fixes. src/runtime/hints.ts gives each code an owner in CODE_DOCS; until that file is on main,
 * this list stands in for its owner "script". The test reads CODE_DOCS whenever the file exists, so the list then
 * goes unused and can be deleted.
 */
const SCRIPT_OWNED_UNTIL_CODE_DOCS = [
  "UNKNOWN_COLUMN", "UNKNOWN_TABLE", "SYNTAX", "TYPE", "TIMEOUT", "REFUSED", "READ_ONLY", "RESTRICTED", "BUDGET_EXCEEDED",
  "ESTIMATE_EXCEEDED", "TIME_EXCEEDED", "SCRIPT_ERROR", "SCRIPT_UNKNOWN_COLUMN", "SCRIPT_CPU_LIMIT", "SCRIPT_MEMORY_LIMIT",
  "SCRIPT_STACK_LIMIT", "SCRIPT_BAD_STATEMENT", "BAD_ARTIFACT_NAME", "RESULT_INVALID", "BAD_SCRIPT", "SCRIPT_SYNTAX", "BAD_META",
  "BAD_ARGS", "TOO_MANY_SOURCES", "NO_SOURCE", "OTHER",
];

/** Script-owned codes that no single script run on the seeded shop can end with, and why. */
const EXEMPT: Record<string, string> = {
  USAGE: "only a malformed command line raises it, such as an unknown option, and a script cannot",
  BAD_RUN_ID: "only a --resume or --replay value that is not a run id raises it",
  NO_SUCH_RUN: "only a --resume or --replay naming a run that the runs folder does not hold raises it",
  REPLAY_MISS: "only a sequence of runs raises it: a replay of a run whose script has changed since",
};

/**
 * Each place in src/runtime/run.ts that refuses a call with REFUSED, found by a part of its message, with the
 * recovery pair of examples/recover/REFUSED that shows its fix, or the reason no script can fix it. A new raise
 * site fails the test until it is added here.
 */
const REFUSED_CAUSES: Record<string, { pair: string } | { exempt: string }> = {
  "reading meta": { exempt: "only nf's own reading of a script's meta raises it, and that sends no call" },
  "the workspace has no writer": { pair: "workspace-write" },
  "propose needs a run started in propose": { pair: "propose-in-observe" },
  "apply needs a run started in apply mode": { exempt: "only a person applies a change, by approving its token" },
  "has no writer identity": { exempt: "the source needs a writer identity in nf.yaml, which only a person can add" },
  "that starts with its verb": { pair: "statement-not-leading-verb" },
  "has no RETURNING": { exempt: "the engine cannot report the rows a change touches, and no script changes that" },
  "nothing may follow its semicolon": { pair: "two-statements" },
  "remove the statement's RETURNING clause": { pair: "returning-given" },
  "keeps no run folder": { pair: "save-without-run-folder" },
  "this run has no notes folder": { exempt: "nf run and nf mcp always give a run the notes folder of nf.yaml, so only a program that calls run() without one meets it" },
  "a call it did not await": { exempt: "the script has already returned, so this refusal never ends a run" },
};

async function scriptOwned(): Promise<string[]> {
  // A path in a variable, so that the type check does not need the file before it exists.
  const hints = join(root, "src", "runtime", "hints.ts");
  if (!existsSync(hints)) return SCRIPT_OWNED_UNTIL_CODE_DOCS;
  const docs = ((await import(hints)) as { CODE_DOCS: Record<string, { owner: string }> }).CODE_DOCS;
  return Object.entries(docs).filter(([, d]) => d.owner === "script").map(([code]) => code);
}

describe("the examples in examples/scripts", () => {
  it("are at least twenty-five, each starting with its Question and Uses lines", () => {
    expect(scripts.length).toBeGreaterThanOrEqual(25);
    for (const f of scripts) {
      const h = readHeader(text(join(scriptsDir, f)));
      expect(h.question, `${f}: // Question: <one sentence>`).toMatch(/^[A-Z].+\?$/);
      expect(h.uses.length, `${f}: // Uses: <names>`).toBeGreaterThan(0);
    }
  });

  it("are each listed in manifest.json, which names no other file", () => {
    const listed = new Set(manifest.examples.flatMap((e) => [e.script, ...(e.steps ?? []).map((s) => s.script).filter((s): s is string => !!s)]));
    expect([...new Set(manifest.examples.map((e) => e.script))].sort()).toEqual(scripts);
    for (const s of listed) expect(scripts, `manifest.json names ${s}`).toContain(s);
    for (const e of manifest.examples) expect([1, 2, 3, 4, 5], `${e.script}: level`).toContain(e.level);
  });

  it("are each listed in README.md with their question", () => {
    const readme = text(join(scriptsDir, "README.md"));
    for (const f of scripts) {
      expect(readme, `README.md links ${f}`).toContain(`](${f})`);
      expect(readme, `README.md gives the question of ${f}`).toContain(readHeader(text(join(scriptsDir, f))).question);
    }
  });

  it("name only real parts of the script API in their Uses lines, and use each one they name", () => {
    const names = new Set(surfaceNames(root));
    for (const f of [...scripts.map((s) => join(scriptsDir, s)), ...pairs.flatMap((p) => [join(p.dir, "fails.ts"), join(p.dir, "fixed.ts")])]) {
      const t = text(f);
      const body = t.split("\n").slice(2).join("\n");
      for (const u of readHeader(t).uses) {
        expect(names.has(u), `${f}: ${u} is not a global, member or meta field of spec/script.d.ts`).toBe(true);
        // A light check that the file does what its Uses line says: the name's last part appears in the code.
        expect(body, `${f} uses ${u}`).toMatch(new RegExp(`\\b${u.split(".").at(-1)}\\b`));
      }
    }
  });

  it("together use every global, member and meta field of spec/script.d.ts", () => {
    const used = new Set(scripts.flatMap((f) => readHeader(text(join(scriptsDir, f))).uses));
    expect(surfaceNames(root).filter((n) => !used.has(n))).toEqual([]);
  });

  it("type-check against spec/script.d.ts, as do the fixed scripts of the recovery pairs", () => {
    const files = [...scripts.map((s) => join(scriptsDir, s)), ...pairs.map((p) => join(p.dir, "fixed.ts"))];
    const program = ts.createProgram([join(root, "spec", "script.d.ts"), ...files], {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022, moduleResolution: ts.ModuleResolutionKind.Bundler,
      strict: true, noEmit: true, lib: ["lib.es2023.d.ts"], types: [],
    });
    const problems = ts.getPreEmitDiagnostics(program).map((d) => `${d.file?.fileName ?? ""}: ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`);
    expect(problems).toEqual([]);
  });
});

describe("the comments of spec/script.d.ts", () => {
  const path = join(root, "spec", "script.d.ts");
  const source = text(path);
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.ES2022, true);
  /** The doc comment just before a node, without its delimiters and leading stars, or null. */
  const docOf = (node: ts.Node): string[] | null => {
    const ranges = ts.getLeadingCommentRanges(source, node.pos) ?? [];
    const last = ranges.at(-1);
    if (!last || !source.slice(last.pos, last.end).startsWith("/**")) return null;
    return source.slice(last.pos + 3, last.end - 2).split("\n").map((l) => l.replace(/^\s*\* ?/, "").trimEnd()).filter((l, i, a) => l || (i > 0 && i < a.length - 1));
  };
  const globals = file.statements.filter((s): s is ts.VariableStatement | ts.FunctionDeclaration => ts.isVariableStatement(s) || ts.isFunctionDeclaration(s));
  const nameOf = (s: ts.VariableStatement | ts.FunctionDeclaration) =>
    ts.isFunctionDeclaration(s) ? s.name!.text : s.declarationList.declarations[0]!.name.getText(file);
  const exampleLines = scripts.map((f) => text(join(scriptsDir, f)).split("\n").map((l) => l.trim()));

  it("give every global a doc comment with an @example of two to four lines, copied from an example", () => {
    const seen = new Set<string>();
    for (const g of globals) {
      const name = nameOf(g);
      // pipeline has three overloads; the first carries the comment.
      if (seen.has(name)) continue;
      seen.add(name);
      const doc = docOf(g);
      expect(doc, `${name} has a doc comment`).not.toBeNull();
      const at = doc!.findIndex((l) => l.startsWith("@example"));
      expect(at, `${name} has an @example`).toBeGreaterThanOrEqual(0);
      const example = doc!.slice(at + 1).map((l) => l.trim());
      expect(example.length, `${name}: the @example has two to four lines`).toBeGreaterThanOrEqual(2);
      expect(example.length, `${name}: the @example has two to four lines`).toBeLessThanOrEqual(4);
      const found = exampleLines.some((lines) => lines.some((_, i) => example.every((l, k) => lines[i + k] === l)));
      expect(found, `${name}: the @example is a run of lines of a file in examples/scripts:\n${example.join("\n")}`).toBe(true);
    }
    expect(seen.size).toBe(16);
  });

  it("give every member of the globals' types and every ScriptMeta field a doc comment", () => {
    const interfaces = ["ScriptMeta", "SqlTag", "Query", "Provenance", "Catalog", "Notes", "Source", "Workspace", "Meter", "SecondsMeter", "ToolCall"];
    const missing: string[] = [];
    for (const s of file.statements)
      if (ts.isInterfaceDeclaration(s) && interfaces.includes(s.name.text))
        for (const m of s.members) if (!docOf(m)) missing.push(`${s.name.text}.${m.name?.getText(file) ?? "(call)"}`);
    const budget = globals.find((g) => nameOf(g) === "budget") as ts.VariableStatement;
    for (const m of (budget.declarationList.declarations[0]!.type as ts.TypeLiteralNode).members) if (!docOf(m)) missing.push(`budget.${m.name!.getText(file)}`);
    expect(missing).toEqual([]);
  });
});

describe("the recovery pairs in examples/recover", () => {
  it("each hold fails.ts and fixed.ts with their header lines, and a run.json with its cause", () => {
    expect(pairs.length).toBeGreaterThan(0);
    for (const p of pairs) {
      expect(Object.keys(CODES), `${p.code} is an error code`).toContain(p.code);
      expect(p.cause, `${p.code}/${p.cause}: a kebab-case cause`).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      expect(readdirSync(p.dir).sort()).toEqual(["fails.ts", "fixed.ts", "run.json"]);
      for (const f of ["fails.ts", "fixed.ts"]) {
        const h = readHeader(text(join(p.dir, f)));
        expect(h.question, `${p.code}/${p.cause}/${f}`).toMatch(/^[A-Z].+\?$/);
        expect(h.uses.length, `${p.code}/${p.cause}/${f}`).toBeGreaterThan(0);
      }
      const r = JSON.parse(text(join(p.dir, "run.json"))) as RecoveryRun;
      expect(r.cause, `${p.code}/${p.cause}: run.json cause is one sentence`).toMatch(/^[A-Za-z].+\.$/);
      for (const k of Object.keys(r)) expect(["cause", "args", "mode", "budget", "source", "noJournal", "fixed"], `${p.code}/${p.cause}: run.json ${k}`).toContain(k);
      for (const k of Object.keys(r.fixed ?? {})) expect(["args", "mode", "budget", "source", "noJournal"], `${p.code}/${p.cause}: run.json fixed.${k}`).toContain(k);
      if (r.mode) expect(["observe", "propose"]).toContain(r.mode);
    }
  });

  it("cover every code whose owner is script, with a pair or a reason it has none", async () => {
    const owned = await scriptOwned();
    const covered = new Set(pairs.map((p) => p.code));
    expect(owned.filter((c) => !covered.has(c) && !(c in EXEMPT))).toEqual([]);
    for (const c of Object.keys(EXEMPT)) {
      expect(Object.keys(CODES), `${c} is an error code`).toContain(c);
      expect(covered.has(c), `${c} has a pair and an exemption`).toBe(false);
    }
  });

  it("give REFUSED one pair for each cause an agent can fix, and a reason for each other cause", () => {
    const run = text(join(root, "src", "runtime", "run.ts"));
    // Every REFUSED raise site: the text of its message, as a string or a template literal.
    const sites = [...run.matchAll(/stop\("REFUSED", (?:"((?:[^"\\]|\\.)*)"|`([^`]*)`)|code: "REFUSED", message: "([^"]*)"/g)].map((m) => m[1] ?? m[2] ?? m[3]!);
    expect(sites.length).toBeGreaterThan(0);
    for (const site of sites) expect(Object.keys(REFUSED_CAUSES).filter((k) => site.includes(k)), `REFUSED_CAUSES names the raise site "${site}" once`).toHaveLength(1);
    for (const k of Object.keys(REFUSED_CAUSES)) expect(sites.some((site) => site.includes(k)), `"${k}" is part of a REFUSED message in run.ts`).toBe(true);
    const wanted = Object.values(REFUSED_CAUSES).flatMap((c) => ("pair" in c ? [c.pair] : [])).sort();
    expect(pairs.filter((p) => p.code === "REFUSED").map((p) => p.cause)).toEqual(wanted);
  });
});
