// Catalog content: catalog.search, catalog.sample and catalog.profile (docs/design/phase3.md, "Catalog content").
//
// This module holds what does not need the bridge: the run's cache of catalog reads, the search over table names,
// column names and accepted field notes, and the statements that a sample and a profile send. The bridge in run.ts
// spends the budgets, keeps the evidence and the journal, and sends each statement through its normal sql path.
// Every statement here is built from names the catalog returned, each written as a quoted identifier exactly as the
// catalog stores it, never from text the script passed.
import type {
  CatalogColumn,
  CatalogTable,
  Column,
  DialectCard,
} from "../../spec/adapter.js";
import { type InvalidNote, noteSearchRows } from "../notes/index.js";
import type { CatalogReader } from "../toolbox/tools.js";
import type { Part } from "./render.js";

/** The most rows catalog.search returns. */
export const SEARCH_LIMIT = 50;
/** The most rows catalog.sample reads, and the number it reads when the script names none. */
export const SAMPLE_MAX = 100;
export const SAMPLE_DEFAULT = 10;
/** How many of a column's most common values a profile keeps. */
export const PROFILE_TOP = 5;

/** A row of catalog.search. `text` is the text that matched: the table's name, the column's name or the note's text. */
export interface SearchRow {
  source: string;
  kind: "table" | "column" | "note";
  schema: string;
  table: string;
  column: string | null;
  text: string;
}

const col = (name: string, type: Column["type"]): Column => ({
  name,
  type,
  nativeType: null,
});
export const SEARCH_COLUMNS: Column[] = [
  "source",
  "kind",
  "schema",
  "table",
  "column",
  "text",
].map((n) => col(n, "text"));

/** A source's catalog as the run keeps it. `onRead` runs before a read the run has not made, and may throw to refuse it. */
export interface CachedCatalog extends CatalogReader {
  columns(table: string, onRead?: () => void): Promise<CatalogColumn[]>;
}

/**
 * The run's catalog of one source: each read happens once per run and is shared by every call that needs it, so a
 * second search, or a sample after a search, does not read the same thing again. A table's columns are kept under
 * the name they were read by, and also under the schema and table that the catalog returned with them. A name with
 * no schema that the default schema's table list, once read, holds exactly as stored is looked up under that schema,
 * because the catalog reads such a name in its default schema. So `orders` and `public.orders` share one read on
 * PostgreSQL. A read that fails is forgotten, so that a later call reads again.
 */
