// The drift check: every copy of nf's surface matches the source it is generated from, the prelude and readMeta
// match script.d.ts, the script API's comments and examples are complete, and the user-facing docs and the skill name
// only commands, options, codes, globals, links and anchors that exist.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  differences,
  generate,
  readScriptApi,
  type Sources,
} from "../../scripts/gen-surface.js";
import {
  BUDGET_KEYS,
  COMMANDS,
  OPTIONS,
  optionsOf,
  TOP_COMMANDS,
} from "../../src/cli/options.js";
import { CODES, endsRunOf, STOP_EXIT } from "../../src/runtime/errors.js";
import { CODE_DOCS } from "../../src/runtime/hints.js";
import { DEFAULT_LIMITS } from "../../src/runtime/meta.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const read = (p: string) => readFileSync(join(root, p), "utf8");
const SOURCES: Sources = {
  CODES,
  STOP_EXIT,
  endsRunOf,
  CODE_DOCS,
  DEFAULT_LIMITS: DEFAULT_LIMITS as unknown as Sources["DEFAULT_LIMITS"],
  COMMANDS,
  OPTIONS: OPTIONS as unknown as Sources["OPTIONS"],
  BUDGET_KEYS,
};
const api = readScriptApi(read("spec/script.d.ts"));
const codes = new Set(Object.keys(CODES));

/** The user-facing docs and the skill, without design notes, the log or drafts. Files that do not exist yet are skipped. */
function userDocs(): string[] {
  const walk = (dir: string): string[] =>
    existsSync(join(root, dir))
      ? readdirSync(join(root, dir)).flatMap((f) =>
          statSync(join(root, dir, f)).isDirectory()
            ? walk(join(dir, f))
            : f.endsWith(".md")
              ? [join(dir, f)]
              : [],
        )
      : [];
  const single = [
    "README.md",
    "docs/reference.md",
    "docs/security.md",
    "docs/mcp.md",
    "docs/toolbox.md",
    "docs/connectors.md",
    "docs/quickstart.md",
    "docs/README.md",
    "docs/troubleshooting.md",
  ];
  return [
    ...single.filter((f) => existsSync(join(root, f))),
    ...walk("docs/guides"),
    ...walk("docs/dbs"),
    ...walk("skills"),
  ];
}

/** The code spans and the lines of fenced code blocks of a Markdown text, and its prose with both removed. */
function split(md: string): { code: string[]; prose: string } {
  const code: string[] = [];
  const prose = md
    .replace(/^```[^\n]*\n([\s\S]*?)^```/gm, (_m, body: string) => {
      code.push(...body.split("\n"));
      return "";
    })
    .replace(/(`+)([^`\n]|[^`\n][\s\S]*?[^`\n])\1/g, (_m, _t, body: string) => {
      code.push(body.trim());
      return "";
    });
  return { code, prose };
}

