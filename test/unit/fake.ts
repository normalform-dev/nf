// A fake adapter for the runtime's unit tests. It answers from a list of rules, records every
// statement it was sent, and can be told to fail, to be slow, or to be an unsafe identity.
import type { Adapter, Column, DialectCard, ExecuteResult, Identity } from "../../spec/adapter.js";
import { DbError } from "../../src/runtime/errors.js";
import { render } from "../../src/runtime/render.js";
import type { RunOptions } from "../../src/runtime/run.js";

export interface Rule {
  match: RegExp;
  rows?: Record<string, unknown>[];
  columns?: Column[];
  error?: { code: "UNKNOWN_COLUMN" | "UNKNOWN_TABLE" | "SYNTAX" | "READ_ONLY" | "DENIED" | "TYPE" | "TIMEOUT" | "OTHER"; message: string; sqlstate?: string };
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
  features: { describe: true, describeExpressionTypes: true, exactDecimal: true, rowEstimate: true, returning: true, readOnly: "transaction", concurrentStatements: true },
  guard: { sideEffectRoutines: [], sessionStatements: [] },
  notes: [],
});

const columnsOf = (rows: Record<string, unknown>[]): Column[] =>
  Object.keys(rows[0] ?? {}).map((name) => ({ name, type: typeof rows[0]![name] === "number" ? "integer" : "text", nativeType: null }));

export function fakeAdapter(name: string, rules: Rule[], opts: { identity?: Partial<Identity>; writer?: boolean; card?: Partial<DialectCard> } = {}): Fake {
  const sent: string[] = [];
  const answered = new Map<Rule, number>();
  const find = (text: string) => {
    const rule = rules.find((r) => r.match.test(text));
    if (!rule) throw new DbError({ code: "UNKNOWN_TABLE", message: `fake: no rule for ${text}` });
    return rule;
  };
  const answer = async (text: string, maxRows: number): Promise<ExecuteResult> => {
    sent.push(text);
    const rule = find(text);
    if (rule.delayMs) await new Promise((r) => setTimeout(r, rule.delayMs));
    const n = (answered.get(rule) ?? 0) + 1;
    answered.set(rule, n);
    if (rule.error && n > (rule.errorAfter ?? 0)) throw new DbError(rule.error);
    const rows = rule.rows ?? [];
    return { rows: rows.slice(0, maxRows), columns: rule.columns ?? columnsOf(rows), truncated: rows.length > maxRows, affectedRows: rows.length };
  };
  const fake: Fake = {
    name,
    card: { ...card(opts.writer ?? false), ...opts.card },
    identity: { user: "reader", safe: true, canWrite: false, reasons: [], ...opts.identity },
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
      tables: async () => [{ schema: "public", name: "orders", kind: "table", rows: 3 }],
      columns: async () => [
        { schema: "public", table: "orders", name: "id", position: 1, type: "integer", nativeType: "integer", scale: null, nullable: false, default: null, primaryKey: true },
        { schema: "public", table: "orders", name: "order_date", position: 2, type: "date", nativeType: "date", scale: null, nullable: false, default: null, primaryKey: false },
      ],
      keys: async () => [{ schema: "public", table: "orders", kind: "primary", name: "orders_pkey", columns: ["id"], references: null }],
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
    const tx = { execute: async (text: string) => (/^(SAVEPOINT|ROLLBACK TO SAVEPOINT|RELEASE SAVEPOINT)\b/.test(text) ? (sent.push(text), { rows: [], columns: [], truncated: false }) : answer(text, 1_000_000)) };
    fake.transaction = async (fn) => fn(tx);
  }
  return fake;
}

/** A script with a meta, when it has none: every script must export one. */
export const withMeta = (script: string) => (/export const meta\b/.test(script) ? script : `export const meta = { name: "test", description: "a unit test" };\n${script}`);

/** Run options with one fake source, no journal and no progress. */
export function opts(script: string, adapter: Fake | Fake[], extra: Partial<RunOptions> = {}): RunOptions {
  const list = Array.isArray(adapter) ? adapter : [adapter];
  return {
    script: withMeta(script),
    sources: Object.fromEntries(list.map((a) => [a.name, { connect: async () => a }])),
    runsDir: null,
    progress: () => {},
    ...extra,
  };
}

export { render };
