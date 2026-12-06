// nf guide: everything an agent needs to write a script, as Markdown. The default is small: how to run a script,
// each source with the SQL its fragments become there, what the configuration allows, the named tools and saved
// scripts, a one-line index of every global, the error index and the topics. A topic prints one part in full. The
// MCP server's guide tool returns the same text. Static parts come from src/generated/surface.json, which
// scripts/gen-surface.ts writes from the contracts.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Adapter } from "../../spec/adapter.js";
import { attachedTools } from "../adapters/toolbox/index.js";
import { UsageError } from "../runtime/errors.js";
import { hintOf } from "../runtime/hints.js";
import { type Limits, resolveLimits } from "../runtime/meta.js";
import { render } from "../runtime/render.js";
import { listSavedScripts } from "../scripts/index.js";
import { listTools, type Toolbox } from "../toolbox/index.js";
import { type Config, loadConfig, resolveSource } from "./config.js";
import {
  folderWarnings,
  notesFolderOf,
  projectFolder,
  runsFolder,
} from "./folders.js";
import {
  commandHelp,
  firstSentence,
  TOP_COMMANDS,
  topHelp,
} from "./options.js";
import {
  configSources,
  type ListedSource,
  listSources,
  type SourceEntry,
  toolboxSources,
} from "./sources.js";
import { type MemberDoc, type Surface, surface } from "./surface.js";

/** The default guide's cap, and --all's, on examples/nf.yaml. */
export const GUIDE_BYTES = 12_000;
export const GUIDE_ALL_BYTES = 40_000;

/**
 * The command that runs a script from the shell, and the script it reads from stdin. It queries the example shop,
 * and test/pg/guide.test.ts runs it there, so the first example an agent copies works.
 */
export const SKELETON = `nf run - --args '{"year": 2025}' <<'EOF'
export const meta = {
  name: "revenue-by-month",
  description: "Revenue by month for one year",
  args: { type: "object", required: ["year"], properties: { year: { type: "integer" } } },
};
export default async function (args) {
  // A value in \${...} is a bound parameter; sql.id, sql.bucket and sql.decimal are portable fragments.
  const month = sql.bucket("month", sql.id("o", "order_date"));
  return await sql\`SELECT \${month} AS month, \${sql.decimal(sql\`SUM(l.amount)\`, 2)} AS revenue
    FROM order_lines l JOIN orders o ON o.id = l.order_id
    WHERE EXTRACT(YEAR FROM o.order_date) = \${args.year} GROUP BY \${month} ORDER BY 1\`;
}
EOF`;

/** One source the guide describes. */
export interface GuideSource {
  entry: SourceEntry;
  restricted?: string[];
  /** The writer's user from the configuration, when the configuration names one. */
  writer?: string;
}

/** What the guide describes: the sources and what a run with this configuration allows. */
export interface GuideInput {
  /** nf.yaml, or null when none was found. */
  configPath: string | null;
  sources: GuideSource[];
  /** The modes a run allows: all three on the CLI, observe and perhaps propose through MCP. */
  modes: ("observe" | "propose" | "apply")[];
  limits: Limits;
  notesDir: string | null;
  /** Where run folders are kept, or null when runs keep none. */
  runsDir: string | null;
  /** The saved scripts folder, printed when given. */
  scriptsDir?: string | null;
  tools: {
    name: string;
    description: string;
    source: string;
    parameters: {
      properties: Record<string, Record<string, unknown>>;
      required: string[];
    };
  }[];
  scripts: {
    name: string;
    description: string;
    params: { name: string; type: string; required: boolean }[];
  }[];
  /** Sign on to nothing: take levels from the conformance reports. */
  offline?: boolean;
  /** The text is for the MCP guide tool, so topics are named as its argument. */
  mcp?: boolean;
}

const LEVELS: Record<number, string> = {
  1: "reads",
  2: "reads, describe and explain",
  3: "reads, describe and explain, propose",
};
const FOLDS: Record<string, string> = {
  lower: "an unquoted name folds to lower case",
  upper: "an unquoted name folds to upper case",
  none: "an unquoted name keeps its case",
};
const OWNERS: Record<string, string> = {
  script: "Fixed by changing the script or its arguments",
  operator:
    "Fixed by a person who changes nf.yaml, roles or the network, so stop and tell them what the message says",
  approval: "Decided by a person, so stop and tell them what the message says",
  nf: "A fault in nf, so tell the person and give them the run id",
};

