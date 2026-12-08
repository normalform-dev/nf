// The source model: a graph of what nf knows about a source, kept in .nf/<source>/model.db, a SQLite file.
// `nf learn` builds it from the catalog and the query log, and `nf about` and `nf path` bring it up to date with
// new log records before they read it. The agent can also read it with SQL, as the source <source>.model.
//
// Nodes:  table, column, value (a top value of a low-cardinality column), misname (a wrong name from an error).
// Edges:  has_column (table -> column), has_value (column -> value), references (declared foreign key),
//         joins (a join seen in a query, or inferred), same_domain (columns whose values overlap),
//         resolves_to (misname -> the real table or column nearest to it).
// Every join-like edge says where it came from in props: declared, observed {count, last}, inferred {reason},
// verified {cardinality, src_match, dst_match, at}, and check, the SQL that verifies it again.
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { ensureDir, type Source, UsageError } from "./config.js";
import { type Connection, DbError } from "./drivers.js";

export type Props = Record<string, unknown>;
export interface Node {
  id: string;
  kind: string;
  name: string;
  props: Props;
}
export interface Edge {
  src: string;
  dst: string;
  kind: string;
  props: Props;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS nodes (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, props TEXT NOT NULL DEFAULT '{}');
CREATE TABLE IF NOT EXISTS edges (src TEXT NOT NULL, dst TEXT NOT NULL, kind TEXT NOT NULL, props TEXT NOT NULL DEFAULT '{}', PRIMARY KEY (src, dst, kind));
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
CREATE INDEX IF NOT EXISTS edges_dst ON edges (dst, kind);
CREATE INDEX IF NOT EXISTS nodes_kind ON nodes (kind, name);
CREATE VIEW IF NOT EXISTS tables AS
  SELECT name AS table_name, props->>'type' AS type, props->>'rows' AS row_count, props->>'estimated' AS estimated, props->>'pk' AS pk
  FROM nodes WHERE kind = 'table';
CREATE VIEW IF NOT EXISTS columns AS
  SELECT t.name AS table_name, c.props->>'column' AS column_name, c.props->>'type' AS type, c.props->>'nullable' AS nullable,
         c.props->>'pk' AS pk, c.props->>'unique' AS is_unique, c.props->>'nulls' AS null_fraction, c.props->>'distinct' AS distinct_count,
         c.props->>'min' AS min_value, c.props->>'max' AS max_value
  FROM edges e JOIN nodes t ON t.id = e.src JOIN nodes c ON c.id = e.dst WHERE e.kind = 'has_column';
CREATE VIEW IF NOT EXISTS joins AS
  SELECT a.props->>'table' AS from_table, a.props->>'column' AS from_column, b.props->>'table' AS to_table, b.props->>'column' AS to_column,
         e.kind, e.props->>'cardinality' AS cardinality, e.props->'declared' IS NOT NULL AS declared,
         coalesce(e.props->>'$.observed.count', 0) AS used, e.props->>'$.observed.last' AS last_used, e.props->'inferred' IS NOT NULL AS inferred,
         e.props->>'$.verified.src_match' AS from_match, e.props->>'$.verified.dst_match' AS to_match, e.props->>'$.verified.at' AS verified_at,
         e.props->>'check' AS check_sql
  FROM edges e JOIN nodes a ON a.id = e.src JOIN nodes b ON b.id = e.dst WHERE e.kind IN ('references', 'joins', 'same_domain');
CREATE VIEW IF NOT EXISTS misnames AS
  SELECT m.name AS wrong_name, m.props->>'kind' AS kind, m.props->>'count' AS times, m.props->>'last' AS last_seen,
         m.props->>'sqlstate' AS sqlstate, r.name AS nearest
  FROM nodes m LEFT JOIN edges e ON e.src = m.id AND e.kind = 'resolves_to' LEFT JOIN nodes r ON r.id = e.dst
  WHERE m.kind = 'misname';
CREATE VIEW IF NOT EXISTS top_values AS
  SELECT c.props->>'table' AS table_name, c.props->>'column' AS column_name, v.props->>'value' AS value, v.props->>'count' AS count,
         v.props->>'fraction' AS fraction
  FROM edges e JOIN nodes c ON c.id = e.src JOIN nodes v ON v.id = e.dst WHERE e.kind = 'has_value';
`;

export const modelPath = (dir: string) => join(dir, "model.db");

// node:sqlite prints an ExperimentalWarning when it loads on Node 22; it is noise on an agent's stderr.
let sqlite: typeof import("node:sqlite") | undefined;
async function loadSqlite() {
  if (sqlite) return sqlite;
  const emit = process.emitWarning;
  process.emitWarning = ((w: string | Error, ...rest: unknown[]) => {
    if (!String(w instanceof Error ? w.message : w).includes("SQLite"))
      (emit as (...a: unknown[]) => void).call(process, w, ...rest);
  }) as typeof process.emitWarning;
  try {
    sqlite = await import("node:sqlite");
    return sqlite;
  } finally {
    process.emitWarning = emit;
  }
}

/** Open a source's model. Reading needs `nf learn` to have built it; writing creates it. */
export async function openModel(
  dir: string,
  readOnly: boolean,
): Promise<DatabaseSync> {
  const path = modelPath(dir);
  if (!existsSync(path)) {
    const name = basename(dir);
    if (readOnly)
      throw new UsageError(
        `no model for ${name} yet; nf learn ${name} builds it`,
      );
    ensureDir(dir);
  }
  const { DatabaseSync } = await loadSqlite();
  const db = new DatabaseSync(path, { readOnly, timeout: 30000 });
  if (!readOnly) db.exec(SCHEMA);
  return db;
}

/** The connection behind `nf sql <source>.model`: SQL over the model file, opened read-only. */
export async function modelConnection(src: Source): Promise<Connection> {
  const db = await openModel(src.dir, true);
  return {
    async query(sql, params) {
      try {
        const st = db.prepare(sql);
        st.setReturnArrays(true);
        const columns = st.columns().map((c) => c.name);
        const rows = st.all(
          ...(params as SQLInputValue[]),
        ) as unknown as unknown[][];
        return {
          columns,
          affected: () => null,
          batches: (async function* () {
            if (rows.length) yield rows;
          })(),
        };
      } catch (e) {
        throw new DbError((e as Error).message);
      }
    },
    close: async () => db.close(),
  };
}

export const meta = (db: DatabaseSync, key: string): string | undefined =>
  (
    db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as
      | { value: string }
      | undefined
  )?.value;
export const setMeta = (db: DatabaseSync, key: string, value: string) =>
  db
    .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
    .run(key, value);

export function putNode(db: DatabaseSync, n: Node): void {
  db.prepare(
    "INSERT OR REPLACE INTO nodes (id, kind, name, props) VALUES (?, ?, ?, ?)",
  ).run(n.id, n.kind, n.name, JSON.stringify(n.props));
}

export function putEdge(db: DatabaseSync, e: Edge): void {
  db.prepare(
    "INSERT OR REPLACE INTO edges (src, dst, kind, props) VALUES (?, ?, ?, ?)",
  ).run(e.src, e.dst, e.kind, JSON.stringify(e.props));
}

export function nodes(db: DatabaseSync, kind?: string): Node[] {
  const rows = (
    kind
      ? db.prepare("SELECT * FROM nodes WHERE kind = ? ORDER BY name").all(kind)
      : db.prepare("SELECT * FROM nodes ORDER BY name").all()
  ) as { id: string; kind: string; name: string; props: string }[];
  return rows.map((r) => ({ ...r, props: JSON.parse(r.props) }));
}

export function edges(db: DatabaseSync, kinds: string[]): Edge[] {
  const rows = db
    .prepare(
      `SELECT * FROM edges WHERE kind IN (${kinds.map(() => "?").join(",")}) ORDER BY src, dst`,
    )
    .all(...kinds) as {
    src: string;
    dst: string;
    kind: string;
    props: string;
  }[];
  return rows.map((r) => ({ ...r, props: JSON.parse(r.props) }));
}

export const JOIN_KINDS = ["references", "joins"];

/** An edge's props read in the other direction: its match fractions trade sides. */
const swapSides = (p: Props): Props => {
  const v = p.verified as Props | undefined;
  return v
    ? {
        ...p,
        verified: { ...v, src_match: v.dst_match, dst_match: v.src_match },
      }
    : p;
};

/** The cardinality of an edge read in the other direction: N:1 becomes 1:N. */
export const flip = (c: string) => c.split(":").reverse().join(":");

/** How an edge came to be, in a few words: "declared, used 3x, verified". */
export function provenance(p: Props): string {
  const out: string[] = [];
  const decl = p.declared as { columns?: number } | undefined;
  if (decl)
    out.push(
      decl.columns ? `declared, ${decl.columns}-column key` : "declared",
    );
  const obs = p.observed as { count: number } | undefined;
  if (obs) out.push(`used ${obs.count}x`);
  if (p.inferred) out.push("inferred");
  const v = p.verified as
    | { src_match?: number; dst_match?: number; error?: string }
    | undefined;
  if (v?.error) out.push(`not verified: ${v.error}`);
  else if (v)
    out.push(
      `verified: ${pct(v.src_match)} of left and ${pct(v.dst_match)} of right values match`,
    );
  return out.join(", ");
}

const pct = (f: unknown) =>
  typeof f === "number" ? `${Math.round(f * 100)}%` : "?";

/** A join-like edge as text: "orders.customer_id = customers.id  N:1  declared, used 2x". */
function joinLine(e: Edge, byId: Map<string, Node>): string {
  const kind = e.kind === "same_domain" ? "same values, " : "";
  return `${byId.get(e.src)?.name} = ${byId.get(e.dst)?.name}  ${e.props.cardinality ?? "?"}  ${kind}${provenance(e.props)}`;
}

/** The text of `nf about`: every table with its rows and joins, or one table in detail. */
export function about(
  db: DatabaseSync,
  source: string,
  table?: string,
): string {
  const all = nodes(db);
  const byId = new Map(all.map((n) => [n.id, n]));
  const tables = all.filter((n) => n.kind === "table");
  const joins = edges(db, [...JOIN_KINDS, "same_domain"]);
  const tableOf = (colId: string) =>
    byId.get(colId)?.props.tableId as string | undefined;
  const misnames = all.filter((n) => n.kind === "misname");
  const resolves = new Map<string, string[]>();
  for (const e of edges(db, ["resolves_to"]))
    resolves.set(e.src, [
      ...(resolves.get(e.src) ?? []),
      byId.get(e.dst)!.name,
    ]);
  const misnameLine = (m: Node) => {
    const real = resolves.get(m.id) ?? [];
    return m.props.kind === "ambiguous"
      ? `${m.name} is ambiguous${real.length ? `; it is ${real.join(" and ")}` : ""} (${m.props.count}x)`
      : `${m.name} does not exist${real.length ? `; ${real[0]} does` : ""} (${m.props.count}x)`;
  };
  const rows = (t: Node) =>
    t.props.rows === undefined
      ? ""
      : `${t.props.estimated ? "~" : ""}${t.props.rows}`;
  const out: string[] = [];

  if (!table) {
    out.push(
      `${source}: ${tables.length} tables, learned ${meta(db, "learned_at")}`,
    );
    out.push(
      table3(
        ["table", "rows", "joins to"],
        tables.map((t) => {
          const peers = new Set<string>();
          for (const e of joins) {
            if (e.kind === "same_domain") continue;
            const [a, b] = [tableOf(e.src), tableOf(e.dst)];
            if (a === t.id && b && b !== t.id) peers.add(byId.get(b)!.name);
            if (b === t.id && a && a !== t.id) peers.add(byId.get(a)!.name);
          }
          return [t.name, rows(t), [...peers].join(", ")];
        }),
      ),
    );
    const learned = joins.filter((e) => !e.props.declared);
    if (joins.length) out.push("joins:");
    for (const e of joins.filter((e) => e.props.declared))
      out.push(`  ${joinLine(e, byId)}`);
    for (const e of learned) out.push(`  ${joinLine(e, byId)}`);
    if (misnames.length) out.push("wrong names:");
    for (const m of misnames) out.push(`  ${misnameLine(m)}`);
  } else {
    const t = findTable(tables, table);
    const cols = edges(db, ["has_column"])
      .filter((e) => e.src === t.id)
      .map((e) => byId.get(e.dst)!)
      .sort((a, b) => Number(a.props.position) - Number(b.props.position));
    const values = edges(db, ["has_value"]);
    out.push(
      `${t.name}${t.props.type === "view" ? " (view)" : ""}  ${rows(t)} rows${(t.props.pk as string[] | undefined)?.length ? `  pk ${(t.props.pk as string[]).join(", ")}` : ""}`,
    );
    out.push(
      table3(
        ["column", "type", "profile"],
        cols.map((c) => {
          const p = c.props;
          const bits: string[] = [];
          if (!p.nullable) bits.push("not null");
          if (p.unique && !p.pk) bits.push("unique");
          if (typeof p.nulls === "number" && p.nulls > 0)
            bits.push(`nulls ${pct(p.nulls)}`);
          if (p.distinct !== undefined) bits.push(`distinct ${p.distinct}`);
          if (p.min !== undefined && p.min !== null)
            bits.push(`${p.min}..${p.max}`);
          const top = values
            .filter((e) => e.src === c.id)
            .map((e) => byId.get(e.dst)!.props)
            .sort((a, b) => Number(b.count) - Number(a.count))
            .map((v) => `${v.value} ${pct(v.fraction)}`);
          if (top.length) bits.push(`values: ${top.join(", ")}`);
          return [p.column as string, p.type as string, bits.join(", ")];
        }),
      ),
    );
    const mine = joins.filter(
      (e) => tableOf(e.src) === t.id || tableOf(e.dst) === t.id,
    );
    if (mine.length) out.push("joins:");
    for (const e of mine) out.push(`  ${joinLine(e, byId)}`);
    const wrong = misnames.filter(
      (m) =>
        m.props.table === t.name ||
        (resolves.get(m.id) ?? []).some(
          (r) => r === t.name || r.startsWith(`${t.name}.`),
        ),
    );
    if (wrong.length) out.push("wrong names:");
    for (const m of wrong) out.push(`  ${misnameLine(m)}`);
  }
  const pending = meta(db, "pending");
  if (pending) out.push(`(${pending})`);
  return `${out.join("\n")}\n`;
}

/** A table by its name in the model, with or without the schema, in any case. */
export function findTable(tables: Node[], name: string): Node {
  const want = name.toLowerCase();
  const t =
    tables.find((t) => t.name.toLowerCase() === want) ??
    tables.find((t) => t.name.toLowerCase().split(".").pop() === want);
  if (t) return t;
  const near = nearest(
    name,
    tables.map((t) => t.name),
  );
  throw new UsageError(
    `no table "${name}" in the model${near ? `; nearest is ${near}` : ""}`,
  );
}

export interface Hop {
  from: string;
  to: string;
  /** The join condition, as the agent would write it. */
  on: string;
  /** Cardinality in the direction travelled. */
  cardinality: string;
  provenance: string;
  /** Other known joins between the same two tables, which the path did not take. */
  others: string[];
}

/**
 * The shortest join path between two tables over references and joins edges, found by breadth-first search.
 * Among paths of the same length it prefers declared joins, then used ones, over inferred ones.
 */
export function path(db: DatabaseSync, from: string, to: string): Hop[] | null {
  const all = nodes(db);
  const byId = new Map(all.map((n) => [n.id, n]));
  const tables = all.filter((n) => n.kind === "table");
  const [a, b] = [findTable(tables, from), findTable(tables, to)];
  // Between the same two tables, a declared edge comes first, then a used one, then a verified one.
  const rank = (e: Edge) =>
    (e.props.declared ? 4 : 0) +
    (e.props.observed ? 2 : 0) +
    (e.props.verified ? 1 : 0);
  const joinEdges = edges(db, JOIN_KINDS).sort((x, y) => rank(y) - rank(x));
  const tableOf = (c: string) => byId.get(c)?.props.tableId as string;
  // Breadth-first search over the edges a test admits; the steps back from b to a, or null.
  const search = (admit: (e: Edge) => boolean) => {
    const adj = new Map<string, { to: string; e: Edge; fwd: boolean }[]>();
    for (const e of joinEdges.filter(admit)) {
      const [s, d] = [tableOf(e.src), tableOf(e.dst)];
      if (!s || !d || s === d) continue;
      adj.set(s, [...(adj.get(s) ?? []), { to: d, e, fwd: true }]);
      adj.set(d, [...(adj.get(d) ?? []), { to: s, e, fwd: false }]);
    }
    const prev = new Map<string, { from: string; e: Edge; fwd: boolean }>();
    const queue = [a.id];
    const seen = new Set([a.id]);
    while (queue.length) {
      const cur = queue.shift()!;
      if (cur === b.id) break;
      for (const step of adj.get(cur) ?? []) {
        if (seen.has(step.to)) continue;
        seen.add(step.to);
        prev.set(step.to, { from: cur, e: step.e, fwd: step.fwd });
        queue.push(step.to);
      }
    }
    return a.id === b.id || prev.has(b.id) ? prev : null;
  };
  const hopCount = (prev: Map<string, { from: string }>) => {
    let n = 0;
    for (let at = b.id; at !== a.id; at = prev.get(at)!.from) n++;
    return n;
  };
  // The shortest path over every known join, then, among paths that short, one through declared joins if there
  // is one, else through declared and used joins.
  const any = search(() => true);
  if (!any) return null;
  const shortest = hopCount(any);
  const prev =
    [
      (e: Edge) => Boolean(e.props.declared),
      (e: Edge) => Boolean(e.props.declared || e.props.observed),
    ]
      .map(search)
      .find((p) => p && hopCount(p) === shortest) ?? any;
  const hops: Hop[] = [];
  for (let at = b.id; at !== a.id; ) {
    const p = prev.get(at)!;
    const card = String(p.e.props.cardinality ?? "?");
    // A multi-column foreign key is one edge per column; the hop joins on all of them.
    const key = (
      p.e.props.declared as { constraint?: string; columns?: number }
    )?.columns
      ? joinEdges.filter(
          (x) =>
            (x.props.declared as { constraint?: string } | undefined)
              ?.constraint ===
              (p.e.props.declared as { constraint: string }).constraint &&
            byId.get(x.src)?.props.tableId === byId.get(p.e.src)?.props.tableId,
        )
      : [p.e];
    const on = key
      .map((x) => {
        const [n, f] = p.fwd ? [x.src, x.dst] : [x.dst, x.src];
        return `${byId.get(n)!.name} = ${byId.get(f)!.name}`;
      })
      .join(" AND ");
    hops.unshift({
      from: byId.get(p.from)!.name,
      to: byId.get(at)!.name,
      on,
      cardinality: p.fwd ? card : flip(card),
      provenance: provenance(p.fwd ? p.e.props : swapSides(p.e.props)),
      others: joinEdges
        .filter((x) => {
          const pair = [x.src, x.dst].map((c) => byId.get(c)?.props.tableId);
          return (
            !key.includes(x) &&
            pair.includes(p.from) &&
            pair.includes(at) &&
            pair[0] !== pair[1]
          );
        })
        .map((x) => `${byId.get(x.src)!.name} = ${byId.get(x.dst)!.name}`),
    });
    at = p.from;
  }
  return hops;
}

/** `nf path` as text: one line per hop, a warning where a hop fans out, and the FROM clause it amounts to. */
export function pathText(hops: Hop[] | null, from: string, to: string): string {
  if (!hops) return `no join path from ${from} to ${to} through known joins\n`;
  const lines = [
    `${hops[0]?.from ?? from} -> ${hops.at(-1)?.to ?? to}: ${hops.length} hop${hops.length === 1 ? "" : "s"}`,
  ];
  for (const h of hops) {
    const fans = /:N$|:M$/.test(h.cardinality);
    lines.push(
      `  ${h.on}  ${h.cardinality}  ${h.provenance}${fans ? `\n    fans out: one ${h.from} row can match many ${h.to} rows` : ""}`,
    );
    for (const o of h.others) lines.push(`    also joins on: ${o}`);
  }
  if (hops.length)
    lines.push(
      `FROM ${hops[0]!.from}${hops.map((h) => ` JOIN ${h.to} ON ${h.on}`).join("")}`,
    );
  return `${lines.join("\n")}\n`;
}

/** The candidate closest to a name by edit distance, if it is close enough to be the one meant. */
export function nearest(
  name: string,
  candidates: string[],
): string | undefined {
  const want = name.toLowerCase();
  let best: string | undefined;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const c of candidates) {
    const have = c.toLowerCase();
    let d = distance(want, have);
    // "customer" for "customer_id", or "id" for "order_id": one name inside the other is a strong hint.
    if (have.includes(want) || want.includes(have)) d = Math.min(d, 1.5);
    if (d < bestScore) [best, bestScore] = [c, d];
  }
  return bestScore <= Math.max(2, want.length / 2) ? best : undefined;
}

/** Levenshtein edit distance. */
export function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++)
      next[j] = Math.min(
        row[j]! + 1,
        next[j - 1]! + 1,
        row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    row = next;
  }
  return row[b.length]!;
}

// Aligned columns, two spaces apart, with no trailing spaces.
function table3(head: string[], rows: string[][]): string {
  const all = [head, ...rows];
  const w = head.map((_, i) =>
    Math.max(...all.map((r) => (r[i] ?? "").length)),
  );
  return all
    .map((r) =>
      r
        .map((v, i) => (i === r.length - 1 ? v : v.padEnd(w[i]!)))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}

/** `nf about --json`: the rows of the model's views, for every table or for one. */
export function aboutJson(db: DatabaseSync, table?: string): Props {
  const rows = (sql: string, ...p: string[]) => db.prepare(sql).all(...p);
  if (!table)
    return {
      tables: rows("SELECT * FROM tables ORDER BY table_name"),
      joins: rows("SELECT * FROM joins"),
      misnames: rows("SELECT * FROM misnames"),
    };
  const t = findTable(nodes(db, "table"), table).name;
  return {
    table: rows("SELECT * FROM tables WHERE table_name = ?", t)[0],
    columns: rows("SELECT * FROM columns WHERE table_name = ?", t),
    top_values: rows("SELECT * FROM top_values WHERE table_name = ?", t),
    joins: rows(
      "SELECT * FROM joins WHERE from_table = ? OR to_table = ?",
      t,
      t,
    ),
    misnames: rows(
      "SELECT * FROM misnames WHERE wrong_name LIKE ? OR nearest LIKE ?",
      `${t}.%`,
      `${t}.%`,
    ),
  };
}
