// Builds and updates the source model (see model.ts) from two kinds of evidence: the database's catalog, which
// nf learn reads and profiles, and the query log, which says which joins statements used and which names they got
// wrong. Every statement here is a read, sent on a read-only connection of nf's own that the query log does not
// record. The graph is always derivable from catalog + log, so nf learn rebuilds it from scratch.
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { type Source, UsageError } from "./config.js";
import { type Connection, connect } from "./drivers.js";
import { rowObject } from "./format.js";
import { type LogRecord, logPath } from "./log.js";
import {
  edges,
  meta,
  modelPath,
  type Node,
  nearest,
  nodes,
  openModel,
  type Props,
  putEdge,
  putNode,
  setMeta,
} from "./model.js";

type Row = Record<string, unknown>;

/** nf's own connection: read-only whatever the source says, with a statement timeout on postgres. */
function internal(src: Source): Promise<Connection> {
  if (src.driver === "command" || src.driver === "model")
    throw new UsageError(
      `nf learn reads a database's catalog, and ${src.name} is a ${src.driver} source, which has none nf can read; it supports postgres and db2i sources`,
    );
  // ISO dates on db2i, so ranges read the same whatever the job's date format is.
  const conn =
    src.driver === "postgres"
      ? { ...src.conn, statement_timeout: 15000 }
      : {
          ...src.conn,
          options: {
            ...(src.conn.options as object),
            "date format": "iso",
            "time format": "iso",
          },
        };
  return connect({ ...src, readOnly: true, conn });
}

async function all(conn: Connection, sql: string, params: unknown[] = []) {
  const r = await conn.query(sql, params);
  const out: unknown[][] = [];
  for await (const b of r.batches) out.push(...b);
  const obj = rowObject(r.columns.map((c) => c.toLowerCase()));
  return out.map(obj);
}

// ---------- catalog ----------

interface Catalog {
  /** The schema whose tables an agent names without a qualifier: public, or a db2i source's only library. */
  home?: string;
  tables: {
    schema: string;
    table: string;
    type: string;
    bytes?: number;
    est?: number;
  }[];
  columns: {
    schema: string;
    table: string;
    column: string;
    type: string;
    nullable: boolean;
    position: number;
    /** N number, D date or time, S string, B boolean, X anything nf does not profile. */
    cat: string;
  }[];
  /** Single columns with a primary key or unique constraint or index. */
  unique: { schema: string; table: string; column: string; pk: boolean }[];
  fks: {
    name: string;
    schema: string;
    table: string;
    columns: string[];
    rschema: string;
    rtable: string;
    rcolumns: string[];
  }[];
}

const PG_USER = `n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp%'`;

async function pgCatalog(conn: Connection): Promise<Catalog> {
  const tables = await all(
    conn,
    `SELECT n.nspname AS schema, c.relname AS table, CASE WHEN c.relkind IN ('v', 'm') THEN 'view' ELSE 'table' END AS type,
            pg_relation_size(c.oid) AS bytes, c.reltuples AS est
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND NOT c.relispartition AND ${PG_USER} AND has_table_privilege(c.oid, 'SELECT')`,
  );
  const columns = await all(
    conn,
    `SELECT n.nspname AS schema, c.relname AS table, a.attname AS column, format_type(a.atttypid, a.atttypmod) AS type,
            NOT a.attnotnull AS nullable, a.attnum AS position,
            CASE WHEN t.typcategory IN ('N') THEN 'N' WHEN t.typcategory IN ('D', 'T') THEN 'D' WHEN t.typcategory IN ('S', 'E') THEN 'S'
                 WHEN t.typcategory = 'B' THEN 'B' WHEN t.typname = 'uuid' THEN 'S' ELSE 'X' END AS cat
     FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
          JOIN pg_type t ON t.oid = a.atttypid
     WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND NOT c.relispartition AND ${PG_USER}
       AND has_table_privilege(c.oid, 'SELECT')`,
  );
  const unique = await all(
    conn,
    `SELECT n.nspname AS schema, c.relname AS table, a.attname AS column, bool_or(i.indisprimary) AS pk
     FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid JOIN pg_namespace n ON n.oid = c.relnamespace
          JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = i.indkey[0]
     WHERE i.indisunique AND i.indnkeyatts = 1 AND i.indpred IS NULL AND ${PG_USER}
     GROUP BY 1, 2, 3`,
  );
  const fks = await all(
    conn,
    `SELECT con.conname AS name, n.nspname AS schema, c.relname AS table, fn.nspname AS rschema, fc.relname AS rtable,
            array(SELECT a.attname FROM unnest(con.conkey) WITH ORDINALITY k(num, ord)
                  JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.num ORDER BY k.ord)::text[] AS columns,
            array(SELECT a.attname FROM unnest(con.confkey) WITH ORDINALITY k(num, ord)
                  JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.num ORDER BY k.ord)::text[] AS rcolumns
     FROM pg_constraint con JOIN pg_class c ON c.oid = con.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
          JOIN pg_class fc ON fc.oid = con.confrelid JOIN pg_namespace fn ON fn.oid = fc.relnamespace
     WHERE con.contype = 'f' AND ${PG_USER}`,
  );
  return {
    home: "public",
    tables: tables as Catalog["tables"],
    columns: columns as Catalog["columns"],
    unique: unique as Catalog["unique"],
    fks: fks as Catalog["fks"],
  };
}

