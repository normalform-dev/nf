// gen-surface: writes every copy of nf's surface from the five sources that hold it. spec/script.d.ts gives the
// globals, their members and the meta fields; src/cli/options.ts the commands and options; CODE_DOCS with CODES
// and STOP_EXIT the error codes, exit codes and next steps; the description fields of spec/envelope.schema.json the
// envelope; and DEFAULT_LIMITS the budget defaults. It writes src/generated/surface.json, which nf guide and the MCP
// server read at run time, the regions of docs/reference.md between <!-- nf:gen NAME --> and <!-- /nf:gen -->, the
// region of docs/troubleshooting.md that lists the codes a person fixes, and, when skills/normalform exists, the
// skill's generated references.
//
//   npm run gen              write everything
//   npm run gen -- --check   write nothing; print a diff and exit 1 when anything differs
//
// It runs under Node's type stripping, so it uses only erasable syntax, and it reads the TypeScript sources through
// a resolve hook that maps their .js specifiers to the .ts files. test/unit/surface.test.ts calls generate() with
// the same modules imported the usual way.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import type { CommandDoc, OptionDoc } from "../src/cli/options.js";
import type { GlobalDoc, MemberDoc, Surface } from "../src/cli/surface.js";

/** The modules the generator reads. */
export interface Sources {
  CODES: Record<string, number>;
  STOP_EXIT: Record<string, number>;
  CODE_DOCS: Record<string, { meaning: string; owner: string; next: string }>;
  DEFAULT_LIMITS: Record<string, number | undefined>;
  COMMANDS: CommandDoc[];
  OPTIONS: OptionDoc[];
  BUDGET_KEYS: readonly string[];
}

const collapse = (s: string) => s.replace(/\s+/g, " ").trim();
const firstSentence = (text: string) => {
  const m = /^(.+?[.!?])(\s|$)/s.exec(text.trim());
  return collapse(m ? m[1]! : text.trim());
};

/**
 * The doc comment of a declaration, read from its text rather than from TypeScript's tags, because prose such as
 * "its @param lines" is not a tag. An @example that starts a line runs to the next tag that starts a line.
 */
function jsDocOf(node: ts.Node): { doc: string; examples: string[] } {
  const docs = ts.getJSDocCommentsAndTags(node).filter(ts.isJSDoc);
  const parts: string[] = [];
  const examples: string[] = [];
  for (const d of docs) {
    const lines = d
      .getText()
      .replace(/^\/\*\*/, "")
      .replace(/\*\/$/, "")
      .split("\n")
      .map((l) => l.replace(/^\s*\* ?/, "").replace(/\s+$/, ""));
    let current: string[] = [];
    let inExample = false;
    const flush = () => {
      const text = current.join("\n").replace(/^\n+|\s+$/g, "");
      if (inExample) examples.push(text);
      else if (text) parts.push(text);
      current = [];
    };
    for (const l of lines) {
      const tag = /^@(\w+)\s?(.*)$/.exec(l.trim());
      if (tag) {
        flush();
        inExample = tag[1] === "example";
        current.push(inExample ? tag[2]! : l.trim());
      } else current.push(l);
    }
    flush();
  }
  return { doc: parts.join("\n\n").trim(), examples: examples.filter(Boolean) };
}

/** The text of a declaration without its doc comment, on one line. */
const signatureOf = (node: ts.Node) =>
  collapse(node.getText())
    .replace(/^declare (const|function) /, "")
    .replace(/^readonly /, "")
    .replace(/;$/, "")
    .replace(/\( /g, "(")
    .replace(/,? \)/g, ")");

