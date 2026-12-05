// nf types: row types from the catalog, so that a script that reads a column that does not exist
// fails the type check before any statement is sent.
import type {
  Adapter,
  CatalogColumn,
  CatalogKey,
  CatalogTable,
  PortableType,
} from "../../spec/adapter.js";
import { type CatalogNote, notesAbout } from "../notes/index.js";
import { parseRestricted } from "../runtime/restricted.js";

const TS: Record<PortableType, string> = {
  integer: "number",
  decimal: "string",
  float: "number",
  text: "string",
  boolean: "boolean",
  date: "string",
  timestamp: "string",
  json: "unknown",
  bytes: "string",
  unknown: "unknown",
};

const pascal = (s: string) =>
  s
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
    .join("") || "Table";
const prop = (name: string) =>
  /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : JSON.stringify(name);

/** The interface name of a table. A T goes in front of a name that would start with a digit, which TypeScript does not allow. */
export function rowName(table: string): string {
  const name = `${pascal(table)}Row`;
  return /^[0-9]/.test(name) ? `T${name}` : name;
}

// Text for a doc comment: a star and a slash in it would end the comment, and a line break would end the line.
const doc = (text: string) =>
  text.replaceAll("*/", "*\\/").replace(/\s*\n\s*/g, " ");

/** A doc comment of one line, or of several lines when there is more than one. */
const comment = (lines: string[], indent = "") =>
  lines.length === 1
    ? `${indent}/** ${lines[0]} */\n`
    : `${indent}/**\n${lines.map((l) => `${indent} * ${l}\n`).join("")}${indent} */\n`;

/** How a column's value arrives in a script, as the PortableType comment of spec/script.d.ts says. */
function arrives(c: CatalogColumn, wide: boolean): string {
  switch (c.type) {
    case "integer":
      return wide ? "a number, or a decimal string above 2^53 - 1" : "a number";
    case "decimal":
      return c.scale
        ? `a decimal string such as "10.${"1".padEnd(c.scale, "0")}"`
        : c.scale === 0
          ? 'a decimal string such as "10"'
          : "a decimal string with the column's scale";
    case "float":
      return 'a number, or "NaN", "Infinity" or "-Infinity"';
    case "text":
      return "a string";
    case "boolean":
      return "true or false";
    case "date":
      return 'a string "YYYY-MM-DD"';
    case "timestamp":
      return "an ISO 8601 string";
    case "json":
      return "the parsed JSON value";
    case "bytes":
      return "a base64 string";
    default:
      return "the engine's own form";
  }
}

/** What nf types knows about a table beyond its columns. Each part is left out of the comment when it is missing. */
export interface TableInfo {
  kind?: "table" | "view";
  /** The optimizer's row estimate. */
  rows?: number | null;
  /** The table's keys, from catalog.keys. */
  keys?: CatalogKey[];
  /** The accepted field notes about the table and its columns that are not stale. */
  notes?: CatalogNote[];
  /** The table's restricted columns, by name: their values arrive as keyed tokens. */
  restricted?: ReadonlySet<string>;
}

/**
 * `table` is the table's name as the catalog gives it, kept in the doc comment because the interface name may differ.
 * `key` gives the key a column of a catalog name has in a row, when the adapter's rows do not use the catalog's names.
 * The table's comment gives its kind, row estimate, keys and notes, and each column's comment its native type, how its
 * value arrives, whether it may be null, and its notes.
 */
export function rowInterface(
  table: string,
  cols: CatalogColumn[],
  name = rowName(table),
  key = (column: string) => column,
  info: TableInfo = {},
): string {
  const notes = info.notes ?? [];
  const body = cols
    .map((c) => {
      // A 64-bit integer arrives as a string when it does not fit a JavaScript number.
      const wide = c.type === "integer" && /bigint|int8/i.test(c.nativeType);
      const restricted = info.restricted?.has(c.name) ?? false;
      const t = restricted ? "string" : wide ? "number | string" : TS[c.type];
      const first = [
        `${doc(c.nativeType)} -> ${restricted ? "restricted: arrives as a keyed token" : arrives(c, wide)}`,
        c.nullable ? "may be null" : "not null",
        c.primaryKey ? "primary key" : null,
      ]
        .filter(Boolean)
        .join(", ");
      const lines = [
        first,
        ...notes
          .filter((n) => n.column === c.name)
          .map((n) => `Note: ${doc(n.text)}`),
      ];
      return `${comment(lines, "  ")}  ${prop(key(c.name))}: ${t}${c.nullable ? " | null" : ""};`;
    })
    .join("\n");
  const keys = info.keys ?? [];
  const primary = keys.find((k) => k.kind === "primary");
  const lines = [
    [
      doc(table),
      info.kind ? `${info.kind}` : null,
      info.rows != null
        ? `about ${info.rows} rows`
        : info.kind
          ? "row count unknown"
          : null,
    ]
      .filter(Boolean)
      .join(", "),
    ...(primary ? [`Primary key: ${doc(primary.columns.join(", "))}`] : []),
    ...keys
      .filter((k) => k.kind === "foreign" && k.references)
      .map((k) => {
        const r = k.references!;
        const one = k.columns.length === 1 && r.columns.length === 1;
        const to = `${r.schema}.${r.table}.${one ? r.columns[0] : `(${r.columns.join(", ")})`}`;
        return `Foreign key: ${doc(`${one ? k.columns[0] : `(${k.columns.join(", ")})`} -> ${to}`)}`;
      }),
    ...notes
      .filter((n) => n.column === null)
      .map((n) => `Note: ${doc(n.text)}`),
  ];
  return `${comment(lines)}interface ${name} {\n${body}\n}\n`;
}