const DB2_CAT: Record<string, string> = {
  SMALLINT: "N",
  INTEGER: "N",
  BIGINT: "N",
  DECIMAL: "N",
  NUMERIC: "N",
  FLOAT: "N",
  DOUBLE: "N",
  REAL: "N",
  DECFLOAT: "N",
  DATE: "D",
  TIME: "D",
  TIMESTMP: "D",
  TIMESTAMP: "D",
  CHAR: "S",
  VARCHAR: "S",
  GRAPHIC: "S",
  VARG: "S",
  VARGRAPHIC: "S",
};

// Db2 for i keeps its catalog in QSYS2 views. nf reads the libraries the source lists in options.libraries.
async function db2iCatalog(conn: Connection, src: Source): Promise<Catalog> {
  const libs = (
    src.conn.options as { libraries?: string[] | string } | undefined
  )?.libraries;
  const list = (Array.isArray(libs) ? libs : String(libs ?? "").split(/[,\s]+/))
    .filter(Boolean)
    .map((l) => l.toUpperCase());
  if (!list.length)
    throw new UsageError(
      `nf learn reads the libraries in sources.${src.name}.options.libraries, and it lists none`,
    );
  const inList = `(${list.map(() => "?").join(", ")})`;
  const tables = await all(
    conn,
    `SELECT t.TABLE_SCHEMA AS "schema", t.TABLE_NAME AS "table", CASE WHEN t.TABLE_TYPE IN ('V', 'L') THEN 'view' ELSE 'table' END AS "type",
            s.NUMBER_ROWS AS "est"
     FROM QSYS2.SYSTABLES t LEFT JOIN QSYS2.SYSTABLESTAT s ON s.TABLE_SCHEMA = t.TABLE_SCHEMA AND s.TABLE_NAME = t.TABLE_NAME
     WHERE t.TABLE_SCHEMA IN ${inList} AND t.TABLE_TYPE IN ('T', 'P', 'V', 'L') AND t.SYSTEM_TABLE = 'N'`,
    list,
  );
  const columns = (
    await all(
      conn,
      `SELECT TABLE_SCHEMA AS "schema", TABLE_NAME AS "table", COLUMN_NAME AS "column", DATA_TYPE AS "dtype", LENGTH AS "len",
              NUMERIC_SCALE AS "scale", IS_NULLABLE AS "nullable", ORDINAL_POSITION AS "position"
       FROM QSYS2.SYSCOLUMNS WHERE TABLE_SCHEMA IN ${inList}`,
      list,
    )
  ).map((c) => {
    const dtype = String(c.dtype).trim();
    const cat = DB2_CAT[dtype] ?? "X";
    const type =
      cat === "N" && c.scale !== null && ["DECIMAL", "NUMERIC"].includes(dtype)
        ? `${dtype}(${c.len},${c.scale})`
        : cat === "S"
          ? `${dtype}(${c.len})`
          : dtype;
    return {
      schema: c.schema,
      table: c.table,
      column: c.column,
      type,
      nullable: c.nullable === "Y",
      position: Number(c.position),
      cat,
    };
  });
  const keys = await all(
    conn,
    `SELECT c.CONSTRAINT_SCHEMA AS "cschema", c.CONSTRAINT_NAME AS "name", c.CONSTRAINT_TYPE AS "ctype", c.TABLE_SCHEMA AS "schema",
            c.TABLE_NAME AS "table", k.COLUMN_NAME AS "column", k.ORDINAL_POSITION AS "pos",
            r.UNIQUE_CONSTRAINT_SCHEMA AS "uschema", r.UNIQUE_CONSTRAINT_NAME AS "uname"
     FROM QSYS2.SYSCST c JOIN QSYS2.SYSKEYCST k ON k.CONSTRAINT_SCHEMA = c.CONSTRAINT_SCHEMA AND k.CONSTRAINT_NAME = c.CONSTRAINT_NAME
          LEFT JOIN QSYS2.SYSREFCST r ON r.CONSTRAINT_SCHEMA = c.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = c.CONSTRAINT_NAME
     WHERE c.TABLE_SCHEMA IN ${inList} AND c.CONSTRAINT_TYPE IN ('PRIMARY KEY', 'UNIQUE', 'FOREIGN KEY')
     ORDER BY 1, 2, 7`,
    list,
  );
  const byName = new Map<string, Row[]>();
  for (const k of keys) {
    const id = `${k.cschema}.${k.name}`;
    byName.set(id, [...(byName.get(id) ?? []), k]);
  }
  const unique: Catalog["unique"] = [];
  const fks: Catalog["fks"] = [];
  for (const ks of byName.values()) {
    const k = ks[0]!;
    if (k.ctype !== "FOREIGN KEY") {
      if (ks.length === 1)
        unique.push({
          schema: String(k.schema),
          table: String(k.table),
          column: String(k.column),
          pk: k.ctype === "PRIMARY KEY",
        });
      continue;
    }
    const ref = byName.get(`${k.uschema}.${k.uname}`);
    if (!ref) continue;
    fks.push({
      name: String(k.name),
      schema: String(k.schema),
      table: String(k.table),
      columns: ks.map((x) => String(x.column)),
      rschema: String(ref[0]!.schema),
      rtable: String(ref[0]!.table),
      rcolumns: ref.map((x) => String(x.column)),
    });
  }
  return {
    ...(list.length === 1 ? { home: list[0] } : {}),
    tables: tables as Catalog["tables"],
    columns: columns as Catalog["columns"],
    unique,
    fks,
  };
}

