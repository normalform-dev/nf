// A fake adapter for the runtime's unit tests. It answers from a list of rules, records every
// statement it was sent, and can be told to fail, to be slow, or to be an unsafe identity. In shop mode
// it answers from the seeded shop in an in-memory SQLite database instead, at level 3, so that the
// conformance suite can run against it; a rule still wins over the database there.
import { randomUUID } from "node:crypto";
import { DatabaseSync, type StatementSync } from "node:sqlite";
// @ts-expect-error: a plain JavaScript module without types
import { DDL, generate } from "../../examples/seed.mjs";
import {
  type DriverColumn,
  type DriverRow,
  defineAdapter,
  portableType,
} from "../../packages/adapter-kit/src/index.js";
import type {
  Adapter,
  CatalogColumn,
  CatalogKey,
  Column,
  DialectCard,
  ExecuteResult,
  Identity,
} from "../../spec/adapter.js";
import { DbError } from "../../src/runtime/errors.js";
import { render } from "../../src/runtime/render.js";
import type { RunOptions } from "../../src/runtime/run.js";

export interface Rule {
  match: RegExp;
  rows?: Record<string, unknown>[];
  columns?: Column[];
  error?: {
    code:
      | "UNKNOWN_COLUMN"
      | "UNKNOWN_TABLE"
      | "SYNTAX"
      | "READ_ONLY"
      | "DENIED"
      | "TYPE"
      | "TIMEOUT"
      | "OTHER";
    message: string;
    sqlstate?: string;
  };
  delayMs?: number;
  estimate?: number;
  /** Answer this many matching statements first, and fail with `error` only from then on. */
  errorAfter?: number;
}

export interface Fake extends Adapter {
  sent: string[];
  closed: boolean;
  /** Calls of cancel() with no call id: a halt of the whole run. */
  cancelled: number;
  /** The call ids given to cancel(callId), in order. */
  cancelledCalls: string[];
  /** The call id each execute was given, in order. */
  callIds: (string | undefined)[];
}

const card = (writer: boolean): DialectCard => ({
  contract: "1.0",
  engine: "fake",
  version: "1",
  level: writer ? 3 : 2,
  parameters: { style: "numbered" },
  identifiers: { quote: '"', unquotedFold: "lower" },
  limit: "limit",
  catalog: "none",
  features: {
    describe: true,
    describeExpressionTypes: true,
    exactDecimal: true,
    rowEstimate: true,
    returning: true,
    readOnly: "transaction",
    concurrentStatements: true,
  },
  guard: { sideEffectRoutines: [], sessionStatements: [] },
  notes: [],
});

const columnsOf = (rows: Record<string, unknown>[]): Column[] =>
  Object.keys(rows[0] ?? {}).map((name) => ({
    name,
    type: typeof rows[0]![name] === "number" ? "integer" : "text",
    nativeType: null,
  }));