/** GitHub's anchor for a heading: lower case, punctuation other than - and _ removed, spaces as -. */
const slug = (heading: string) =>
  heading
    .replace(/`/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");

function anchorsOf(file: string): Set<string> {
  const text = readFileSync(file, "utf8").replace(/^```[\s\S]*?^```/gm, "");
  const out = new Set<string>();
  const seen = new Map<string, number>();
  for (const m of text.matchAll(/^#{1,6}\s+(.+?)\s*#*$/gm)) {
    const base = slug(m[1]!);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    out.add(n ? `${base}-${n}` : base);
  }
  for (const m of text.matchAll(/<a\s+(?:id|name)="([^"]+)"/g)) out.add(m[1]!);
  return out;
}

describe("the generated surface", () => {
  it("matches what scripts/gen-surface.ts writes from its sources (run npm run gen)", () => {
    expect(differences(generate(root, SOURCES), root)).toEqual([]);
  });

  it("has a CODE_DOCS entry for every code", () => {
    for (const c of codes)
      expect(CODE_DOCS[c as keyof typeof CODE_DOCS], c).toBeDefined();
  });

  it("lists in the prelude exactly the globals that script.d.ts declares", () => {
    const sf = ts.createSourceFile(
      "prelude.js",
      read("src/runtime/prelude.js"),
      ts.ScriptTarget.Latest,
      true,
    );
    let names: string[] | undefined;
    const visit = (n: ts.Node) => {
      if (
        ts.isVariableDeclaration(n) &&
        ts.isIdentifier(n.name) &&
        n.name.text === "globals" &&
        n.initializer &&
        ts.isObjectLiteralExpression(n.initializer)
      )
        names = n.initializer.properties.map((p) =>
          p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))
            ? p.name.text
            : "?",
        );
      ts.forEachChild(n, visit);
    };
    visit(sf);
    expect(names).toBeDefined();
    expect([...names!].sort()).toEqual(api.globals.map((g) => g.name).sort());
  });

  it("reads in meta exactly the fields of ScriptMeta", () => {
    const sf = ts.createSourceFile(
      "meta.ts",
      read("src/runtime/meta.ts"),
      ts.ScriptTarget.Latest,
      true,
    );
    const meta = sf.statements.find(
      (s): s is ts.InterfaceDeclaration =>
        ts.isInterfaceDeclaration(s) && s.name.text === "Meta",
    );
    const fields = meta!.members.map((m) =>
      m.name && ts.isIdentifier(m.name) ? m.name.text : "?",
    );
    expect(fields.sort()).toEqual(api.meta.map((m) => m.name).sort());
  });

  it("takes the budget keys from the Limits type", () => {
    expect([...BUDGET_KEYS].sort()).toEqual(
      Object.keys({ ...DEFAULT_LIMITS, estimatedRows: 0 }).sort(),
    );
  });

  it("gives every global and member a doc comment", () => {
    const missing = api.globals
      .flatMap((g) => [g, ...g.members])
      .filter((m) => !m.doc)
      .map((m) => m.name);
    expect(missing).toEqual([]);
  });

  it("takes every @example from a file in examples/scripts, as a contiguous excerpt after trimming each line", () => {
    const dir = join(root, "examples", "scripts");
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".ts"))
      .map((f) =>
        readFileSync(join(dir, f), "utf8")
          .split("\n")
          .map((l) => l.trim())
          .join("\n"),
      );
    for (const m of api.globals.flatMap((g) => [g, ...g.members]))
      for (const ex of m.examples) {
        const excerpt = ex
          .split("\n")
          .map((l) => l.trim())
          .join("\n");
        expect(
          files.some((f) => f.includes(excerpt)),
          `${m.name}: ${ex}`,
        ).toBe(true);
      }
  });
});

const globalsWithMembers = new Map(
  api.globals
    .filter((g) => g.members.length)
    .map((g) => [g.name, new Set(g.members.map((m) => m.name))]),
);

/** The commands and options that a Markdown text names in its code and do not exist. */
function commandProblems(file: string, md: string): string[] {
  const problems: string[] = [];
  for (const raw of split(md).code) {
    // A quoted value, such as the JSON of --args, is not an option.
    const line = raw.replace(/'[^']*'|"[^"]*"/g, "''");
    for (const m of line.matchAll(
      /(?:^|[\s(`|])(?:nf|main\.js)((?:\s+(?:-{1,2}[A-Za-z][\w-]*|[a-z][\w-]*|<[^>]*>|\[[^\]]*\]|[^\s|;&)]+))*)/g,
    )) {
      const words = m[1]!.trim().split(/\s+/).filter(Boolean);
      if (!words.length) continue;
      const cmd = words[0]!;
      // nf as a name, such as the MCP server's in claude mcp add nf -e ..., or a diagram's participant, is not the command.
      if (cmd.startsWith("--")) {
        if (cmd !== "--help" && cmd !== "--version")
          problems.push(`${file}: nf ${cmd}`);
        continue;
      }
      if (!/^[a-z][a-z-]*$/.test(cmd)) continue;
      if (!TOP_COMMANDS.includes(cmd) && cmd !== "help") {
        problems.push(`${file}: nf ${cmd} is not a command (${raw})`);
        continue;
      }
      const takes = new Set(optionsOf(cmd).map((o) => o.name));
      const shorts = new Set(
        optionsOf(cmd).flatMap((o) => (o.short ? [o.short] : [])),
      );
      for (const w of words.slice(1)) {
        const flag = /^--([a-z][\w-]*)/.exec(w)?.[1];
        if (flag && !takes.has(flag))
          problems.push(`${file}: nf ${cmd} takes no --${flag} (${raw})`);
        const short = /^-([A-Za-z])(?:$|=)/.exec(w)?.[1];
        if (short && !shorts.has(short))
          problems.push(`${file}: nf ${cmd} takes no -${short} (${raw})`);
      }
    }
  }
  return problems;
}

/** Whether two words are within two edits of each other. */
function near(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 2) return false;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [
    i,
    ...Array<number>(b.length).fill(0),
  ]);
  for (let j = 1; j <= b.length; j++) d[0]![j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i]![j] = Math.min(
        d[i - 1]![j]! + 1,
        d[i]![j - 1]! + 1,
        d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
  return d[a.length]![b.length]! <= 2;
}

/**
 * The error codes that a Markdown text names in its code and do not exist. Db2 for i routines and environment
 * variables are also written in capitals with underscores, so a token counts as a code when nf guide names it, or
 * when it is close to a code: within two edits of one, or starting as only codes start. nf's environment variables
 * start with NF_ and are never codes.
 */