// ---------- ids and names ----------

const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
export const tableId = (schema: string, table: string) =>
  `t:${schema}.${table}`;
export const columnId = (schema: string, table: string, column: string) =>
  `c:${schema}.${table}.${column}`;

/** The name an agent would write: PostgreSQL's public schema is left off. */
const display = (home: string | undefined, schema: string, table: string) =>
  schema === home ? table : `${schema}.${table}`;

// ---------- building ----------

const PROFILE_BYTES = 64 * 1024 * 1024;
const LOW_CARDINALITY = 20;

function writeCatalog(db: DatabaseSync, cat: Catalog) {
  const uniq = new Map(
    cat.unique.map((u) => [columnId(u.schema, u.table, u.column), u.pk]),
  );
  for (const t of cat.tables) {
    const id = tableId(t.schema, t.table);
    const pk = cat.unique
      .filter((u) => u.pk && u.schema === t.schema && u.table === t.table)
      .map((u) => u.column);
    const est = Number(t.est);
    putNode(db, {
      id,
      kind: "table",
      name: display(cat.home, t.schema, t.table),
      props: {
        schema: t.schema,
        table: t.table,
        type: t.type,
        pk,
        ...(t.type === "table" && est >= 0 && t.est !== null
          ? { rows: Math.round(est), estimated: true }
          : {}),
      },
    });
  }
  const tableIds = new Set(cat.tables.map((t) => tableId(t.schema, t.table)));
  for (const c of cat.columns) {
    const tid = tableId(c.schema, c.table);
    if (!tableIds.has(tid)) continue;
    const id = columnId(c.schema, c.table, c.column);
    const tname = display(cat.home, c.schema, c.table);
    putNode(db, {
      id,
      kind: "column",
      name: `${tname}.${c.column}`,
      props: {
        tableId: tid,
        table: tname,
        column: c.column,
        type: c.type,
        cat: c.cat,
        nullable: Boolean(c.nullable),
        position: Number(c.position),
        pk: uniq.get(id) === true,
        unique: uniq.has(id),
      },
    });
    putEdge(db, { src: tid, dst: id, kind: "has_column", props: {} });
  }
  for (const fk of cat.fks)
    fk.columns.forEach((col, i) => {
      const src = columnId(fk.schema, fk.table, col);
      const dst = columnId(fk.rschema, fk.rtable, fk.rcolumns[i]!);
      putEdge(db, {
        src,
        dst,
        kind: "references",
        props: {
          declared: {
            constraint: fk.name,
            ...(fk.columns.length > 1 ? { columns: fk.columns.length } : {}),
          },
          cardinality: fk.columns.length === 1 && uniq.has(src) ? "1:1" : "N:1",
        },
      });
    });
}

