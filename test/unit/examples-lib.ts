// What test/unit/examples.test.ts and test/pg/examples.test.ts share about the examples suite: the shape of
// examples/scripts/manifest.json and of a recovery pair's run.json, the two header lines every example starts with,
// the names of the script API that a Uses line may give, and the evidence a Uses line implies.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

/** The options of one run of nf, or one other nf command, in a manifest entry. */
export interface Step {
  /** Another script of examples/scripts for this step, such as the script that proposes a note before it is read. */
  script?: string;
  args?: unknown;
  mode?: "observe" | "propose" | "apply";
  /** --source: one source, or several as "a,b". */
  source?: string;
  budget?: Record<string, number>;
  /** --approve, --resume, --replay. A value "$1.result.token" is that path of step 1's output. */
  approve?: string;
  resume?: string;
  replay?: string;
  /** A command other than nf run, such as ["notes", "accept", "$1.result.id", "--by", "examples"]. */
  nf?: string[];
  /** The exit code. Default 0. */
  exit?: number;
  /** Paths of the printed JSON document and the value at each, or {"$match": regex}, {"$gte": n}, {"$lte": n}. */
  expect?: Record<string, unknown>;
  /** Kinds of evidence entry that this step's envelope must hold. */
  evidence?: string[];
}

export interface Entry extends Step {
  script: string;
  /** The level of the graded suite, 1 to 5, as examples/scripts/README.md numbers it. */
  level: number;
  /** A name for an entry that runs a script a second time with other steps. Default: the script's Question line. */
  title?: string;
  /** Several runs in order. Without steps, the entry itself is the one step. */
  steps?: Step[];
}

export interface Manifest {
  examples: Entry[];
}

/** examples/recover/<CODE>/<cause>/run.json: how both scripts of a pair run. */
export interface RecoveryRun {
  cause: string;
  args?: unknown;
  mode?: "observe" | "propose";
  budget?: Record<string, number>;
  source?: string;
  /** --no-journal: the run keeps no run folder. */
  noJournal?: boolean;
  /** Both runs are configured by examples/tools.yaml alone, with --tools-file and no nf.yaml, so they have no notes folder. */
  toolboxOnly?: boolean;
  /** Options that differ for fixed.ts, when the fix is in how the script is run rather than in its text. */
  fixed?: {
    args?: unknown;
    mode?: "observe" | "propose";
    budget?: Record<string, number>;
    source?: string;
    noJournal?: boolean;
  };
}

/** The first two lines of an example: `// Question: <one sentence>` and `// Uses: <names>`. */
export function readHeader(text: string): { question: string; uses: string[] } {
  const [q, u] = text.split("\n");
  const question = /^\/\/ Question: (.+)$/.exec(q ?? "")?.[1] ?? "";
  const uses = (/^\/\/ Uses: (.+)$/.exec(u ?? "")?.[1] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return { question, uses };
}

/**
 * The names a Uses line may give, read from spec/script.d.ts: each global; each member of the sql, catalog, notes,
 * local and budget globals as global.member; each member of Source as source.member; and query.<member>,
 * rows.<member> and meta.<field> for Query, the rows' Provenance and ScriptMeta.
 */
export function surfaceNames(root: string): string[] {
  const file = ts.createSourceFile(
    "script.d.ts",
    readFileSync(join(root, "spec", "script.d.ts"), "utf8"),
    ts.ScriptTarget.ES2022,
    true,
  );
  const interfaces = new Map<string, ts.InterfaceDeclaration>();
  const globals: { name: string; type?: ts.TypeNode }[] = [];
  for (const s of file.statements) {
    if (ts.isInterfaceDeclaration(s)) interfaces.set(s.name.text, s);
    if (ts.isFunctionDeclaration(s) && s.name)
      globals.push({ name: s.name.text });
    if (ts.isVariableStatement(s))
      for (const d of s.declarationList.declarations)
        globals.push({
          name: d.name.getText(file),
          ...(d.type ? { type: d.type } : {}),
        });
  }
  const members = (
    node: ts.InterfaceDeclaration | ts.TypeLiteralNode | undefined,
  ) =>
    (node?.members ?? [])
      .map((m) => m.name?.getText(file))
      .filter((n): n is string => !!n);
  const names = new Set<string>();
  for (const g of globals) {
    names.add(g.name);
    const t = g.type;
    const own =
      t && ts.isTypeLiteralNode(t)
        ? members(t)
        : t && ts.isTypeReferenceNode(t)
          ? members(interfaces.get(t.typeName.getText(file)))
          : [];
    for (const m of own) names.add(`${g.name}.${m}`);
  }
  for (const [prefix, iface] of [
    ["source", "Source"],
    ["query", "Query"],
    ["rows", "Provenance"],
    ["meta", "ScriptMeta"],
  ] as const)
    for (const m of members(interfaces.get(iface))) names.add(`${prefix}.${m}`);
  return [...names].sort();
}

/**
 * What the names of a Uses line must leave in the envelopes of an example's runs. Each item of kinds lists kinds of
 * evidence entry of which at least one must appear, because the bare sql tag can build a statement that is only
 * described or explained.
 */
export function impliedKinds(uses: string[]): {
  kinds: string[][];
  notes: boolean;
  artifacts: boolean;
} {
  const kinds = new Map<string, string[]>();
  const need = (...k: string[]) => kinds.set(k.join("|"), k);
  for (const u of uses) {
    if (u === "sql" || u.startsWith("sql.")) need("sql", "describe", "explain");
    if (
      u === "source.sql" ||
      u === "local.sql" ||
      u === "catalog.sample" ||
      u === "catalog.profile"
    )
      need("sql");
    if (
      u === "catalog" ||
      (u.startsWith("catalog.") && u !== "catalog.sample") ||
      u === "source.catalog"
    )
      need("catalog");
    if (u === "query.describe") need("describe");
    if (u === "query.explain") need("explain");
    if (u === "propose") need("propose");
    if (u === "apply") need("apply");
    if (u === "tools") need("tool");
    if (u === "local.table") need("load");
  }
  return {
    kinds: [...kinds.values()],
    notes: uses.includes("notes.propose") || uses.includes("source.notes"),
    artifacts: uses.includes("save"),
  };
}