/** The globals, their members and ScriptMeta's fields, read from spec/script.d.ts. */
export function readScriptApi(text: string): {
  globals: GlobalDoc[];
  meta: Surface["meta"];
} {
  const sf = ts.createSourceFile(
    "script.d.ts",
    text,
    ts.ScriptTarget.Latest,
    true,
  );
  const types = new Map<
    string,
    ts.InterfaceDeclaration | ts.TypeAliasDeclaration
  >();
  for (const s of sf.statements)
    if (ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s))
      types.set(s.name.text, s);

  const membersOf = (
    owner: string,
    type: ts.TypeNode | undefined,
  ): MemberDoc[] => {
    let elements: readonly ts.TypeElement[] | undefined;
    if (type && ts.isTypeLiteralNode(type)) elements = type.members;
    else if (
      type &&
      ts.isTypeReferenceNode(type) &&
      ts.isIdentifier(type.typeName)
    ) {
      const decl = types.get(type.typeName.text);
      if (decl && ts.isInterfaceDeclaration(decl)) elements = decl.members;
    }
    const out = new Map<string, MemberDoc>();
    for (const m of elements ?? []) {
      if (
        !(ts.isPropertySignature(m) || ts.isMethodSignature(m)) ||
        !m.name ||
        !ts.isIdentifier(m.name)
      )
        continue;
      const name = `${owner}.${m.name.text}`;
      const { doc, examples } = jsDocOf(m);
      const entry = out.get(name) ?? {
        name,
        signatures: [],
        summary: "",
        doc: "",
        examples: [],
      };
      entry.signatures.push(`${owner}.${signatureOf(m)}`);
      if (doc && !entry.doc)
        [entry.doc, entry.summary] = [doc, firstSentence(doc)];
      entry.examples.push(...examples);
      out.set(name, entry);
    }
    return [...out.values()];
  };

  const globals = new Map<string, GlobalDoc>();
  for (const s of sf.statements) {
    const declared =
      ts.canHaveModifiers(s) &&
      ts.getModifiers(s)?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword);
    if (!declared) continue;
    if (ts.isVariableStatement(s)) {
      for (const d of s.declarationList.declarations) {
        if (!ts.isIdentifier(d.name)) continue;
        const { doc, examples } = jsDocOf(d);
        const name = d.name.text;
        globals.set(name, {
          name,
          kind: "const",
          signatures: [collapse(`${name}: ${d.type?.getText() ?? "unknown"}`)],
          summary: doc ? firstSentence(doc) : "",
          doc,
          examples,
          members: membersOf(name, d.type),
        });
      }
    } else if (ts.isFunctionDeclaration(s) && s.name) {
      const name = s.name.text;
      const { doc, examples } = jsDocOf(s);
      const g = globals.get(name) ?? {
        name,
        kind: "function" as const,
        signatures: [],
        summary: "",
        doc: "",
        examples: [],
        members: [],
      };
      g.signatures.push(signatureOf(s));
      if (doc && !g.doc) [g.doc, g.summary] = [doc, firstSentence(doc)];
      g.examples.push(...examples);
      globals.set(name, g);
    }
  }
  const metaDecl = types.get("ScriptMeta");
  const meta: Surface["meta"] = [];
  if (metaDecl && ts.isInterfaceDeclaration(metaDecl))
    for (const m of metaDecl.members)
      if (ts.isPropertySignature(m) && m.name && ts.isIdentifier(m.name))
        meta.push({
          name: m.name.text,
          required: !m.questionToken,
          type: collapse(m.type?.getText() ?? "unknown"),
          doc: jsDocOf(m).doc,
        });
  return { globals: [...globals.values()], meta };
}

/**
 * What a top-level field holds beyond its one-line description in the schema. surface.json keeps it as the field's
 * detail, so that the reference's table and nf guide envelope (and the MCP guide tool) both print it after the
 * description. The field names here are the schema's own; spec/envelope.schema.json describes each of them in full.
 */
const ENVELOPE_DETAIL: Record<string, string> = {
  script:
    "It holds the script's `name`, its `sha256` and the `path` of the copy kept in the run folder",
  run: "It holds the run `id`, the `mode`, `elapsed_ms`, the run it resumed (`resumed_from`) and whether it was a `replay`",
  sources:
    'Each entry gives the source\'s `engine`, `version`, conformance `level`, the version of the adapter contract its adapter implements (`contract`), its reading `identity` and its `read_only` mechanisms. `writer` names the writer identity, and is present only on a source where a `propose` or `apply` ran. `connector` is present on a `type: module` source and gives the connector\'s `package` and `version`, both `null` for a connector named by a path, and its `level`: `"proven"` when [`nf adapter test`](#the-conformance-suite) proved the card\'s level for that package and version, and `"declared"` otherwise. `job` is present on a Db2 for i source and gives the qualified name (`number/user/name`) of the database job on the IBM i that the reader signed on in. When a statement passes its deadline and the Mapepire server does not answer the cancel within two seconds, `nf` stops that server and starts a new one, so the reads after it run in another job that `job` does not name',
  evidence:
    "Each entry gives the statement, its canonical form (`portable`), its `params`, its `rows`, its timing, and whether the journal answered it (`cached`). A call of a named tool has `kind: \"tool\"` and names the tool in `tool`; its `statement` is the tool's statement as sent and its `params` are the bound values, a value filled from the run's identity included. A [workspace](#workspace) load adds an entry of kind `load`, whose `table` names the workspace table and whose `from` gives the ref of the call whose rows filled it, when `nf` can tell",
  changes:
    "Each entry gives the change's `token`, `verb`, `table`, `affected` rows and whether it was `applied`",
  budget:
    "It has `artifact_bytes` for `save()`, and `estimated_rows` when that limit is set",
  warnings:
    "nf also warns when a run in apply mode returned without proposing a token that `--approve` gave it, so that nothing was applied for that token",
};