export function fakeAdapter(
  name: string,
  rules: Rule[],
  opts: {
    identity?: Partial<Identity>;
    writer?: boolean;
    card?: Partial<DialectCard>;
    shop?: ShopDatabase;
  } = {},
): Fake {
  if (opts.shop) return shopAdapter(name, rules, opts.shop, opts);
  const sent: string[] = [];
  const answered = new Map<Rule, number>();
  const find = (text: string) => {
    const rule = rules.find((r) => r.match.test(text));
    if (!rule)
      throw new DbError({
        code: "UNKNOWN_TABLE",
        message: `fake: no rule for ${text}`,
      });
    return rule;
  };
  const answer = async (
    text: string,
    maxRows: number,
  ): Promise<ExecuteResult> => {
    sent.push(text);
    const rule = find(text);
    if (rule.delayMs) await new Promise((r) => setTimeout(r, rule.delayMs));
    const n = (answered.get(rule) ?? 0) + 1;
    answered.set(rule, n);
    if (rule.error && n > (rule.errorAfter ?? 0)) throw new DbError(rule.error);
    const rows = rule.rows ?? [];
    return {
      rows: rows.slice(0, maxRows),
      columns: rule.columns ?? columnsOf(rows),
      truncated: rows.length > maxRows,
      affectedRows: rows.length,
    };
  };
  const fake: Fake = {
    name,
    card: { ...card(opts.writer ?? false), ...opts.card },
    identity: {
      user: "reader",
      safe: true,
      canWrite: false,
      reasons: [],
      ...opts.identity,
    },
    fragments: {
      bucket: (unit, expr) => `bucket_${unit}(${expr})`,
      decimal: (expr, scale) => `dec(${expr}, ${scale})`,
    },
    sent,
    closed: false,
    cancelled: 0,
    cancelledCalls: [],
    callIds: [],
    async describe(text) {
      sent.push(`describe ${text}`);
      const rule = find(text);
      if (rule.error) throw new DbError(rule.error);
      return rule.columns ?? columnsOf(rule.rows ?? []);
    },
    execute: (text, _params, o) => {
      fake.callIds.push(o.callId);
      return answer(text, o.maxRows);
    },
    async explain(text) {
      sent.push(`explain ${text}`);
      return { estimatedRows: find(text).estimate ?? null, plan: "{}" };
    },
    catalog: {
      schemas: async () => [{ schema: "public", default: true }],
      tables: async () => [
        { schema: "public", name: "orders", kind: "table", rows: 3 },
      ],
      columns: async () => [
        {
          schema: "public",
          table: "orders",
          name: "id",
          position: 1,
          type: "integer",
          nativeType: "integer",
          scale: null,
          nullable: false,
          default: null,
          primaryKey: true,
        },
        {
          schema: "public",
          table: "orders",
          name: "order_date",
          position: 2,
          type: "date",
          nativeType: "date",
          scale: null,
          nullable: false,
          default: null,
          primaryKey: false,
        },
      ],
      keys: async () => [
        {
          schema: "public",
          table: "orders",
          kind: "primary",
          name: "orders_pkey",
          columns: ["id"],
          references: null,
        },
      ],
    },
    async cancel(callId?: string) {
      if (callId === undefined) fake.cancelled++;
      else fake.cancelledCalls.push(callId);
    },
    async close() {
      fake.closed = true;
    },
  };
  if (opts.writer) {
    Object.assign(fake, { writerUser: "writer" });
    // Savepoints are recorded and answered with nothing: the fake keeps no data to roll back.
    const tx = {
      execute: async (text: string) => {
        if (
          !/^(SAVEPOINT|ROLLBACK TO SAVEPOINT|RELEASE SAVEPOINT)\b/.test(text)
        )
          return answer(text, 1_000_000);
        sent.push(text);
        return { rows: [], columns: [], truncated: false };
      },
    };
    fake.transaction = async (fn) => fn(tx);
  }
  return fake;
}

/** A script with a meta, when it has none: every script must export one. */
export const withMeta = (script: string) =>
  /export const meta\b/.test(script)
    ? script
    : `export const meta = { name: "test", description: "a unit test" };\n${script}`;

/** Run options with one fake source, no journal and no progress. */
export function opts(
  script: string,
  adapter: Fake | Fake[],
  extra: Partial<RunOptions> = {},
): RunOptions {
  const list = Array.isArray(adapter) ? adapter : [adapter];
  return {
    script: withMeta(script),
    sources: Object.fromEntries(
      list.map((a) => [a.name, { connect: async () => a }]),
    ),
    runsDir: null,
    progress: () => {},
    ...extra,
  };
}

export { render };

// ------------------------------------------------------------------ shop mode

/** The seeded shop in a shared in-memory SQLite database. It lives until close(), across every adapter that opens it. */
export interface ShopDatabase {
  uri: string;
  close(): void;
}

/** Create the shop's four tables with the rows of examples/seed.mjs. */
export function shopDatabase(): ShopDatabase {
  const uri = `file:nf-fake-shop-${randomUUID()}?mode=memory&cache=shared`;
  const db = new DatabaseSync(uri);
  db.exec("BEGIN");
  for (const d of DDL as string[]) db.exec(d);
  for (const [table, rows] of Object.entries(
    generate() as Record<string, (string | number)[][]>,
  )) {
    const insert = db.prepare(
      `INSERT INTO ${table} VALUES (${rows[0]!.map(() => "?").join(", ")})`,
    );
    for (const row of rows) insert.run(...row);
  }
  db.exec("COMMIT");
  return { uri, close: () => db.close() };
}