function codeProblems(file: string, md: string): string[] {
  const problems: string[] = [];
  for (const span of split(md).code) {
    for (const g of span.matchAll(/nf guide ([A-Z][A-Z_]+)\b/g))
      if (!codes.has(g[1]!)) problems.push(`${file}: nf guide ${g[1]}`);
    if (
      !/^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$/.test(span) ||
      codes.has(span) ||
      span.startsWith("NF_")
    )
      continue;
    if (
      /^(SCRIPT|BAD|NO|IDENTITY|UNKNOWN)_/.test(span) ||
      [...codes].some((c) => near(span, c))
    )
      problems.push(`${file}: ${span} is not an error code`);
  }
  return problems;
}

/** The members of globals that a Markdown text names in its code and that do not exist. */
function memberProblems(file: string, md: string): string[] {
  const problems: string[] = [];
  for (const span of split(md).code)
    for (const m of span.matchAll(
      /(?<![\w.])(sql|catalog|notes|local|budget)\.([A-Za-z]\w*)\b/g,
    )) {
      const members = globalsWithMembers.get(m[1]!);
      // notes.accept is a field of a source in nf.yaml, not a member of the notes global.
      if (m[0] === "notes.accept" && span[m.index! + m[0].length] !== "(")
        continue;
      if (members && !members.has(`${m[1]}.${m[2]}`))
        problems.push(`${file}: ${m[0]}`);
    }
  return problems;
}

describe("the docs checks", () => {
  it("catch a misspelled command, option, code and member, and pass the right ones", () => {
    const bad =
      "Run `nf runn`, `nf run --mdoe propose`, `nf guide BUDGET_EXCEDED`, `SCRIPT_TIMEOUT` and `catalog.searh(text)`.";
    expect(commandProblems("x.md", bad)).toEqual([
      "x.md: nf runn is not a command (nf runn)",
      "x.md: nf run takes no --mdoe (nf run --mdoe propose)",
    ]);
    expect(codeProblems("x.md", bad)).toEqual([
      "x.md: nf guide BUDGET_EXCEDED",
      "x.md: SCRIPT_TIMEOUT is not an error code",
    ]);
    expect(memberProblems("x.md", bad)).toEqual(["x.md: catalog.searh"]);
    const good =
      'Run `nf run --mode propose`, `nf guide BUDGET_EXCEEDED`, `NF_CONFIG`, `SEND_EMAIL` and `catalog.search(text)`.\n\n```bash\nnf run - --args \'{"x": "--y"}\'\n```\n';
    expect([
      ...commandProblems("x.md", good),
      ...codeProblems("x.md", good),
      ...memberProblems("x.md", good),
    ]).toEqual([]);
  });
});

describe("the user-facing docs and the skill", () => {
  const docs = userDocs();

  it("are found", () => {
    expect(docs).toContain("docs/reference.md");
  });

  it("name only commands and options that exist", () => {
    expect(docs.flatMap((f) => commandProblems(f, read(f)))).toEqual([]);
  });

  it("name only error codes that exist", () => {
    expect(docs.flatMap((f) => codeProblems(f, read(f)))).toEqual([]);
  });

  it("name only members of the globals that exist", () => {
    expect(docs.flatMap((f) => memberProblems(f, read(f)))).toEqual([]);
  });

  it("link only to files and anchors that exist", () => {
    const problems: string[] = [];
    for (const file of docs) {
      const { prose } = split(read(file));
      for (const m of prose.matchAll(/\]\(([^)\s]+)\)/g)) {
        const target = m[1]!;
        if (/^[a-z]+:/i.test(target)) continue;
        const [path, anchor] = target.split("#") as [
          string,
          string | undefined,
        ];
        const abs = path
          ? resolve(dirname(join(root, file)), path)
          : join(root, file);
        if (!existsSync(abs)) {
          problems.push(`${file}: ${target} does not exist`);
          continue;
        }
        if (anchor && abs.endsWith(".md") && !anchorsOf(abs).has(anchor))
          problems.push(
            `${file}: ${target} has no anchor in ${relative(root, abs)}`,
          );
      }
    }
    expect(problems).toEqual([]);
  });

  it("list in the reference's nf.yaml table every top-level key that loadConfig reads", () => {
    const config = read("src/cli/config.ts");
    const body = config.slice(
      config.indexOf("export function loadConfig"),
      config.indexOf("export function resolveSource"),
    );
    const keys = new Set([
      ...[...body.matchAll(/\braw\.(\w+)/g)].map((m) => m[1]!),
      ...[...body.matchAll(/"(\w+)" in doc/g)].map((m) => m[1]!),
      ...[...body.matchAll(/\(doc as \{ (\w+)\?/g)].map((m) => m[1]!),
    ]);
    expect(keys).toContain("traceTags");
    const ref = read("docs/reference.md");
    const table = ref.slice(
      ref.indexOf("## nf.yaml"),
      ref.indexOf("\n## ", ref.indexOf("## nf.yaml") + 1),
    );
    const listed = [...table.matchAll(/^\| `([\w]+)/gm)].map((m) => m[1]!);
    for (const k of keys) expect(listed, k).toContain(k);
  });
});