/** The package's root folder, which holds examples/ and skills/: the first folder above this file with nf's package.json. */
function packageRoot(): string | null {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const pkg = join(dir, "package.json");
    if (existsSync(pkg)) {
      try {
        if (
          (JSON.parse(readFileSync(pkg, "utf8")) as { name?: string }).name ===
          "normalform"
        )
          return dir;
      } catch {}
    }
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

const clampLine = (s: string, n: number) =>
  s.length > n ? `${s.slice(0, n - 1)}…` : s;
const topicRef = (mcp: boolean | undefined, t: string) =>
  mcp ? `guide with topic "${t}"` : `nf guide ${t}`;

// ---------------------------------------------------------------------------------------------------------------
// The default's sections.

function runSection(mcp: boolean | undefined): string {
  const s = surface();
  return [
    "## How to run a script",
    "",
    "Write one script per question. A script is TypeScript with no imports: `meta`, then a default function that receives the args and returns the answer: only the columns and rows the question asks for, with no helper or diagnostic columns. From a shell, pipe it to `nf run`:",
    "",
    "```bash",
    SKELETON,
    "```",
    "",
    mcp
      ? "Through MCP, pass the same script's text and args to the run tool."
      : "Through MCP, the run tool takes the same script's text and args.",
    "",
    "stdout is one JSON envelope. Read `ok` first, then `result`. When `ok` is false, `error.next` says what to do. Always read `warnings`, which names a result cut at its row limit, and `evidence`, every statement the script sent.",
    "",
    "Exit codes: " +
      s.exits
        .map(
          (e) =>
            `${e.exit} ${firstSentence(e.meaning)
              .replace(/[:,].*$/, "")
              .toLowerCase()}`,
        )
        .join("; ") +
      ".",
  ].join("\n");
}

/** The SQL each portable fragment becomes on one source, rendered by the bridge's own render(). */
function fragmentLines(adapter: Adapter): string[] {
  const shown: [string, unknown[]][] = [
    ['sql.id("order_date")', [{ f: "id", args: ["order_date"] }]],
    ["sql.limit(10)", [{ f: "limit", args: [10] }]],
    [
      'sql.bucket("month", sql.id("order_date"))',
      [{ f: "bucket", args: ["month", [{ f: "id", args: ["order_date"] }]] }],
    ],
    [
      "sql.decimal(sql`SUM(amount)`, 2)",
      [{ f: "decimal", args: [["SUM(amount)"], 2] }],
    ],
  ];
  return shown.map(([js, parts]) => {
    try {
      return `  - \`\` ${js} \`\` → \`${render(adapter, parts).text}\``;
    } catch (e) {
      return `  - \`${js}\`: ${(e as Error).message}`;
    }
  });
}

interface Described {
  listed: ListedSource;
  lines: string[];
  /** Whether the adapter that signed on has a write path; unknown offline. */
  writes?: boolean;
}

async function sourcesSection(input: GuideInput): Promise<string> {
  if (!input.sources.length) return "";
  const lines = new Map<string, string[]>();
  const writes = new Map<string, boolean>();
  const versions = new Map<string, string>();
  const listed = await listSources(
    { path: input.configPath ?? "nf.yaml" },
    {
      check: !input.offline,
      entries: input.sources.map((s) => s.entry),
      inspect: (name, adapter) => {
        const card = adapter.card;
        writes.set(name, Boolean(adapter.transaction));
        if (card.version) versions.set(name, card.version);
        lines.set(name, [
          ...(card.notes?.length
            ? [`- Notes from the dialect card: ${card.notes.join(" ")}`]
            : []),
          `- Names: ${FOLDS[card.identifiers.unquotedFold] ?? "an unquoted name keeps its case"}, and \`sql.id\` quotes every name with \`${card.identifiers.quote}\`. The portable fragments become:`,
          ...fragmentLines(adapter),
        ]);
      },
    },
  );
  const out = ["## Sources", ""];
  listed.forEach((l, i) => {
    const src = input.sources[i]!;
    const described: Described = {
      listed: l,
      lines: lines.get(l.name) ?? [],
      writes: writes.get(l.name),
    };
    out.push(`### ${l.name}${i === 0 ? " (the default source)" : ""}`, "");
    if (l.check && !l.check.ok) {
      const code = l.check.error?.code ?? "INTERNAL";
      out.push(
        `- It failed to sign on with \`${code}\`: ${l.check.error?.message ?? ""}`,
        `- Next: ${hintOf(code).next}`,
        "",
      );
      return;
    }
    const level = l.level
      ? `level ${l.level}: ${LEVELS[l.level]}`
      : "level unknown, because it has no conformance report";
    // The engine's version is known only from an adapter that signed on.
    const version = versions.get(l.name);
    out.push(
      `- Engine: ${l.engine ?? "unknown"}${version ? ` ${version}` : ""}${l.check ? "" : ` (signed on to nothing, so the level comes from the conformance report)`}, ${level}`,
    );
    // Signed on, the adapter says whether it has a write path; offline, the configuration does. A writer is of use
    // only where the run allows propose, which an observe-only MCP server does not.
    const writer = described.writes ?? src.writer !== undefined;
    out.push(
      !writer
        ? "- Writer: none, so the source only reads and `propose` is refused"
        : input.modes.includes("propose")
          ? `- Writer: ${src.writer ?? "configured"}, so \`propose\` runs a change in a transaction that is rolled back`
          : `- Writer: ${src.writer ?? "configured"}, but this server allows observe only, so \`propose\` is refused`,
    );
    if (src.restricted?.length)
      out.push(
        `- Restricted columns, whose values arrive only as keyed tokens: ${src.restricted.join(", ")}. Return the tokens, or count and join on them; never filter on the column to learn its values`,
      );
    out.push(...described.lines, "");
  });
  if (listed.length > 1)
    out.push(
      severalSources(
        input.mcp,
        listed.map((l) => l.name),
      ),
    );
  return out.join("\n").trimEnd();
}

/**
 * How a script reads several sources: the run must have them, which nf run's --source decides and nf mcp's
 * meta.sources alone does; local.table and local.sql join them; and a source is queried through its sql tag.
 */
function severalSources(mcp: boolean | undefined, names: string[]): string {
  const run = mcp
    ? 'sets `meta.sources` to `"many"`, and the run tool then gives it every source'
    : `sets \`meta.sources\` to \`"many"\` and runs with every source it uses, as in \`--source ${names.join(",")}\``;
  return `A script that reads several sources ${run}. Join their rows by loading each with \`local.table\` and joining them with \`local.sql\`. Query a source with \`source(name).sql\`, not \`source(name)\` itself.`;
}

function allowsSection(input: GuideInput): string {
  const modes: Record<string, string> = {
    observe: "`observe` (the default) reads only",
    propose:
      "`propose` runs a write in a transaction that is rolled back and returns its change token",
    apply:
      "`apply` commits a proposed change, and only with `--approve <token>` from a person",
  };
  const limits = Object.entries(input.limits)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k} ${v}`)
    .join(", ");
  const out = [
    "## What this run allows",
    "",
    `- Modes: ${input.modes.map((m) => modes[m]).join("; ")}.${input.mcp ? " This server never applies a change; a person applies it with `nf run --mode apply --approve <token>`." : ""}`,
    `- Limits: ${limits}${input.limits.estimatedRows === undefined ? "; estimatedRows is off" : ""}. \`meta.budget\` can only lower them. Never pass a larger \`--budget\` to get past a limit: restructure the script, or tell the person how much the question needs. Each \`sql\` call returns at most 1000 rows unless \`.opts({ limit })\` says otherwise, and a cut result is named in \`warnings\`.`,
  ];
  if (input.notesDir)
    out.push(
      `- Field notes: ${input.notesDir} ${existsSync(input.notesDir) ? "exists" : "does not exist yet"}; see \`nf guide notes\`.`,
    );
  else out.push("- Field notes: none, so the `notes` calls are refused.");
  if (input.runsDir)
    out.push(
      `- Runs folder: ${input.runsDir}${existsSync(input.runsDir) ? "" : " (created by the first run)"}. Each run keeps its journal there, so \`--resume <run id>\`, \`--replay <run id>\` and \`save()\` work.`,
    );
  else
    out.push(
      "- Runs folder: none, so runs keep no journal, `--resume` and `--replay` have nothing to read, and `save()` is refused.",
    );
  // With saved scripts, their own section names the folder, except in the brief form that must fit the default.
  if (input.scriptsDir && !input.scripts.length)
    out.push(
      `- Saved scripts: none yet. \`nf scripts save <name> --from-run <run id>\` saves a run's script in ${input.scriptsDir}.`,
    );
  return out.join("\n");
}