const shopCard = (): DialectCard => ({
  ...card(true),
  engine: "fake-sqlite",
  parameters: { style: "question" },
  identifiers: { quote: '"', unquotedFold: "none" },
  catalog: "sqlite_master",
  features: {
    describe: true,
    describeExpressionTypes: false,
    exactDecimal: false,
    rowEstimate: false,
    returning: true,
    readOnly: "connection",
    concurrentStatements: false,
  },
  guard: {
    sideEffectRoutines: ["load_extension"],
    sessionStatements: ["PRAGMA", "ATTACH"],
  },
});

/** SQLite's errors carry a result code and a message, not a SQLSTATE. */
function sqliteError(e: unknown) {
  const o = e as { code?: string; errcode?: number; message?: string };
  if (o?.code !== "ERR_SQLITE_ERROR") return undefined;
  const m = String(o.message);
  const code =
    (Number(o.errcode) & 0xff) === 8
      ? "READ_ONLY"
      : /no such column/.test(m)
        ? "UNKNOWN_COLUMN"
        : /no such table/.test(m)
          ? "UNKNOWN_TABLE"
          : /syntax error|incomplete input/.test(m)
            ? "SYNTAX"
            : "OTHER";
  return { code, message: m } as const;
}

/**
 * A fake of level 3 over the shop. Reads go through a connection with query_only on, so the engine refuses a
 * write; transactions go through a second connection. A matching rule answers instead of the database, and
 * honours the deadline and cancel: SQLite runs a statement synchronously, so the conformance suite's slow
 * statement must be a rule. SQLite has neither `RETURNING t.*` nor `FOR UPDATE`, so the write path rewrites
 * the first and drops the second, which the bridge adds to the statements of propose and apply.
 */