// One aggregate per table gives every column's nulls, distinct count and range; a second query per
// low-cardinality column gives its top values. A table over 64 MB is sampled on postgres and skipped on db2i.
async function profile(db: DatabaseSync, conn: Connection, driver: string) {
  const byId = new Map(nodes(db).map((n) => [n.id, n]));
  const cols = edges(db, ["has_column"]);
  for (const t of nodes(db, "table")) {
    if (t.props.type !== "table") continue;
    const p = t.props as { schema: string; table: string; rows?: number };
    const mine = cols
      .filter((e) => e.src === t.id)
      .map((e) => byId.get(e.dst)!)
      .filter((c) => c.props.cat !== "X");
    let from = `${q(p.schema)}.${q(p.table)}`;
    let scale = 1;
    if (driver === "postgres") {
      const [{ bytes }] = (await all(
        conn,
        `SELECT pg_relation_size(to_regclass($1)) AS bytes`,
        [from],
      )) as [{ bytes: number }];
      if (bytes > PROFILE_BYTES) {
        const pct = Math.max(0.01, (100 * PROFILE_BYTES) / bytes);
        from += ` TABLESAMPLE SYSTEM (${pct.toFixed(3)})`;
        scale = 100 / pct;
      }
    } else if ((p.rows ?? 0) > 1_000_000) continue;
    const parts = ["count(*) AS n"];
    mine.forEach((c, i) => {
      const col = q(String(c.props.column));
      parts.push(`count(${col}) AS nn${i}`, `count(DISTINCT ${col}) AS d${i}`);
      if (c.props.cat === "N" || c.props.cat === "D")
        parts.push(
          `CAST(min(${col}) AS VARCHAR(64)) AS lo${i}`,
          `CAST(max(${col}) AS VARCHAR(64)) AS hi${i}`,
        );
    });
    let agg: Row;
    try {
      [agg] = (await all(conn, `SELECT ${parts.join(", ")} FROM ${from}`)) as [
        Row,
      ];
    } catch {
      continue;
    }
    const n = Number(agg.n);
    putNode(db, {
      ...t,
      props: {
        ...t.props,
        rows: Math.round(n * scale),
        estimated: scale !== 1,
      },
    });
    for (const [i, c] of mine.entries()) {
      const nn = Number(agg[`nn${i}`]);
      const d = Number(agg[`d${i}`]);
      const props: Props = {
        ...c.props,
        nulls: n ? Math.round((1000 * (n - nn)) / n) / 1000 : 0,
        distinct: d,
        ...(agg[`lo${i}`] !== undefined
          ? { min: agg[`lo${i}`], max: agg[`hi${i}`] }
          : {}),
      };
      putNode(db, { ...c, props });
      if (d > LOW_CARDINALITY || d * 2 > nn || c.props.unique) continue;
      const col = q(String(c.props.column));
      const top = await all(
        conn,
        `SELECT RTRIM(CAST(${col} AS VARCHAR(200))) AS v, count(*) AS n FROM ${from} WHERE ${col} IS NOT NULL GROUP BY RTRIM(CAST(${col} AS VARCHAR(200))) ORDER BY 2 DESC FETCH FIRST 10 ROWS ONLY`,
      ).catch(() => []);
      for (const v of top) {
        const vid = `v:${c.id}=${v.v}`;
        putNode(db, {
          id: vid,
          kind: "value",
          name: `${c.name} = ${v.v}`,
          props: {
            value: v.v,
            count: Number(v.n),
            fraction: Math.round((1000 * Number(v.n)) / n) / 1000,
          },
        });
        putEdge(db, { src: c.id, dst: vid, kind: "has_value", props: {} });
      }
    }
  }
}

// ---------- the log ----------

/** Log records after a byte offset, and the offset after the last complete line. */
export function readLog(
  path: string,
  offset: number,
): { records: LogRecord[]; end: number } {
  if (!existsSync(path)) return { records: [], end: 0 };
  const size = statSync(path).size;
  if (size < offset) offset = 0; // the log was truncated or replaced
  if (size === offset) return { records: [], end: offset };
  const buf = Buffer.alloc(size - offset);
  const fd = openSync(path, "r");
  try {
    readSync(fd, buf, 0, buf.length, offset);
  } finally {
    closeSync(fd);
  }
  const last = buf.lastIndexOf(10);
  if (last < 0) return { records: [], end: offset };
  const records: LogRecord[] = [];
  for (const line of buf.subarray(0, last).toString("utf8").split("\n"))
    try {
      if (line) records.push(JSON.parse(line));
    } catch {}
  return { records, end: offset + last + 1 };
}

const ID = `(?:"(?:[^"]|"")+"|[A-Za-z_][\\w$#@]*)`;
const unquote = (s: string) =>
  s.startsWith('"') ? s.slice(1, -1).replace(/""/g, '"') : s;
const KEYWORDS = new Set(
  "where join on using left right inner outer full cross natural group order having limit fetch offset union intersect except window lateral as set values returning for with select from and or not when then else end".split(
    " ",
  ),
);

/**
 * The tables a statement names after FROM and JOIN, and the alias each is known by. A scan of the text, not a
 * parser: it is only used to pick which tables' columns to search when an error names a column that does not exist.
 */