/** The named tools and saved scripts. Brief lists the saved scripts by name only, for a default that would not fit. */
function toolsSection(input: GuideInput, brief = false): string {
  const out: string[] = [];
  if (input.tools.length) {
    out.push(
      "## Named tools",
      "",
      'A script calls each as `tools.<name>({ ... })`, or as `tools["<name>"]({ ... })` when the name is not a JavaScript identifier, such as a name with a hyphen, and gets rows as from a `sql` call.',
      `A run has a tool only when it has the tool's source: ${input.mcp ? "pass that source as the call's `source`" : "pass it with `--source`"}, or add it to the run's sources and set \`meta.sources\` to \`"many"\`.`,
      "",
    );
    for (const t of input.tools) {
      const params = Object.entries(t.parameters.properties)
        .map(
          ([k, v]) =>
            `${k}${t.parameters.required.includes(k) ? "" : "?"}: ${String(v.type ?? "unknown")}`,
        )
        .join(", ");
      // tools.revenue-by-region would read as a subtraction, so such a name takes the bracket form.
      const call = /^[A-Za-z_$][\w$]*$/.test(t.name)
        ? `tools.${t.name}`
        : `tools[${JSON.stringify(t.name)}]`;
      out.push(
        clampLine(
          `- \`${call}({ ${params} })\` on ${t.source}: ${firstSentence(t.description)}`,
          240,
        ),
      );
    }
    out.push("");
  }
  if (input.scripts.length && brief) {
    const where = input.mcp
      ? "Each is also a tool of this server, whose description gives its purpose and parameters."
      : "Run one with `nf run --script <name> --args '{...}'`; `nf scripts` lists each with its description and parameters.";
    out.push(
      "## Saved scripts",
      "",
      where,
      "",
      input.scripts.map((s) => `\`${s.name}\``).join(", "),
    );
  } else if (input.scripts.length) {
    out.push(
      "## Saved scripts",
      "",
      `${input.scriptsDir ? `They are in ${input.scriptsDir}. ` : ""}${
        input.mcp
          ? "Each is also a tool of this server."
          : "Run one with `nf run --script <name> --args '{...}'`."
      }`,
      "",
    );
    for (const s of input.scripts) {
      const params = s.params
        .map((p) => `${p.name}${p.required ? "" : "?"}: ${p.type}`)
        .join(", ");
      out.push(
        clampLine(
          `- \`${s.name}\`(${params}): ${firstSentence(s.description)}`,
          240,
        ),
      );
    }
  }
  return out.join("\n").trimEnd();
}