function shopAdapter(
  name: string,
  rules: Rule[],
  shop: ShopDatabase,
  opts: { identity?: Partial<Identity>; card?: Partial<DialectCard> },
): Fake {
  const reader = new DatabaseSync(shop.uri);
  reader.exec("PRAGMA query_only = ON");
  const writer = new DatabaseSync(shop.uri);
  const sent: string[] = [];
  const prepare = (db: DatabaseSync, text: string) => {
    const stmt = db.prepare(text);
    stmt.setReadBigInts(true);
    stmt.setReturnArrays(true);
    return stmt;
  };
  const columnsOf = (stmt: StatementSync): DriverColumn[] =>
    stmt.columns().map((c) => ({ name: c.name, nativeType: c.type }));
  const all = (text: string, params: (string | number)[] = []) =>
    reader.prepare(text).all(...params) as Record<
      string,
      string | number | null
    >[];
  const primaryKey = (table: string) =>
    all("SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk", [
      table,
    ]).map((r) => String(r.name));
  const tableOf = (table: string) =>
    table.startsWith("main.") ? table.slice(5) : table;
  const delay = (ms: number, signal: AbortSignal) =>
    new Promise<void>((ok, no) => {
      const timer = setTimeout(ok, ms);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          no(new DbError({ code: "TIMEOUT", message: "fake: cancelled" }));
        },
        { once: true },
      );
    });

  const adapter = defineAdapter({
    name,
    card: { ...shopCard(), ...opts.card },
    identity: {
      user: "reader",
      safe: true,
      canWrite: false,
      reasons: [],
      ...opts.identity,
    },
    writerUser: "writer",
    fragments: {
      bucket: (unit, expr) =>
        `strftime('${{ year: "%Y", month: "%Y-%m", day: "%Y-%m-%d" }[unit]}', ${expr})`,
      decimal: (expr, scale) => `printf('%.${scale}f', ${expr})`,
    },
    async execute(text, params, { maxRows, signal }) {
      sent.push(text);
      const rule = rules.find((r) => r.match.test(text));
      if (rule) {
        if (rule.delayMs) await delay(rule.delayMs, signal);
        if (rule.error) throw new DbError(rule.error);
        return {
          rows: rule.rows ?? [],
          ...(rule.columns ? { columns: rule.columns } : {}),
        };
      }
      const stmt = prepare(reader, text);
      // Read the rows here, so that no statement is left open on the shared database when a write follows.
      const rows: DriverRow[] = [];
      for (const row of stmt.iterate(...(params as (string | number)[])))
        if (rows.push(row as unknown as unknown[]) > maxRows) break;
      return { columns: columnsOf(stmt), rows };
    },
    describe(text) {
      sent.push(`describe ${text}`);
      return columnsOf(prepare(reader, text));
    },
    async explain(text, params) {
      sent.push(`explain ${text}`);
      return {
        estimatedRows: null,
        plan: all(`EXPLAIN QUERY PLAN ${text}`, params as (string | number)[])
          .map((r) => String(r.detail))
          .join("\n"),
      };
    },
    cancel(callId) {
      if (callId === undefined) fake.cancelled++;
      else fake.cancelledCalls.push(callId);
    },
    catalog: {
      schemas: async () => [{ schema: "main", default: true }],
      tables: async () =>
        all(
          "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
        ).map((r) => ({
          schema: "main",
          name: String(r.name),
          kind: "table" as const,
          rows: null,
        })),
      async columns(table) {
        const t = tableOf(table);
        const pk = new Set(primaryKey(t));
        return all(
          'SELECT cid, name, type, "notnull" AS nn, dflt_value FROM pragma_table_info(?) ORDER BY cid',
          [t],
        ).map((r): CatalogColumn => {
          const p = portableType(String(r.type));
          return {
            schema: "main",
            table: t,
            name: String(r.name),
            position: Number(r.cid) + 1,
            type: p.type,
            nativeType: String(r.type),
            scale: p.scale ?? null,
            nullable: !r.nn,
            default: r.dflt_value === null ? null : String(r.dflt_value),
            primaryKey: pk.has(String(r.name)),
          };
        });
      },
      async keys(table) {
        const t = tableOf(table);
        const keys: CatalogKey[] = [
          {
            schema: "main",
            table: t,
            kind: "primary",
            name: null,
            columns: primaryKey(t),
            references: null,
          },
        ];
        for (const r of all(
          'SELECT "table" AS ref, "from" AS col, "to" AS refcol FROM pragma_foreign_key_list(?) ORDER BY id, seq',
          [t],
        ))
          keys.push({
            schema: "main",
            table: t,
            kind: "foreign",
            name: null,
            columns: [String(r.col)],
            references: {
              schema: "main",
              table: String(r.ref),
              columns: [String(r.refcol)],
            },
          });
        return keys;
      },
    },
    async transaction(fn, { commit }) {
      writer.exec("BEGIN");
      try {
        const out = await fn({
          execute(text, params) {
            sent.push(text);
            const stmt = prepare(
              writer,
              text
                .replace(/\bRETURNING\s+[^\s,]+\.\*\s*$/i, "RETURNING *")
                .replace(/\s+FOR\s+UPDATE\s*$/i, ""),
            );
            const columns = columnsOf(stmt);
            if (columns.length)
              return {
                columns,
                rows: stmt.all(
                  ...(params as (string | number)[]),
                ) as unknown as unknown[][],
              };
            return {
              rows: [],
              affectedRows: Number(
                stmt.run(...(params as (string | number)[])).changes,
              ),
            };
          },
        });
        writer.exec(commit ? "COMMIT" : "ROLLBACK");
        return out;
      } catch (e) {
        writer.exec("ROLLBACK");
        throw e;
      }
    },
    mapError: sqliteError,
    close() {
      reader.close();
      writer.close();
      fake.closed = true;
    },
  });
  const fake: Fake = Object.assign(adapter, {
    sent,
    closed: false,
    cancelled: 0,
    cancelledCalls: [] as string[],
    callIds: [] as (string | undefined)[],
  });
  const execute = adapter.execute;
  fake.execute = (text, params, o) => {
    fake.callIds.push(o.callId);
    return execute(text, params, o);
  };
  return fake;
}