export function fromClause(sql: string): {
  tables: string[];
  aliases: Map<string, string>;
} {
  const tables: string[] = [];
  const aliases = new Map<string, string>();
  const ref = `(${ID}(?:\\s*\\.\\s*${ID})*)(?:\\s+(?:as\\s+)?(${ID}))?`;
  const head = new RegExp(`\\b(?:from|join)\\s+${ref}`, "gi");
  const more = new RegExp(`^\\s*,\\s*${ref}`, "i");
  const add = (name: string, alias?: string) => {
    const table = name
      .split(/\s*\.\s*/)
      .map(unquote)
      .join(".");
    tables.push(table);
    if (alias && !KEYWORDS.has(alias.toLowerCase()))
      aliases.set(unquote(alias).toLowerCase(), table);
  };
  for (let m = head.exec(sql); m; m = head.exec(sql)) {
    add(m[1]!, m[2]);
    let rest = sql.slice(head.lastIndex);
    for (let n = more.exec(rest); n; n = more.exec(rest)) {
      add(n[1]!, n[2]);
      rest = rest.slice(n[0].length);
    }
  }
  return { tables, aliases };
}

export interface NameError {
  kind: "table" | "column" | "ambiguous";
  name: string;
  qualifier?: string;
}

// The errors that name a wrong table or column, by SQLSTATE, as PostgreSQL and Db2 for i word them. The first
// group is the name, possibly qualified; the second, when present, is the table or library it was looked for in.
const NAME_ERRORS: [string, NameError["kind"], RegExp][] = [
  [
    "42703",
    "column",
    /column "?([^"\s]+)"? of relation "([^"]+)" does not exist/,
  ],
  ["42703", "column", /column (\S+) does not exist/],
  ["42703", "column", /Column or global variable (\S+) not found/i],
  ["42703", "column", /Column (\S+) not in table (\S+)/i],
  ["42P01", "table", /relation "([^"]+)" does not exist/],
  ["42704", "table", /(?:^|\] )(\S+) in (\S+) type \*FILE not found/i],
  ["42702", "ambiguous", /column reference "([^"]+)" is ambiguous/],
  [
    "42702",
    "ambiguous",
    /(?:Column or global variable|Name) (\S+) is ambiguous/i,
  ],
];

/** The wrong name in an error, for undefined tables and columns and ambiguous columns, on postgres and Db2 for i. */
export function nameError(
  rec: Pick<LogRecord, "sqlstate" | "error">,
): NameError | null {
  for (const [state, kind, re] of NAME_ERRORS) {
    if (rec.sqlstate !== state) continue;
    const m = re.exec(rec.error ?? "");
    if (!m) continue;
    const parts = m[1]!.replace(/"/g, "").split(".");
    const name = parts.pop()!;
    const qualifier = m[2] ?? (parts.length ? parts.join(".") : undefined);
    return { kind, name, ...(qualifier ? { qualifier } : {}) };
  }
  return null;
}

/** Record a wrong name from a failed statement as a misname node, with resolves_to edges to the real names. */
function learnMisname(
  db: DatabaseSync,
  rec: LogRecord,
  tables: Node[],
  columns: Node[],
) {
  const err = nameError(rec);
  if (!err) return;
  const lower = (s: string) => s.toLowerCase();
  const bare = (t: string) => lower(t.split(".").pop()!);
  const findTables = (name: string) =>
    tables.filter(
      (t) => lower(t.name) === lower(name) || bare(t.name) === bare(name),
    );
  const { tables: named, aliases } = fromClause(rec.sql);
  const used = named.flatMap(findTables);
  const colsOf = (ts: Node[]) =>
    columns.filter((c) => ts.some((t) => t.id === c.props.tableId));
  let wrong: string;
  let targets: Node[] = [];
  let table: string | undefined;
  if (err.kind === "table") {
    if (tables.some((t) => bare(t.name) === lower(err.name))) return; // it exists now
    wrong = err.qualifier ? `${err.qualifier}.${err.name}` : err.name;
    const hit = nearest(
      err.name,
      tables.map((t) => String(t.props.table)),
    );
    targets = tables.filter((t) => t.props.table === hit).slice(0, 1);
  } else if (err.kind === "column") {
    const scope = err.qualifier
      ? findTables(aliases.get(lower(err.qualifier)) ?? err.qualifier)
      : used;
    const pool = colsOf(scope.length ? scope : used.length ? used : tables);
    if (pool.some((c) => lower(String(c.props.column)) === lower(err.name)))
      return;
    const hit = nearest(
      err.name,
      pool.map((c) => String(c.props.column)),
    );
    targets = pool.filter((c) => c.props.column === hit).slice(0, 1);
    table =
      (
        scope[0] ??
        (targets[0] && tables.find((t) => t.id === targets[0]!.props.tableId))
      )?.name ?? err.qualifier;
    wrong = table ? `${table}.${err.name}` : err.name;
  } else {
    targets = colsOf(used).filter(
      (c) => lower(String(c.props.column)) === lower(err.name),
    );
    wrong = err.name;
  }
  const id = `m:${err.kind}:${lower(wrong)}`;
  const row = db.prepare("SELECT props FROM nodes WHERE id = ?").get(id) as
    | { props: string }
    | undefined;
  const old = row ? { props: JSON.parse(row.props) as Props } : undefined;
  putNode(db, {
    id,
    kind: "misname",
    name: wrong,
    props: {
      kind: err.kind,
      ...(table ? { table } : {}),
      sqlstate: rec.sqlstate,
      count: Number(old?.props.count ?? 0) + 1,
      first: old?.props.first ?? rec.t,
      last: rec.t,
    },
  });
  for (const t of targets)
    putEdge(db, { src: id, dst: t.id, kind: "resolves_to", props: {} });
}

export interface PlanJoin {
  left: { schema: string; table: string; column: string };
  right: { schema: string; table: string; column: string };
}

const COND_KEYS = [
  "Hash Cond",
  "Merge Cond",
  "Join Filter",
  "Index Cond",
  "Recheck Cond",
  "Filter",
];

/**
 * The equi-join conditions in a PostgreSQL EXPLAIN (FORMAT JSON, VERBOSE) plan, with each alias resolved to the
 * table it scans. VERBOSE qualifies every column with its alias, and the planner makes aliases unique, so a
 * condition "o.customer_id = c.id" maps to real columns through the plan's own scan nodes.
 */
export function planJoins(plan: unknown): PlanJoin[] {
  const aliases = new Map<string, { schema: string; table: string }>();
  const conds: string[] = [];
  const walk = (n: unknown) => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!n || typeof n !== "object") return;
    const o = n as Record<string, unknown>;
    if (typeof o["Relation Name"] === "string" && typeof o.Alias === "string")
      aliases.set(o.Alias, {
        schema: String(o.Schema ?? "public"),
        table: o["Relation Name"],
      });
    for (const k of COND_KEYS)
      if (typeof o[k] === "string") conds.push(o[k] as string);
    for (const v of Object.values(o)) if (v && typeof v === "object") walk(v);
  };
  walk(plan);
  const cast = `(?:::(?:"[^"]+"|\\w+(?: \\w+)*)(?:\\([\\d, ]+\\))?(?:\\[\\])?)?`;
  const side = `\\(*(${ID})\\.(${ID})\\)*${cast}\\)*`;
  const re = new RegExp(`${side}\\s*=\\s*${side}`, "g");
  const out: PlanJoin[] = [];
  for (const c of conds)
    for (const m of c.matchAll(re)) {
      const [a, b] = [aliases.get(unquote(m[1]!)), aliases.get(unquote(m[3]!))];
      if (!a || !b || unquote(m[1]!) === unquote(m[3]!)) continue;
      out.push({
        left: { ...a, column: unquote(m[2]!) },
        right: { ...b, column: unquote(m[4]!) },
      });
    }
  return out;
}