function globalsSection(mcp: boolean | undefined, width: number): string {
  // A line is the signature, cut inside its code span when it is long, and as much of the summary as fits in width
  // characters. A width of 0 leaves the summaries out.
  const line = (m: MemberDoc, indent: string) => {
    const head = `${indent}- \`${clampLine(m.signatures[0]!, 110)}\`${m.signatures.length > 1 ? ` (+${m.signatures.length - 1} overloads)` : ""}`;
    const room = width - head.length - 2;
    return m.summary && room > 30
      ? `${head}: ${clampLine(m.summary, room)}`
      : head;
  };
  const out = [
    "## Script globals",
    "",
    `Every global a script sees, and the members of each. ${topicRef(mcp, "<name>")} prints one in full, such as ${topicRef(mcp, "catalog.profile")}, and ${topicRef(mcp, "script")} prints all of script.d.ts.`,
    "",
  ];
  for (const g of surface().globals) {
    out.push(line(g, ""));
    for (const m of g.members) out.push(line(m, "  "));
  }
  return out.join("\n");
}

function errorsSection(mcp: boolean | undefined): string {
  const out = [
    "## Errors",
    "",
    `When a run fails, \`error.next\` says what to do. ${topicRef(mcp, "<CODE>")} explains a code, with the tested recovery for it.`,
  ];
  for (const owner of Object.keys(OWNERS)) {
    const codes = surface().codes.filter((c) => c.owner === owner);
    if (!codes.length) continue;
    // A script can fix its own codes, so each gets its next step. For the others the agent's whole next step is to
    // stop and tell the person what the message says, so the group's heading carries it and the codes share one
    // line; the rest of each next is for the person, and the failure's error.next and the code's topic carry it.
    if (owner === "script") {
      out.push("", `${OWNERS[owner]}:`, "");
      for (const c of codes)
        out.push(clampLine(`- \`${c.code}\`: ${firstSentence(c.next)}`, 112));
    } else
      out.push(
        "",
        `${OWNERS[owner]}: ${codes.map((c) => `\`${c.code}\``).join(", ")}.`,
      );
  }
  return out.join("\n");
}

function topicsSection(mcp: boolean | undefined): string {
  return [
    "## Topics",
    "",
    `${mcp ? 'Call guide with a topic, such as { "topic": "local" },' : "Run nf guide <topic>"} for one part in full: \`script\` (the whole script.d.ts), any global or member (\`local\`, \`catalog.profile\`, \`budget\`), \`meta\`, \`envelope\`, \`errors\`, any error code (\`BUDGET_EXCEEDED\`), \`examples\`, \`example <name>\`, \`commands\`, or any command (\`run\`).${mcp ? "" : " `nf guide --all` prints every part at once."}`,
  ].join("\n");
}

function skillSection(): string {
  const root = packageRoot();
  const skill = root ? join(root, "skills", "normalform") : null;
  if (!skill || !existsSync(skill)) return "";
  return [
    "## The skill",
    "",
    `A coding agent's skill for NormalForm is at ${skill}. Link or copy it to ~/.claude/skills/normalform, or to .claude/skills/normalform in a project.`,
  ].join("\n");
}