/**
 * A distinct interface name for each table. Different tables can map to the same name, such as order_lines and
 * OrderLines, or one table name in two schemas, and two interfaces of one name would merge. A name that only one
 * table maps to is kept; the tables that share a name get their schema in front, then a number when that is still taken.
 */
function interfaceNames(tables: CatalogTable[]): string[] {
  const plain = tables.map((t) => rowName(t.name));
  const count = new Map<string, number>();
  for (const n of plain) count.set(n, (count.get(n) ?? 0) + 1);
  const taken = new Set(plain.filter((n) => count.get(n) === 1));
  return plain.map((n, i) => {
    if (count.get(n) === 1) return n;
    const base = rowName(`${tables[i]!.schema} ${tables[i]!.name}`);
    let name = base;
    for (let k = 2; taken.has(name); k++) name = `${base}${k}`;
    taken.add(name);
    return name;
  });
}

/** What tablesDts adds from the source's configuration. Without them, the types carry no notes and no restricted columns. */
export interface TypesOptions {
  /** The field notes folder beside nf.yaml. Its accepted notes that are not stale go into the comments. */
  notesDir?: string | null;
  /** The source's restricted columns, as "schema.table.column". */
  restricted?: readonly string[];
}

/**
 * One interface per table of the source's catalog, with comments that carry each table's kind, row estimate, keys
 * and accepted field notes, and each column's native type, how its value arrives, whether it may be null, and whether
 * it is restricted. The keys come from catalog.keys when the adapter's catalog has it.
 */
export async function tablesDts(
  adapter: Adapter,
  schema?: string,
  opts: TypesOptions = {},
): Promise<string> {
  let out = `// Generated by nf types from the catalog of source "${adapter.name}" (${adapter.card.engine} ${adapter.card.version}). One interface per table.\n`;
  const restricted = (opts.restricted ?? [])
    .map(parseRestricted)
    .filter((r) => r !== null);
  const keysOf =
    typeof adapter.catalog.keys === "function"
      ? (t: string) => adapter.catalog.keys(t)
      : async () => [];
  // Sorted, so that the numbers interfaceNames adds do not depend on the order the catalog returns tables in.
  const byName = (t: CatalogTable) => `${t.schema}\u0000${t.name}`;
  const tables = [...(await adapter.catalog.tables(schema))].sort((a, b) =>
    byName(a) < byName(b) ? -1 : byName(a) > byName(b) ? 1 : 0,
  );
  const names = interfaceNames(tables);
  // The mapepire adapter gives a row's keys by its own rule (on Db2 for i, ORDER_DATE arrives as order_date), and
  // says so through rowKey, which is not part of the contract. Every other adapter keys rows by the catalog's names.
  const rowKey = (adapter as { rowKey?: unknown }).rowKey;
  const key =
    typeof rowKey === "function"
      ? (column: string) => String(rowKey.call(adapter, column))
      : undefined;
  for (const [i, t] of tables.entries()) {
    const qualified = `${t.schema}.${t.name}`;
    const cols = await adapter.catalog.columns(qualified);
    // notesAbout reads the columns it was given, rather than ask the catalog again, to recompute staleness.
    const notes = opts.notesDir
      ? (
          await notesAbout(opts.notesDir, adapter.name, qualified, {
            columns: async () => cols,
          })
        ).rows
      : [];
    const mine = new Set(
      restricted
        .filter((r) => r.schema === t.schema && r.table === t.name)
        .map((r) => r.column),
    );
    out +=
      "\n" +
      rowInterface(qualified, cols, names[i], key, {
        kind: t.kind,
        rows: t.rows,
        keys: await keysOf(qualified),
        notes,
        restricted: mine,
      });
  }
  return out;
}

/** A tsconfig.json for the types folder. `scripts` is the folder of scripts, relative to the types folder. */
export const tsconfig = (scripts: string) => ({
  compilerOptions: {
    target: "ES2022",
    module: "ES2022",
    moduleResolution: "bundler",
    strict: true,
    noEmit: true,
    lib: ["ES2023"],
    types: [],
  },
  include: ["*.d.ts", `${scripts.replaceAll("\\", "/")}/**/*.ts`],
});