/** The envelope's fields, from the schema's descriptions and ENVELOPE_DETAIL. */
function readEnvelope(schema: Record<string, unknown>): Surface["envelope"] {
  const props = schema.properties as Record<
    string,
    { description?: string; $ref?: string }
  >;
  const required = new Set(schema.required as string[]);
  const defs = schema.$defs as Record<
    string,
    {
      properties?: Record<string, { description?: string }>;
      required?: string[];
    }
  >;
  const out: Surface["envelope"] = [];
  for (const [field, p] of Object.entries(props)) {
    const detail = ENVELOPE_DETAIL[field];
    out.push({
      field,
      required: required.has(field),
      description: p.description ?? "",
      ...(detail ? { detail } : {}),
    });
    if (field === "error") {
      const e = defs.error!;
      for (const [k, v] of Object.entries(e.properties ?? {}))
        if (v.description)
          out.push({
            field: `error.${k}`,
            required: (e.required ?? []).includes(k),
            description: v.description,
          });
    }
  }
  return out;
}

/** The exit codes' meanings, from the doc comments on EXIT in src/runtime/errors.ts. */
function readExits(
  errorsTs: string,
  codes: Record<string, number>,
): Surface["exits"] {
  const sf = ts.createSourceFile(
    "errors.ts",
    errorsTs,
    ts.ScriptTarget.Latest,
    true,
  );
  const out: Surface["exits"] = [];
  const visit = (n: ts.Node) => {
    if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.name.text === "EXIT" &&
      n.initializer
    ) {
      let init: ts.Expression = n.initializer;
      while (ts.isAsExpression(init) || ts.isSatisfiesExpression(init))
        init = init.expression;
      if (!ts.isObjectLiteralExpression(init)) return;
      for (const p of init.properties) {
        if (!ts.isPropertyAssignment(p) || !ts.isNumericLiteral(p.initializer))
          continue;
        const exit = Number(p.initializer.text);
        const doc = jsDocOf(p).doc;
        out.push({
          exit,
          meaning:
            collapse(doc) ||
            (exit === 0 ? "The script returned a result." : ""),
          codes: Object.keys(codes).filter((c) => codes[c] === exit),
        });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

export function buildSurface(root: string, src: Sources): Surface {
  const { globals, meta } = readScriptApi(
    readFileSync(join(root, "spec", "script.d.ts"), "utf8"),
  );
  const version = (
    JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      version: string;
    }
  ).version;
  const schema = JSON.parse(
    readFileSync(join(root, "spec", "envelope.schema.json"), "utf8"),
  ) as Record<string, unknown>;
  const codes = Object.keys(src.CODES).map((code) => {
    const d = src.CODE_DOCS[code] ?? { meaning: "", owner: "nf", next: "" };
    return {
      code,
      exit: src.CODES[code]!,
      owner: d.owner,
      meaning: d.meaning,
      next: d.next,
      endsRun: Object.hasOwn(src.STOP_EXIT, code),
    };
  });
  const clamp = (s: string, n: number) =>
    s.length > n ? `${s.slice(0, n - 1)}…` : s;
  return {
    version,
    globals,
    meta,
    codes,
    exits: readExits(
      readFileSync(join(root, "src", "runtime", "errors.ts"), "utf8"),
      src.CODES,
    ),
    envelope: readEnvelope(schema),
    limits: src.BUDGET_KEYS.map((key) => ({
      key,
      default: src.DEFAULT_LIMITS[key] ?? null,
    })),
    globalsIndex: globals.map((g) =>
      clamp(`${g.signatures[0]}${g.summary ? ` — ${g.summary}` : ""}`, 200),
    ),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The reference's regions.

const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n+/g, " ");
const code = (s: string) => `\`${cell(s)}\``;
const table = (head: string[], rows: string[][]) =>
  [
    `| ${head.join(" | ")} |`,
    `|${head.map(() => "---").join("|")}|`,
    ...rows.map((r) => `| ${r.join(" | ")} |`),
  ].join("\n");

function regions(s: Surface, src: Sources): Record<string, string> {
  const all = new Set(
    src.COMMANDS.map((c) => c.name).filter(
      (n) => n !== "help" && n !== "--version",
    ),
  );
  const commandsOf = (o: OptionDoc) =>
    o.commands.length === all.size && o.commands.every((c) => all.has(c))
      ? "All"
      : o.commands.map(code).join(", ");
  const optionName = (o: OptionDoc) =>
    [
      ...(o.short ? [`-${o.short}`] : []),
      `--${o.name}${o.arg ? ` ${o.arg}` : ""}`,
    ]
      .map(code)
      .join(", ");
  const sig = (m: MemberDoc) => m.signatures.map(code).join("<br>");
  const globalRows: string[][] = [];
  for (const g of s.globals) {
    globalRows.push([
      code(g.name),
      sig(g),
      cell(g.doc ? firstSentence(g.doc) : ""),
    ]);
    for (const m of g.members)
      globalRows.push([
        code(m.name),
        sig(m),
        cell(m.doc ? firstSentence(m.doc) : ""),
      ]);
  }
  return {
    commands: table(
      ["Command", "What it does", "What it prints on stdout"],
      src.COMMANDS.map((c) => [
        c.usage.split("\n").map(code).join(", "),
        cell(c.summary),
        cell(c.prints),
      ]),
    ),
    options: table(
      ["Option", "Commands", "Default", "Meaning"],
      src.OPTIONS.map((o) => [
        optionName(o),
        commandsOf(o),
        cell(o.default ?? "None"),
        cell(o.meaning),
      ]),
    ),
    "script-meta": table(
      ["Field", "Required", "Type", "Meaning"],
      s.meta.map((m) => [
        code(m.name),
        m.required ? "Yes" : "No",
        code(m.type),
        cell(m.doc),
      ]),
    ),
    "script-globals": table(
      ["Global", "Signature", "What it does"],
      globalRows,
    ),
    "exit-codes": table(
      ["Code", "Meaning", "Error codes"],
      s.exits.map((e) => [
        String(e.exit),
        cell(e.meaning),
        e.codes.map((c) => `[${code(c)}](#${c.toLowerCase()})`).join(", "),
      ]),
    ),
    "error-codes": table(
      [
        "Code",
        "Exit",
        "Owner",
        "Ends the run inside `parallel`",
        "Meaning",
        "What to do next",
      ],
      s.codes.map((c) => [
        `<a id="${c.code.toLowerCase()}"></a>${code(c.code)}`,
        String(c.exit),
        c.owner,
        c.endsRun ? "Yes" : "No",
        cell(c.meaning),
        cell(c.next),
      ]),
    ),
    envelope: table(
      ["Field", "Required", "Contents"],
      s.envelope.map((e) => [
        code(e.field),
        e.required ? "Yes" : "No",
        cell(
          e.detail
            ? `${e.description.replace(/\.?$/, ".")} ${e.detail}`
            : e.description,
        ),
      ]),
    ),
  };
}

/** Replace each marked region of a document. A region the document lacks is an error, so none is lost silently. */
export function fillRegions(
  doc: string,
  filled: Record<string, string>,
  file: string,
): string {
  let out = doc;
  for (const [name, body] of Object.entries(filled)) {
    const re = new RegExp(
      `(<!-- nf:gen ${name} -->\\n)[\\s\\S]*?(<!-- /nf:gen -->)`,
    );
    if (!re.test(out))
      throw new Error(`${file} has no region <!-- nf:gen ${name} -->`);
    out = out.replace(
      re,
      (_m, open: string, close: string) => `${open}${body}\n${close}`,
    );
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// The troubleshooting page's region: one entry for each code that a person fixes or decides.

/** The words that open the `next` of every operator and approval code, which speak to the agent, not the person. */
const STOP_PREFIX = "Stop and tell the person what the message says: ";
/** The most words an entry may have, after its heading. */
const ENTRY_WORDS = 60;

/** Puts the names a reader types, such as nf.yaml, --auth and NF_AUTH_<SERVICE>, in code spans. */
const codeSpans = (s: string) =>
  s.replace(
    /nf adapter test|nf\.ya?ml|--[a-z][\w-]*|NF_[A-Z_]+(?:<[A-Z]+>)?|\b[a-z]+[A-Z]\w*\b|\b\w+\(\)|\bnf\b/g,
    (m) => `\`${m}\``,
  );

/**
 * The entries of docs/troubleshooting.md for the codes whose owner is operator or approval, from CODE_DOCS: what
 * the code means, the first sentence of its next step with the words addressed to the agent taken off, and where
 * the rest is. It throws when an entry passes ENTRY_WORDS or a next step lacks STOP_PREFIX, so the drift test fails.
 */
function troubleshootingRegions(s: Surface): Record<string, string> {
  const entries = s.codes
    .filter((c) => c.owner === "operator" || c.owner === "approval")
    .sort((a, b) => (a.owner === b.owner ? 0 : a.owner === "operator" ? -1 : 1))
    .map((c) => {
      if (!c.next.startsWith(STOP_PREFIX))
        throw new Error(
          `CODE_DOCS.${c.code}.next does not start with "${STOP_PREFIX.trim()}"`,
        );
      const rest = codeSpans(
        firstSentence(c.next.slice(STOP_PREFIX.length)).replace(
          /\bthe person\b/g,
          "a person",
        ),
      );
      const fix = rest[0]!.toUpperCase() + rest.slice(1);
      const body = `${codeSpans(c.meaning)} ${fix} \`nf guide ${c.code}\` and [the reference](reference.md#${c.code.toLowerCase()}) say more.`;
      const words = body.split(/\s+/).length;
      if (words > ENTRY_WORDS)
        throw new Error(
          `the troubleshooting entry for ${c.code} has ${words} words, more than ${ENTRY_WORDS}`,
        );
      return [
        `<a id="${c.code.toLowerCase()}"></a>`,
        "",
        `### \`${c.code}\` (exit ${c.exit})`,
        "",
        body,
      ].join("\n");
    });
  return { "troubleshooting-codes": entries.join("\n\n") };
}

// ---------------------------------------------------------------------------------------------------------------
// The skill's generated references.

/** The examples in examples/scripts, with the question and the features their first two lines name. */
export function readExamples(
  root: string,
): { name: string; file: string; question: string; uses: string }[] {
  const dir = join(root, "examples", "scripts");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".ts"))
    .sort()
    .map((f) => {
      const lines = readFileSync(join(dir, f), "utf8").split("\n");
      const field = (k: string) =>
        lines
          .slice(0, 2)
          .find((l) => l.startsWith(`// ${k}:`))
          ?.slice(k.length + 4)
          .trim() ?? "";
      return {
        name: f.replace(/\.ts$/, ""),
        file: `examples/scripts/${f}`,
        question: field("Question"),
        uses: field("Uses"),
      };
    });
}

/** The recovery pairs in examples/recover/<CODE>/<cause>/, with the cause sentence of each run.json. */
export function readRecoveries(
  root: string,
): { code: string; cause: string; dir: string; sentence: string }[] {
  const base = join(root, "examples", "recover");
  if (!existsSync(base)) return [];
  const out: { code: string; cause: string; dir: string; sentence: string }[] =
    [];
  for (const c of readdirSync(base).sort()) {
    if (!existsSync(join(base, c)) || c.startsWith(".")) continue;
    let causes: string[];
    try {
      causes = readdirSync(join(base, c)).sort();
    } catch {
      continue;
    }
    for (const cause of causes) {
      const runJson = join(base, c, cause, "run.json");
      if (!existsSync(runJson)) continue;
      const sentence = String(
        (JSON.parse(readFileSync(runJson, "utf8")) as { cause?: unknown })
          .cause ?? "",
      );
      out.push({
        code: c,
        cause,
        dir: `examples/recover/${c}/${cause}`,
        sentence,
      });
    }
  }
  return out;
}

function skillFiles(root: string, s: Surface): Record<string, string> {
  const dir = join(root, "skills", "normalform");
  if (!existsSync(dir)) return {};
  const refs = join(dir, "references");
  const link = (target: string) =>
    relative(refs, join(root, target)).split("\\").join("/");
  const header =
    "<!-- Generated by scripts/gen-surface.ts from CODE_DOCS and the examples. Run npm run gen after a change. -->";
  const pairs = readRecoveries(root);
  const recovery = [
    header,
    "",
    "# Recovering from an error",
    "",
    "Each code below says who fixes it and what to do next. `nf guide <CODE>` prints the same, with the tested recovery pairs.",
    "",
    ...s.codes.flatMap((c) => {
      const mine = pairs.filter((p) => p.code === c.code);
      return [
        `## ${c.code}`,
        "",
        `Owner: ${c.owner}. Exit ${c.exit}. ${c.meaning}`,
        "",
        `Next: ${c.next}`,
        ...(mine.length
          ? [
              "",
              ...mine.map(
                (p) => `- [${p.cause}](${link(p.dir)}): ${p.sentence}`,
              ),
            ]
          : []),
        "",
      ];
    }),
  ].join("\n");
  const examples = [
    header,
    "",
    "# Worked examples",
    "",
    "Each example is a tested script on the seeded shop. `nf guide example <name>` prints one.",
    "",
    table(
      ["Example", "Question", "Uses"],
      readExamples(root).map((e) => [
        `[${e.name}](${link(e.file)})`,
        cell(e.question),
        cell(e.uses),
      ]),
    ),
    "",
  ].join("\n");
  return {
    [join(refs, "recovery.md")]: recovery,
    [join(refs, "examples.md")]: examples,
  };
}

/** Every file the generator writes, with its content. */
export function generate(root: string, src: Sources): Map<string, string> {
  const surface = buildSurface(root, src);
  const files = new Map<string, string>();
  files.set(
    join(root, "src", "generated", "surface.json"),
    `${JSON.stringify(surface, null, 2)}\n`,
  );
  const ref = join(root, "docs", "reference.md");
  files.set(
    ref,
    fillRegions(
      readFileSync(ref, "utf8"),
      regions(surface, src),
      "docs/reference.md",
    ),
  );
  const trouble = join(root, "docs", "troubleshooting.md");
  if (existsSync(trouble))
    files.set(
      trouble,
      fillRegions(
        readFileSync(trouble, "utf8"),
        troubleshootingRegions(surface),
        "docs/troubleshooting.md",
      ),
    );
  for (const [f, text] of Object.entries(skillFiles(root, surface)))
    files.set(f, text);
  return files;
}

/** The files that differ from what the generator writes, each with a line diff. */
export function differences(
  files: Map<string, string>,
  root: string,
): string[] {
  const out: string[] = [];
  for (const [file, want] of files) {
    const have = existsSync(file) ? readFileSync(file, "utf8") : null;
    if (have === want) continue;
    const a = (have ?? "").split("\n");
    const b = want.split("\n");
    const lines = [
      `--- ${relative(root, file)}${have === null ? " (missing)" : ""}`,
    ];
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      if (a[i] === b[i]) continue;
      if (a[i] !== undefined) lines.push(`-${i + 1}: ${a[i]}`);
      if (b[i] !== undefined) lines.push(`+${i + 1}: ${b[i]}`);
      if (lines.length > 40) break;
    }
    out.push(lines.join("\n"));
  }
  return out;
}

async function cli(): Promise<number> {
  const root = fileURLToPath(new URL("..", import.meta.url));
  // The sources import each other as ./x.js, as tsc requires; under type stripping only the .ts file exists.
  const { registerHooks } = await import("node:module");
  registerHooks({
    resolve(spec, ctx, next) {
      if (
        spec.startsWith(".") &&
        spec.endsWith(".js") &&
        ctx.parentURL?.endsWith(".ts")
      ) {
        const asTs = new URL(spec.replace(/\.js$/, ".ts"), ctx.parentURL);
        if (existsSync(fileURLToPath(asTs))) return next(asTs.href, ctx);
      }
      return next(spec, ctx);
    },
  });
  const load = (p: string) => import(pathToFileURL(join(root, p)).href);
  const [errors, hints, meta, options] = await Promise.all([
    load("src/runtime/errors.ts"),
    load("src/runtime/hints.ts"),
    load("src/runtime/meta.ts"),
    load("src/cli/options.ts"),
  ]);
  const files = generate(root, {
    CODES: errors.CODES,
    STOP_EXIT: errors.STOP_EXIT,
    CODE_DOCS: hints.CODE_DOCS,
    DEFAULT_LIMITS: meta.DEFAULT_LIMITS,
    COMMANDS: options.COMMANDS,
    OPTIONS: options.OPTIONS,
    BUDGET_KEYS: options.BUDGET_KEYS,
  });
  if (process.argv.includes("--check")) {
    const diffs = differences(files, root);
    if (!diffs.length) return 0;
    process.stderr.write(
      `${diffs.join("\n\n")}\n\nThese files differ from their sources. Run npm run gen.\n`,
    );
    return 1;
  }
  for (const [file, text] of files) {
    mkdirSync(dirname(file), { recursive: true });
    if (!existsSync(file) || readFileSync(file, "utf8") !== text)
      writeFileSync(file, text);
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = await cli();