const MINIMAL_CONFIG = `sources:
  shop:
    type: postgres
    host: 127.0.0.1
    port: 5432
    database: shop
    user: nf_reader
    password: \${NF_READER_PASSWORD}`;

function noConfigSection(): string {
  return [
    "## No nf.yaml",
    "",
    "nf found no nf.yaml or nf.yml in this folder or a parent folder up to the repository root, so this guide lists no sources. Outside a repository, and under the home folder outside a repository of its own, nf reads only this folder. Put an nf.yaml like this at the top of the project, or name a file with `--config <file>` or `NF_CONFIG`, then run `nf guide` again:",
    "",
    "```yaml",
    MINIMAL_CONFIG,
    "```",
  ].join("\n");
}

/**
 * The default guide's sections, in order, with the globals' lines cut to width, or without either index. Brief
 * lists the saved scripts by name only, and skill false leaves out the skill's path.
 */
type Compose = (o: {
  width: number;
  globals: boolean;
  errors: boolean;
  brief?: boolean;
  skill?: boolean;
}) => string;

/** Sign on to the sources once, and return a function that composes the default guide from its sections. */
async function composer(input: GuideInput): Promise<Compose> {
  const sourceText = input.configPath
    ? await sourcesSection(input)
    : noConfigSection();
  return (o) => {
    const sections = [
      `# NormalForm guide (nf ${surface().version})`,
      runSection(input.mcp),
      sourceText,
      input.configPath ? allowsSection(input) : "",
      toolsSection(input, o.brief),
      o.globals ? globalsSection(input.mcp, o.width) : "",
      o.errors ? errorsSection(input.mcp) : "",
      topicsSection(input.mcp),
      o.skill === false ? "" : skillSection(),
    ];
    return `${sections.filter(Boolean).join("\n\n")}\n`;
  };
}

/** The widths the globals' lines are cut to, widest first, until the guide fits; 0 leaves the summaries out. */
const WIDTHS = [160, 140, 120, 100, 0];

/**
 * The default guide: every section, in order. When it would pass GUIDE_BYTES, the globals' lines are cut shorter.
 * When the shortest summaries do not fit, the saved scripts are listed by name only, because nf scripts and the MCP
 * tools list describe each, and the widths are tried again. Only then do the globals' lines keep just their
 * signatures, because each global's topic prints its summary in full.
 */
function fitDefault(compose: Compose): string {
  const summaries = WIDTHS.filter((w) => w > 0);
  const tries = [
    ...summaries.map((width) => ({ width, brief: false })),
    ...summaries.map((width) => ({ width, brief: true })),
    { width: 0, brief: false },
    { width: 0, brief: true },
  ];
  let text = "";
  for (const t of tries) {
    text = compose({ ...t, globals: true, errors: true });
    if (Buffer.byteLength(text) <= GUIDE_BYTES) return text;
  }
  return text;
}

/**
 * --all: the default followed by every topic, in at most GUIDE_ALL_BYTES. The full script.d.ts and errors topics
 * replace the default's indexes of globals and errors. When the topics do not all fit, they are taken in the order
 * of what a script needs most, a topic that does not fit is named at the end instead, and the index it would have
 * replaced stays in the default. A topic that fits only when the saved scripts are listed by name gets them listed so,
 * and the envelope topic that does not fit in full is taken without its fields' detail. The default's skill section is
 * left out, because its length depends on where nf is installed and would decide which topics fit.
 */
function allText(compose: Compose, mcp: boolean | undefined): string {
  // A third text is a shorter form of the topic, taken when the full one does not fit.
  const topics: [string, string, string?][] = [
    ["script", scriptTopic()],
    ["errors", errorsTopic()],
    ["envelope", envelopeTopic(false, mcp), envelopeTopic(true, mcp)],
    ["meta", metaTopic()],
    ["examples", examplesTopic(mcp)],
    ["commands", `## Commands\n\n${topHelp()}`],
  ];
  const textOf = (taken: Set<string>, brief: boolean) => {
    const left = topics
      .filter(([t]) => !taken.has(t))
      .map(([t]) => topicRef(mcp, t));
    return (
      compose({
        width: 160,
        globals: !taken.has("script"),
        errors: !taken.has("errors"),
        brief,
        skill: false,
      }) +
      topics
        .filter(([t]) => taken.has(t))
        .map(([, part]) => `\n${part}\n`)
        .join("") +
      (left.length
        ? `\nLeft out to stay under ${GUIDE_ALL_BYTES} bytes: ${left.join(", ")}.\n`
        : "")
    );
  };
  const taken = new Set<string>();
  let brief = false;
  const fits = (b: boolean) =>
    Buffer.byteLength(textOf(taken, b)) <= GUIDE_ALL_BYTES;
  // Whether the text fits as it is, or once the saved scripts are listed by name, which then stays so.
  const take = () => {
    if (fits(brief)) return true;
    if (brief || !fits(true)) return false;
    brief = true;
    return true;
  };
  for (const topic of topics) {
    const [t, , shorter] = topic;
    taken.add(t);
    if (take()) continue;
    if (shorter !== undefined) {
      topic[1] = shorter;
      if (take()) continue;
    }
    taken.delete(t);
  }
  return textOf(taken, brief);
}