/** Record the joins that successful statements used: EXPLAIN each distinct statement once. */
async function learnJoins(
  db: DatabaseSync,
  conn: Connection,
  records: LogRecord[],
) {
  const byText = new Map<string, { count: number; last: string }>();
  for (const r of records) {
    const s = byText.get(r.sql) ?? { count: 0, last: r.t };
    byText.set(r.sql, {
      count: s.count + 1,
      last: [r.t, s.last].sort()[1]!, // ISO times sort as text
    });
  }
  const [{ v }] = (await all(
    conn,
    "SELECT current_setting('server_version_num')::int AS v",
  )) as [{ v: number }];
  const ids = new Set(nodes(db, "column").map((c) => c.id));
  const existing = edges(db, ["references", "joins"]);
  for (const [sql, use] of byText) {
    const n = Math.max(
      0,
      ...[...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])),
    );
    if (n && v < 160000) continue;
    let plan: unknown;
    try {
      const [row] = await all(
        conn,
        `EXPLAIN (FORMAT JSON, VERBOSE${n ? ", GENERIC_PLAN" : ""}) ${sql}`,
        Array(n).fill(null),
      );
      plan = Object.values(row ?? {})[0];
    } catch {
      continue; // DDL, a statement that is itself EXPLAIN, a table dropped since: nothing to learn
    }
    const seen = new Set<string>();
    for (const j of planJoins(plan)) {
      const a = columnId(j.left.schema, j.left.table, j.left.column);
      const b = columnId(j.right.schema, j.right.table, j.right.column);
      if (!ids.has(a) || !ids.has(b) || seen.has(`${a}|${b}`)) continue;
      seen.add(`${a}|${b}`).add(`${b}|${a}`);
      let e = existing.find(
        (x) => (x.src === a && x.dst === b) || (x.src === b && x.dst === a),
      );
      if (!e) {
        const [src, dst] = a < b ? [a, b] : [b, a];
        e = { src, dst, kind: "joins", props: {} };
        existing.push(e);
      }
      const obs = e.props.observed as
        | { count: number; last: string }
        | undefined;
      delete e.props.inferred; // used now, so no longer only a candidate
      e.props.observed = {
        count: (obs?.count ?? 0) + use.count,
        last: obs && obs.last > use.last ? obs.last : use.last,
      };
      putEdge(db, e);
    }
  }
}