export function cachedCatalog(reader: CatalogReader): CachedCatalog {
  let tables: Promise<CatalogTable[]> | undefined;
  let known: CatalogTable[] | undefined;
  const columns = new Map<string, Promise<CatalogColumn[]>>();
  const keyOf = (table: string) => {
    const t = /[."]/.test(table)
      ? undefined
      : known?.find((k) => k.name === table);
    return t ? `${t.schema}.${t.name}` : table;
  };
  return {
    tables() {
      if (!tables) {
        const p = reader.tables();
        tables = p;
        p.then(
          (t) => {
            if (tables === p) known = t;
          },
          () => {
            if (tables === p) tables = undefined;
          },
        );
      }
      return tables;
    },
    columns(table, onRead) {
      const key = keyOf(table);
      let p = columns.get(key);
      if (!p) {
        onRead?.();
        const read = reader.columns(table);
        columns.set(key, read);
        read.then(
          (cols) => {
            const stored = cols[0] && `${cols[0].schema}.${cols[0].table}`;
            if (stored && !columns.has(stored)) columns.set(stored, read);
          },
          () => {
            if (columns.get(key) === read) columns.delete(key);
          },
        );
        p = read;
      }
      return p;
    },
  };
}

/**
 * catalog.search: `text` as a case-insensitive substring of the table names of each source's default schema, of
 * their column names, and of the text of each source's accepted field notes. The rows come tables first, then
 * columns, then notes, each kind in the order of the run's sources and then of the catalog. The search reads only
 * as far as it needs: it stops once it has one row more than SEARCH_LIMIT, which tells the bridge that the result
 * was cut. It sends no statement of the script's own; every read goes through `catalog`, which the bridge does not
 * charge to the statement budget, as the design note says the search sends no statement.
 */
export async function searchCatalog(
  text: string,
  sources: readonly { name: string; catalog: CatalogReader }[],
  notesDir: string | null,
  warn: (invalid: InvalidNote[]) => void,
): Promise<SearchRow[]> {
  const needle = text.toLowerCase();
  const hit = (s: string) => s.toLowerCase().includes(needle);
  const rows: SearchRow[] = [];
  const enough = () => rows.length > SEARCH_LIMIT;
  const tables: {
    source: string;
    catalog: CatalogReader;
    table: CatalogTable;
  }[] = [];
  for (const s of sources) {
    if (enough()) break;
    for (const t of await s.catalog.tables()) {
      tables.push({ source: s.name, catalog: s.catalog, table: t });
      if (hit(t.name))
        rows.push({
          source: s.name,
          kind: "table",
          schema: t.schema,
          table: t.name,
          column: null,
          text: t.name,
        });
    }
  }
  for (const { source, catalog, table } of tables) {
    if (enough()) break;
    const columns = [
      ...(await catalog.columns(`${table.schema}.${table.name}`)),
    ].sort((a, b) => a.position - b.position);
    for (const c of columns)
      if (hit(c.name))
        rows.push({
          source,
          kind: "column",
          schema: c.schema,
          table: c.table,
          column: c.name,
          text: c.name,
        });
  }
  if (notesDir) {
    for (const s of sources) {
      if (enough()) break;
      const { rows: notes, invalid } = await noteSearchRows(
        notesDir,
        s.name,
        s.catalog,
      );
      warn(invalid);
      const order = (n: SearchRow) =>
        [n.schema, n.table, n.column ?? "", n.text].join("\0");
      rows.push(
        ...notes
          .filter((n) => hit(n.text))
          .sort((a, b) =>
            order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0,
          ),
      );
    }
  }
  return rows.slice(0, SEARCH_LIMIT + 1);
}

/** A name exactly as the catalog stores it, quoted with the card's quote, with no folding. */
export function quoteStored(card: DialectCard, name: string): string {
  const q = card.identifiers.quote;
  const end = q === "[" ? "]" : q;
  return q + name.replaceAll(end, end + end) + end;
}

const tableName = (card: DialectCard, schema: string, table: string) =>
  `${quoteStored(card, schema)}.${quoteStored(card, table)}`;
const limitOf = (n: number): Part => ({ f: "limit", args: [n] });

/** `SELECT * FROM table` with the card's limit form for n rows, as statement parts. */
export function sampleParts(
  card: DialectCard,
  schema: string,
  table: string,
  n: number,
): Part[] {
  const from = tableName(card, schema, table);
  return card.limit === "top"
    ? ["SELECT ", limitOf(n), ` * FROM ${from}`]
    : [`SELECT * FROM ${from} `, limitOf(n)];
}

/**
 * What a profile measures on a column. `counts`: the rows and the nulls. `distinct`: also the distinct values.
 * `top`: also the most common values. `full`: also the smallest and largest values.
 */
export type Measures = "counts" | "distinct" | "top" | "full";

/**
 * The measures of a column. A restricted column gets only its distinct count and its nulls, so that no value, and no
 * token a script could match against a sample, leaves it. A column whose values an engine cannot compare, such as
 * PostgreSQL's json or a large object on Db2 for i, gets only its counts. Only numbers, dates, timestamps and
 * character strings get a range, because MIN and MAX do not exist for every other type on every engine: PostgreSQL
 * has them neither for a boolean nor for a uuid.
 */
export function measuresOf(
  column: Pick<CatalogColumn, "type" | "nativeType">,
  restricted: boolean,
): Measures {
  const comparable =
    !["json", "bytes", "unknown"].includes(column.type) &&
    !/LOB|XML/i.test(column.nativeType);
  if (!comparable) return "counts";
  if (restricted) return "distinct";
  const ranged =
    ["integer", "decimal", "float", "date", "timestamp"].includes(
      column.type,
    ) ||
    (column.type === "text" &&
      /CHAR|TEXT|GRAPHIC|STRING/i.test(column.nativeType));
  return ranged ? "full" : "top";
}

/**
 * The one statement a profile sends for a column, in portable SQL: counts over the whole table, joined to the column's
 * most common values with the card's limit form, so that a table with no rows still returns the counts. Every name is
 * quoted, the column aliases included, so they come back in the same case on every engine.
 */
export function profileParts(
  card: DialectCard,
  schema: string,
  table: string,
  column: string,
  measures: Measures,
): Part[] {
  const q = (n: string) => quoteStored(card, n);
  const from = tableName(card, schema, table);
  const c = q(column);
  const stats = [
    `COUNT(*) AS ${q("total")}`,
    `COUNT(*) - COUNT(${c}) AS ${q("nulls")}`,
  ];
  if (measures !== "counts")
    stats.push(`COUNT(DISTINCT ${c}) AS ${q("distinct_values")}`);
  if (measures === "full")
    stats.push(
      `MIN(${c}) AS ${q("min_value")}`,
      `MAX(${c}) AS ${q("max_value")}`,
    );
  const statsSql = `SELECT ${stats.join(", ")} FROM ${from}`;
  if (measures === "counts" || measures === "distinct") return [statsSql];
  const outer = [
    ...stats.map((s) => `s.${s.slice(s.lastIndexOf(" ") + 1)}`),
    `t.${q("value")}`,
    `t.${q("n")}`,
  ].join(", ");
  const top: Part[] =
    card.limit === "top"
      ? [
          "SELECT ",
          limitOf(PROFILE_TOP),
          ` ${c} AS ${q("value")}, COUNT(*) AS ${q("n")} FROM ${from} GROUP BY ${c} ORDER BY 2 DESC, 1`,
        ]
      : [
          `SELECT ${c} AS ${q("value")}, COUNT(*) AS ${q("n")} FROM ${from} GROUP BY ${c} ORDER BY 2 DESC, 1 `,
          limitOf(PROFILE_TOP),
        ];
  return [
    `SELECT ${outer} FROM (${statsSql}) s LEFT JOIN (`,
    ...top,
    ") t ON 1 = 1",
  ];
}

/** A row of catalog.profile: one per column of the table, in the catalog's order. */
export interface ProfileRow {
  /** The evidence ref of the statement that measured the column. */
  ref: string;
  column: string;
  type: CatalogColumn["type"];
  nativeType: string;
  /** The table's rows. */
  rows: number | null;
  /** The share of the rows whose value is NULL, from 0 to 1, or null when the table has no rows. */
  nullShare: number | null;
  /** Distinct non-null values, or null when the column's values are not compared. */
  distinct: number | null;
  min: unknown;
  max: unknown;
  /** The most common values, NULL included, with their counts, most common first. */
  top: { value: unknown; count: number }[];
  /** True for a restricted column, which gets only its counts and its distinct count. */
  restricted: boolean;
  /** The error code of the column's statement when it failed on the database, otherwise null. */
  error: string | null;
}

export const PROFILE_COLUMNS: Column[] = [
  col("ref", "text"),
  col("column", "text"),
  col("type", "text"),
  col("nativeType", "text"),
  col("rows", "integer"),
  col("nullShare", "float"),
  col("distinct", "integer"),
  col("min", "unknown"),
  col("max", "unknown"),
  col("top", "json"),
  col("restricted", "boolean"),
  col("error", "text"),
];

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

/** A column's profile row, from the rows its statement returned, or from the error it failed with. */
export function profileRow(
  column: CatalogColumn,
  measures: Measures,
  restricted: boolean,
  ref: string,
  answer: { rows?: Record<string, unknown>[]; error?: { code: string } },
): ProfileRow {
  const rows = answer.rows ?? [];
  const first = rows[0] ?? {};
  const total = num(first.total);
  const nulls = num(first.nulls);
  return {
    ref,
    column: column.name,
    type: column.type,
    nativeType: column.nativeType,
    rows: total,
    nullShare: total && nulls !== null ? nulls / total : null,
    distinct: measures === "counts" ? null : num(first.distinct_values),
    min: measures === "full" ? (first.min_value ?? null) : null,
    max: measures === "full" ? (first.max_value ?? null) : null,
    top:
      measures === "counts" || measures === "distinct"
        ? []
        : rows
            .filter((r) => r.n !== null && r.n !== undefined)
            .map((r) => ({ value: r.value ?? null, count: Number(r.n) })),
    restricted,
    error: answer.error ? answer.error.code : null,
  };
}