// ---------------------------------------------------------------------------------------------------------------
// Topics.

function scriptTopic(): string {
  const text = readFileSync(
    new URL("../../spec/script.d.ts", import.meta.url),
    "utf8",
  );
  return ["## script.d.ts", "", "```ts", text.trimEnd(), "```"].join("\n");
}

/** A global or member in full: its signatures, its doc comment, its examples, and for a global, its members. */
function memberTopic(m: MemberDoc & { members?: MemberDoc[] }): string {
  return [
    `## ${m.name}`,
    "",
    "```ts",
    ...m.signatures,
    "```",
    ...(m.doc ? ["", m.doc] : []),
    ...m.examples.flatMap((e) => ["", "Example:", "", "```ts", e, "```"]),
    ...(m.members?.length
      ? [
          "",
          "Members:",
          "",
          ...m.members.map(
            (x) =>
              `- \`${x.signatures[0]}\`${x.summary ? `: ${x.summary}` : ""}`,
          ),
        ]
      : []),
  ].join("\n");
}

function metaTopic(): string {
  return [
    "## Script meta",
    "",
    "`export const meta = { ... } satisfies ScriptMeta`. nf reads it as JSON before the script starts.",
    "",
    ...surface().meta.map(
      (m) =>
        `- \`${m.name}${m.required ? "" : "?"}: ${m.type}\`${m.doc ? `: ${m.doc.replace(/\s+/g, " ")}` : ""}`,
    ),
  ].join("\n");
}

/** The envelope's fields. brief leaves out each field's detail, for --all when the full topic does not fit. */
function envelopeTopic(brief = false, mcp?: boolean): string {
  // The descriptions are the reference's rows, whose links point into the reference, so a link keeps only its text.
  const unlink = (s: string) => s.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  const line = (e: Surface["envelope"][number]) =>
    unlink(
      e.detail && !brief
        ? `${e.description.replace(/\.?$/, ".")} ${e.detail}`
        : e.description,
    );
  return [
    "## The envelope",
    "",
    "Every run prints one, on every database. Read `ok`, then `result` or `error.next`, then `warnings` and `evidence`.",
    "",
    ...surface().envelope.map(
      (e) => `- \`${e.field}\`${e.required ? "" : " (optional)"}: ${line(e)}`,
    ),
    ...(brief
      ? ["", `${topicRef(mcp, "envelope")} gives each field in full.`]
      : []),
  ].join("\n");
}

/** Every code, grouped by who fixes it. A code marked "ends the run" ends it even inside parallel and pipeline. */
function errorsTopic(): string {
  const out = [
    "## Error codes",
    "",
    'Inside `parallel` and `pipeline`, a call that fails with a code marked "null in parallel" returns null; any other code raised while the script runs ends the run.',
  ];
  for (const owner of Object.keys(OWNERS)) {
    const codes = surface().codes.filter((c) => c.owner === owner);
    if (!codes.length) continue;
    out.push("", `### ${OWNERS[owner]!.replace(/,.*$/, "")}`, "");
    for (const c of codes)
      out.push(
        `- \`${c.code}\` (exit ${c.exit}${c.endsRun === false ? ", null in parallel" : ""}): ${c.meaning} Next: ${c.next}`,
      );
  }
  return out.join("\n");
}

function recoveriesOf(code: string): string[] {
  const root = packageRoot();
  const dir = root ? join(root, "examples", "recover", code) : null;
  if (!dir || !existsSync(dir)) return [];
  const out: string[] = [];
  for (const cause of readdirSync(dir).sort()) {
    const at = join(dir, cause);
    if (!existsSync(join(at, "run.json"))) continue;
    let sentence = "";
    try {
      sentence = String(
        (
          JSON.parse(readFileSync(join(at, "run.json"), "utf8")) as {
            cause?: unknown;
          }
        ).cause ?? "",
      );
    } catch {}
    const file = (f: string) =>
      existsSync(join(at, f))
        ? readFileSync(join(at, f), "utf8").trimEnd()
        : "";
    out.push(
      "",
      `### ${cause}`,
      "",
      sentence,
      "",
      "This fails:",
      "",
      "```ts",
      file("fails.ts"),
      "```",
      "",
      "This works:",
      "",
      "```ts",
      file("fixed.ts"),
      "```",
    );
  }
  return out;
}