// ---------- verification ----------

/** The SQL that measures a join between two columns: rows, distinct values, and distinct values matched on each side. */
export function checkSql(a: Node, b: Node, byId: Map<string, Node>): string {
  const ref = (c: Node) => {
    const t = byId.get(String(c.props.tableId))!.props;
    return {
      from: `${q(String(t.schema))}.${q(String(t.table))}`,
      col: q(String(c.props.column)),
    };
  };
  const [x, y] = [ref(a), ref(b)];
  const side = (p: typeof x, o: typeof x, s: string) =>
    `(SELECT count(${p.col}) FROM ${p.from}) AS ${s}_rows, (SELECT count(DISTINCT ${p.col}) FROM ${p.from}) AS ${s}_distinct, ` +
    `(SELECT count(*) FROM (SELECT DISTINCT ${p.col} AS v FROM ${p.from} WHERE ${p.col} IS NOT NULL) d WHERE EXISTS (SELECT 1 FROM ${o.from} WHERE ${o.from}.${o.col} = d.v)) AS ${s}_matched`;
  return `SELECT ${side(x, y, "a")}, ${side(y, x, "b")} FROM (VALUES (1)) AS one (x)`;
}

async function verify(conn: Connection, sql: string): Promise<Props> {
  try {
    const [r] = (await all(conn, sql)) as [Record<string, number>];
    const n = (k: string) => Number(r[k]);
    const one = (s: string) => n(`${s}_rows`) === n(`${s}_distinct`);
    const card = `${one("a") ? "1" : "N"}:${one("b") ? "1" : one("a") ? "N" : "M"}`;
    const frac = (s: string) =>
      n(`${s}_distinct`)
        ? Math.round((1000 * n(`${s}_matched`)) / n(`${s}_distinct`)) / 1000
        : 0;
    return {
      cardinality: card,
      src_match: frac("a"),
      dst_match: frac("b"),
      at: new Date().toISOString(),
    };
  } catch (e) {
    return { error: (e as Error).message, at: new Date().toISOString() };
  }
}

/** Verify each joins edge that has not been verified yet (all of them when `all` is set). */
async function verifyJoins(
  db: DatabaseSync,
  conn: Connection,
  everything: boolean,
) {
  const byId = new Map(nodes(db).map((n) => [n.id, n]));
  for (const e of edges(db, ["joins"])) {
    if (e.props.verified && !everything) continue;
    const [a, b] = [byId.get(e.src), byId.get(e.dst)];
    if (!a || !b) continue;
    const check = checkSql(a, b, byId);
    const v = await verify(conn, check);
    const { cardinality, ...verified } = v;
    putEdge(db, {
      ...e,
      props: {
        ...e.props,
        check,
        verified,
        ...(cardinality ? { cardinality } : {}),
      },
    });
  }
}

const singular = (s: string) =>
  s
    .toLowerCase()
    .replace(/(ies)$/, "y")
    .replace(/(es|s)$/, "");

/**
 * Candidate joins nobody has used yet. A column whose name points at a unique column of another table
 * (customer_id -> customers.id, or the same name on both sides) and whose type matches becomes an inferred joins
 * edge when at least 90% of its values exist on the other side; two same-named, same-typed columns whose values
 * overlap become a same_domain edge. Each check is one bounded query, and nf stops after 100 of them.
 */
async function infer(db: DatabaseSync, conn: Connection) {
  const all = nodes(db);
  const byId = new Map(all.map((n) => [n.id, n]));
  const cols = all.filter(
    (n) =>
      n.kind === "column" &&
      n.props.cat !== "X" &&
      byId.get(String(n.props.tableId))?.props.type === "table",
  );
  const linked = new Set(
    edges(db, ["references", "joins"]).flatMap((e) => [
      `${e.src}|${e.dst}`,
      `${e.dst}|${e.src}`,
    ]),
  );
  let budget = 100;
  for (const x of cols)
    for (const y of cols) {
      if (budget <= 0) return;
      if (
        x.props.tableId === y.props.tableId ||
        x.props.cat !== y.props.cat ||
        linked.has(`${x.id}|${y.id}`)
      )
        continue;
      const [xn, yn] = [
        String(x.props.column).toLowerCase(),
        String(y.props.column).toLowerCase(),
      ];
      const yt = String(
        byId.get(String(y.props.tableId))!.props.table,
      ).toLowerCase();
      const pointsAt =
        y.props.unique &&
        !x.props.unique &&
        ((xn === yn && yn !== "id") ||
          (yn === "id" &&
            [`${yt}_id`, `${singular(yt)}_id`, `${singular(yt)}id`].includes(
              xn,
            )));
      const sameName =
        xn === yn &&
        yn !== "id" &&
        !x.props.unique &&
        !y.props.unique &&
        x.id < y.id;
      if (!pointsAt && !sameName) continue;
      budget--;
      linked.add(`${x.id}|${y.id}`).add(`${y.id}|${x.id}`);
      const check = checkSql(x, y, byId);
      const v = await verify(conn, check);
      if (v.error) continue;
      const { cardinality, ...verified } = v;
      if (pointsAt && Number(v.src_match) >= 0.9)
        putEdge(db, {
          src: x.id,
          dst: y.id,
          kind: "joins",
          props: {
            inferred: { reason: xn === yn ? "same name" : `${xn} names ${yt}` },
            verified,
            cardinality,
            check,
          },
        });
      else if (
        sameName &&
        Math.max(Number(v.src_match), Number(v.dst_match)) >= 0.5
      )
        putEdge(db, {
          src: x.id,
          dst: y.id,
          kind: "same_domain",
          props: { verified, cardinality, check },
        });
    }
}