function codeTopic(code: string): string {
  const c = surface().codes.find((x) => x.code === code)!;
  return [
    `## ${c.code}`,
    "",
    `Exit ${c.exit}. Owner: ${c.owner}. ${c.endsRun === null ? "It is raised before the script starts." : c.endsRun ? "It ends the run even inside `parallel` and `pipeline`." : "Inside `parallel` and `pipeline`, the call returns null instead of ending the run."}`,
    "",
    c.meaning,
    "",
    `Next: ${c.next}`,
    ...recoveriesOf(c.code),
  ].join("\n");
}

function examplesList(): {
  name: string;
  question: string;
  uses: string;
  path: string;
}[] {
  const root = packageRoot();
  const dir = root ? join(root, "examples", "scripts") : null;
  if (!dir || !existsSync(dir)) return [];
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
        question: field("Question"),
        uses: field("Uses"),
        path: join(dir, f),
      };
    });
}

function examplesTopic(mcp: boolean | undefined): string {
  const list = examplesList();
  return [
    "## Examples",
    "",
    `Each is a tested script on the seeded shop. ${topicRef(mcp, "example <name>")} prints one.`,
    "",
    ...list.map((e) =>
      `- \`${e.name}\`${e.question ? `: ${e.question}` : ""}${e.uses ? ` Uses ${e.uses}.` : ""}`
        .replace(/\.\s*Uses/, ". Uses")
        .replace(/\.\./g, "."),
    ),
  ].join("\n");
}

function exampleTopic(name: string, mcp: boolean | undefined): string {
  const e = examplesList().find((x) => x.name === name);
  if (!e)
    throw new UsageError(
      `there is no example ${name}. Examples: ${examplesList()
        .map((x) => x.name)
        .join(", ")}`,
    );
  return [
    `## Example ${e.name}`,
    "",
    ...(e.question ? [e.question, ""] : []),
    "```ts",
    readFileSync(e.path, "utf8").trimEnd(),
    "```",
    "",
    mcp ? "" : `Run it with nf run ${e.path} --args '{...}'.`,
  ]
    .join("\n")
    .trimEnd();
}

/** The topics, for the USAGE message of an unknown one. */
export function topicNames(): string[] {
  const s = surface();
  return [
    "script",
    "meta",
    "envelope",
    "errors",
    "examples",
    "example <name>",
    "commands",
    ...s.globals.flatMap((g) => [g.name, ...g.members.map((m) => m.name)]),
    ...s.codes.map((c) => c.code),
    ...TOP_COMMANDS,
    "help",
  ];
}

/** One topic's text. A name that is both a global and a command, such as catalog, prints both, the global first. */
export function topicText(words: string[], mcp?: boolean): string {
  const [first, ...rest] = words;
  const s = surface();
  if (first === "example") {
    if (rest.length !== 1)
      throw new UsageError(
        "give one example's name: nf guide example <name>. nf guide examples lists them",
      );
    return `${exampleTopic(rest[0]!, mcp)}\n`;
  }
  if (rest.length || !first)
    throw new UsageError(`give one topic. Topics: ${topicNames().join(", ")}`);
  const parts: string[] = [];
  if (first === "script") parts.push(scriptTopic());
  else if (first === "meta") parts.push(metaTopic());
  else if (first === "envelope") parts.push(envelopeTopic());
  else if (first === "errors") parts.push(errorsTopic());
  else if (first === "examples") parts.push(examplesTopic(mcp));
  else if (first === "commands") parts.push(topHelp());
  else {
    const code = s.codes.find(
      (c) =>
        c.code === first.toUpperCase() &&
        /^[A-Z_]+$/i.test(first) &&
        !s.globals.some((g) => g.name === first),
    );
    const member = s.globals
      .flatMap((g) => [g, ...g.members])
      .find((m) => m.name === first);
    if (member)
      parts.push(
        member.name === "source"
          ? `${memberTopic(member)}\n\n${severalSources(mcp, ["shop", "archive"])}`
          : memberTopic(member),
      );
    if (code) parts.push(codeTopic(code.code));
    if (TOP_COMMANDS.includes(first) || first === "help")
      parts.push(`## The command nf ${first}\n\n${commandHelp(first)}`);
  }
  if (!parts.length)
    throw new UsageError(
      `there is no topic ${first}. Topics: ${topicNames().join(", ")}`,
    );
  return `${parts.join("\n\n")}\n`;
}