// ---------- entry points ----------

/** Read the log from the model's offset and fold new records into the graph. */
async function readNew(
  db: DatabaseSync,
  src: Source,
  conn: Connection | null,
  from: number,
) {
  const { records, end } = readLog(logPath(src), from);
  const tables = nodes(db, "table");
  const columns = nodes(db, "column");
  for (const r of records) if (!r.ok) learnMisname(db, r, tables, columns);
  const ok = records.filter((r) => r.ok);
  if (conn && src.driver === "postgres" && ok.length)
    await learnJoins(db, conn, ok);
  setMeta(db, "log_offset", String(end));
  return records.length;
}

/** nf learn: rebuild the model from the catalog, a profile of the data, the whole log, inference and verification. */
export async function learn(src: Source): Promise<string> {
  const started = performance.now();
  const conn = await internal(src);
  const db = await openModel(src.dir, false);
  try {
    const cat =
      src.driver === "postgres"
        ? await pgCatalog(conn)
        : await db2iCatalog(conn, src);
    db.exec("BEGIN IMMEDIATE");
    db.exec("DELETE FROM edges; DELETE FROM nodes; DELETE FROM meta");
    writeCatalog(db, cat);
    await profile(db, conn, src.driver);
    const read = await readNew(db, src, conn, 0);
    await verifyJoins(db, conn, true);
    await infer(db, conn);
    setMeta(
      db,
      "learned_at",
      `${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC`,
    );
    setMeta(db, "driver", src.driver);
    db.exec("COMMIT");
    const count = (sql: string) =>
      Number((db.prepare(sql).get() as { n: number }).n);
    return `${src.name}: ${count("SELECT count(*) AS n FROM nodes WHERE kind = 'table'")} tables, ${count("SELECT count(*) AS n FROM nodes WHERE kind = 'column'")} columns, ${count("SELECT count(*) AS n FROM edges WHERE kind = 'references'")} declared joins, ${count("SELECT count(*) AS n FROM edges WHERE kind IN ('joins', 'same_domain')")} learned joins, ${count("SELECT count(*) AS n FROM nodes WHERE kind = 'misname'")} wrong names, from ${read} log records (${Math.round(performance.now() - started)} ms)\n`;
  } catch (e) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw e;
  } finally {
    db.close();
    await conn.close().catch(() => {});
  }
}

/**
 * Bring a model up to date with log records written since it was last read, then return it open. The database
 * is reached only when a new successful statement needs an EXPLAIN or a new join needs verifying; if it cannot
 * be reached, the model is returned as it was, with a note of how many records wait.
 */
export async function refresh(src: Source): Promise<DatabaseSync> {
  if (!existsSync(modelPath(src.dir)))
    throw new UsageError(
      `no model for ${src.name} yet; nf learn ${src.name} builds it`,
    );
  const db = await openModel(src.dir, false);
  const from = Number(meta(db, "log_offset") ?? 0);
  const { records } = readLog(logPath(src), from);
  if (!records.length) return db;
  const needDb = src.driver === "postgres" && records.some((r) => r.ok);
  let conn: Connection | null = null;
  if (needDb)
    try {
      conn = await internal(src);
    } catch (e) {
      setMeta(
        db,
        "pending",
        `${records.length} new log records not read yet: ${(e as Error).message}`,
      );
      return db;
    }
  try {
    // Take the write lock, then read the offset again: another nf may have read these records meanwhile.
    db.exec("BEGIN IMMEDIATE");
    await readNew(db, src, conn, Number(meta(db, "log_offset") ?? 0));
    if (conn) await verifyJoins(db, conn, false);
    db.exec("DELETE FROM meta WHERE key = 'pending'");
    db.exec("COMMIT");
  } catch (e) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw e;
  } finally {
    await conn?.close().catch(() => {});
  }
  return db;
}