/** The guide: the default, one topic, or with all, the default followed by every topic that is not part of another. */
export async function guideText(
  input: GuideInput,
  topic: string[] = [],
  all = false,
): Promise<string> {
  if (topic.length) {
    if (all) throw new UsageError("give a topic or --all, not both");
    return topicText(topic, input.mcp);
  }
  const compose = await composer(input);
  return all ? allText(compose, input.mcp) : fitDefault(compose);
}

// ---------------------------------------------------------------------------------------------------------------
// The command.

/** What nf guide reads from a configuration: its sources, limits, folders, named tools and saved scripts. */
export async function inputOfConfig(
  cfg: Config,
  names: string[] | undefined,
  opts: {
    offline?: boolean;
    /** The folders the command line names: --runs-dir, --notes-dir and --scripts-dir. */
    folders?: { runs?: string; notes?: string; scripts?: string };
    /** Where a folder's warning goes, such as a notes/ folder kept from before #66. */
    warn?: (line: string) => void;
  } = {},
): Promise<GuideInput> {
  const entries = [...configSources(cfg), ...toolboxSources(cfg)];
  const chosen = names ?? entries.map((e) => e.name);
  for (const n of chosen)
    if (!entries.some((e) => e.name === n))
      throw new UsageError(
        `source ${n} is not in ${cfg.path}. Sources: ${entries.map((e) => e.name).join(", ")}`,
        "NO_SOURCE",
      );
  const notesDir = notesFolderOf(opts.folders?.notes, cfg);
  const scriptsDir = projectFolder("scripts", opts.folders?.scripts, cfg);
  for (const w of folderWarnings(notesDir, scriptsDir)) opts.warn?.(w);
  const scripts = (await listSavedScripts(scriptsDir.path)).flatMap((s) =>
    "error" in s
      ? []
      : [{ name: s.name, description: s.description, params: s.params }],
  );
  return {
    configPath: cfg.path,
    sources: chosen.map((n) => {
      const s = cfg.sources[n]!;
      const writer = (s as { writer?: { user?: unknown } }).writer;
      return {
        entry: entries.find((e) => e.name === n)!,
        ...(s.restricted ? { restricted: s.restricted } : {}),
        ...(writer
          ? {
              writer:
                typeof writer.user === "string" && !writer.user.includes("${")
                  ? writer.user
                  : "configured",
            }
          : {}),
      };
    }),
    modes: ["observe", "propose", "apply"],
    limits: resolveLimits(cfg.budget as Partial<Limits> | undefined, undefined),
    notesDir: notesDir?.path ?? null,
    runsDir: runsFolder(opts.folders?.runs, cfg).path,
    scriptsDir: scriptsDir.path,
    tools: [
      ...(cfg.toolbox ? listTools(cfg.toolbox as Toolbox) : []),
      // The tools a type: toolbox source's file attaches to it.
      ...chosen.flatMap((n) => {
        const s = cfg.sources[n]!;
        if (s.type !== "toolbox") return [];
        const r = resolveSource(cfg, n);
        return attachedTools(r.file!, r.source).map((t) => ({
          ...t,
          source: n,
        }));
      }),
    ],
    scripts,
    ...(opts.offline ? { offline: true } : {}),
  };
}

/** nf guide [topic] [--all] [--offline] [--source a,b] [--config f]. A topic reads no nf.yaml and signs on to nothing. */
export async function guideCommand(o: {
  topic: string[];
  all: boolean;
  offline: boolean;
  source?: string;
  config?: string;
  toolsFiles: string[];
  folders?: { runs?: string; notes?: string; scripts?: string };
  warn?: (line: string) => void;
}): Promise<string> {
  if (o.topic.length) {
    if (o.all) throw new UsageError("give a topic or --all, not both");
    return topicText(o.topic);
  }
  let cfg: Config | null = null;
  try {
    cfg = loadConfig(o.config, { toolsFiles: o.toolsFiles });
  } catch (e) {
    // Only a missing nf.yaml that nobody named: a file named by --config or NF_CONFIG must exist.
    if (
      !(
        e instanceof UsageError &&
        e.code === "NO_CONFIG" &&
        !o.config &&
        !process.env.NF_CONFIG
      )
    )
      throw e;
  }
  const names = o.source
    ?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const input: GuideInput = cfg
    ? await inputOfConfig(cfg, names, {
        offline: o.offline,
        ...(o.folders ? { folders: o.folders } : {}),
        ...(o.warn ? { warn: o.warn } : {}),
      })
    : {
        configPath: null,
        sources: [],
        modes: ["observe", "propose", "apply"],
        limits: resolveLimits(undefined, undefined),
        notesDir: null,
        runsDir: null,
        tools: [],
        scripts: [],
      };
  return guideText(input, [], o.all);
}
