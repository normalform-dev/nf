// @normalform/adapter-kit: the adapter contract, and defineAdapter, which turns a few driver functions into a
// Normal Form adapter. A connector supplies at least a function that runs a statement; the kit supplies the
// row limit, the deadline, the common error codes, the wire forms of values, type inference and a catalog
// read from INFORMATION_SCHEMA. Nothing in this package comes from the runtime.
import type {
  Adapter,
  AdapterError,
  CatalogColumn,
  CatalogKey,
  CatalogSchema,
  CatalogTable,
  Column,
  DialectCard,
  ErrorCode,
  ExecuteOptions,
  ExecuteResult,
  Identity,
  PortableType,
  Transaction,
} from "./contract.js";

export type * from "./contract.js";

/** The adapter contract version this kit implements. Put it in the card's `contract`. */
export const CONTRACT_VERSION = "1.0";

/** A column as the driver reports it. Leave out `type` and `nativeType` when the driver gives neither. */
export interface DriverColumn {
  name: string;
  /** The portable type, when the connector knows it. */
  type?: PortableType;
  /** The engine's type name. When `type` is absent, the kit maps a common SQL type name, such as DECIMAL(12,2), to a portable type. */
  nativeType?: string | null;
  /** Digits after the point, for a decimal. Read from the native type name when absent. */
  scale?: number;
}

/** A row, either as an array in the order of `columns` or as an object keyed by column name. */
export type DriverRow = unknown[] | Record<string, unknown>;

/** What a connector's `execute` returns. */
export interface DriverResult {
  /** The result's columns. Required when rows are arrays; otherwise the kit takes the names from the first row. */
  columns?: DriverColumn[];
  /**
   * The rows. An array, or better an iterator or async iterator that reads from the driver as it goes: the
   * kit stops after maxRows + 1 rows and closes the iterator, which is how a cut-off result stays cheap.
   */
  rows: Iterable<DriverRow> | AsyncIterable<DriverRow>;
  /** Rows an INSERT, UPDATE or DELETE touched, when the engine reports it. */
  affectedRows?: number;
}

/** The options the kit passes to a connector's `execute`. */
export interface DriverExecuteOptions extends ExecuteOptions {
  /** The runtime's call id, or one the kit made for a call that came without one. `cancel` receives the same id. */
  callId: string;
  /** Aborted when the statement reaches its deadline or is cancelled. Pass it to a driver that takes one, such as fetch. */
  signal: AbortSignal;
}

export interface DriverTransaction {
  execute(
    text: string,
    params: unknown[],
  ): Promise<DriverResult> | DriverResult;
}

/** What a connector gives defineAdapter. Only `name`, `card` and `execute` are required. */
export interface AdapterDefinition {
  /** The source name, which `connect` receives as `options.name`. */
  name: string;
  card: DialectCard;
  /**
   * Who the connector signed on as, and what it may do. Required at level 2 and 3. A level 1 connector may leave
   * it out: the kit then reports an identity that may only read, with the user "unknown", which nothing has
   * checked, so nf runs such a source only when it sets `readOnlyAccount: true` to confirm it.
   */
  identity?: Identity;
  /** The user the write path signs on as, for a level 3 connector. */
  writerUser?: string;
  /**
   * The engine's SQL for `sql.bucket` and `sql.decimal`. The defaults are standard SQL:
   * `SUBSTRING(CAST(expr AS VARCHAR(10)) FROM 1 FOR n)` and `CAST(expr AS DECIMAL(38, scale))`.
   */
  fragments?: Partial<Adapter["fragments"]>;
  /** The schema that unqualified names mean, used by the INFORMATION_SCHEMA catalog. */
  defaultSchema?: string;
  /** Run one statement on the read path. The only function a connector must supply; it reaches level 1. */
  execute(
    text: string,
    params: unknown[],
    options: DriverExecuteOptions,
  ): Promise<DriverResult> | DriverResult;
  /** The columns of a statement without running it. Needed for level 2. */
  describe?(text: string): Promise<DriverColumn[]> | DriverColumn[];
  /** The optimizer's estimate. Needed for level 2. Without it, explain() returns a null estimate. */
  explain?(
    text: string,
    params: unknown[],
  ): Promise<{ estimatedRows: number | null; plan: string }>;
  /** Stop the statement of one call, or every statement with no argument. Needed for level 2. */
  cancel?(callId?: string): Promise<void> | void;
  /** The catalog. Without it the kit reads INFORMATION_SCHEMA through `execute`. */
  catalog?: Adapter["catalog"];
  /** The write path. Needed for level 3. Commit only when `commit` is true and `fn` resolves. */
  transaction?<T>(
    fn: (tx: DriverTransaction) => Promise<T>,
    options: { commit: boolean; timeoutMs: number },
  ): Promise<T>;
  extensions?: Adapter["extensions"];
  /**
   * Map a driver error to the common shape, for an engine whose errors carry no SQLSTATE. Return undefined to
   * leave it to the kit, which reads `sqlstate`, or a five-character `code`, and maps it by class.
   */
  mapError?(e: unknown): Partial<AdapterError> | undefined;
  close?(): Promise<void> | void;
}

const ERROR_CODES = new Set<ErrorCode>([
  "UNKNOWN_COLUMN",
  "UNKNOWN_TABLE",
  "SYNTAX",
  "READ_ONLY",
  "DENIED",
  "TYPE",
  "TIMEOUT",
  "SIGN_ON_FAILED",
  "OTHER",
]);

/** An error in the common shape. Throw one from a connector to choose the code yourself. */
export class AdapterFailure extends Error implements AdapterError {
  code: ErrorCode;
  sqlstate?: string;
  position?: number;
  candidates?: string[];
  constructor(e: AdapterError) {
    super(e.message);
    this.name = "AdapterFailure";
    this.code = e.code;
    if (e.sqlstate) this.sqlstate = e.sqlstate;
    if (e.position !== undefined) this.position = e.position;
    if (e.candidates) this.candidates = e.candidates;
  }
}

const EXACT: Record<string, ErrorCode> = {
  "42703": "UNKNOWN_COLUMN",
  "42S22": "UNKNOWN_COLUMN",
  "42P01": "UNKNOWN_TABLE",
  "42S02": "UNKNOWN_TABLE",
  "42704": "UNKNOWN_TABLE",
  "42601": "SYNTAX",
  "42501": "DENIED",
  "25006": "READ_ONLY",
  "57014": "TIMEOUT",
  HYT00: "TIMEOUT",
  "42804": "TYPE",
  "42846": "TYPE",
  "42883": "TYPE",
};
const CLASSES: Record<string, ErrorCode> = {
  "22": "TYPE",
  "28": "DENIED",
  "42": "SYNTAX",
};

/** The common code of a SQLSTATE: a few exact states first, then the class (22 data, 28 authorization, 42 syntax or access rule). */
export function codeOfSqlstate(state: string): ErrorCode {
  return EXACT[state] ?? CLASSES[state.slice(0, 2)] ?? "OTHER";
}

/** Any error, in the common shape. An error already in that shape keeps its code. */
export function toAdapterFailure(
  e: unknown,
  mapError?: (e: unknown) => Partial<AdapterError> | undefined,
): AdapterFailure {
  if (e instanceof AdapterFailure) return e;
  const o = (e && typeof e === "object" ? e : {}) as Record<string, unknown>;
  const message = typeof o.message === "string" ? o.message : String(e);
  if (typeof o.code === "string" && ERROR_CODES.has(o.code as ErrorCode))
    return new AdapterFailure({
      ...(o as object),
      code: o.code as ErrorCode,
      message,
    } as AdapterError);
  const mapped = mapError?.(e);
  if (mapped)
    return new AdapterFailure({
      ...mapped,
      code: mapped.code ?? "OTHER",
      message: mapped.message ?? message,
    });
  const state =
    typeof o.sqlstate === "string"
      ? o.sqlstate
      : typeof o.code === "string" && /^[0-9A-Z]{5}$/.test(o.code)
        ? o.code
        : undefined;
  const position =
    typeof o.position === "number"
      ? o.position
      : typeof o.position === "string" && /^\d+$/.test(o.position)
        ? Number(o.position)
        : undefined;
  return new AdapterFailure({
    code: state ? codeOfSqlstate(state) : "OTHER",
    message,
    ...(state ? { sqlstate: state } : {}),
    ...(position ? { position } : {}),
  });
}

/**
 * The portable type of a common SQL type name, and its scale when the name gives one. A name the kit does not
 * know is "unknown".
 */
export function portableType(nativeType: string): {
  type: PortableType;
  scale?: number;
} {
  const t = nativeType.trim().toUpperCase();
  const args = /\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\)/.exec(t);
  if (/^(INTERVAL|TIME)\b(?!STAMP)/.test(t)) return { type: "unknown" };
  if (/TIMESTAMP|DATETIME/.test(t)) return { type: "timestamp" };
  if (/^DATE\b/.test(t)) return { type: "date" };
  if (
    /^(TINY|SMALL|MEDIUM|BIG)?INT(EGER|\d+)?\b|^(SMALL|BIG)?SERIAL\d*\b/.test(t)
  )
    return { type: "integer" };
  if (/^(DEC|DECIMAL|NUMERIC|NUMBER|MONEY|SMALLMONEY)\b/.test(t))
    return args
      ? { type: "decimal", scale: Number(args[2] ?? 0) }
      : { type: "decimal" };
  if (/^(REAL|FLOAT\d*|DOUBLE|BINARY_FLOAT|BINARY_DOUBLE)\b/.test(t))
    return { type: "float" };
  if (/^(BOOL|BOOLEAN)\b/.test(t)) return { type: "boolean" };
  if (/^JSONB?\b/.test(t)) return { type: "json" };
  if (/BLOB|BINARY|^BYTEA\b|^RAW\b|^IMAGE\b/.test(t)) return { type: "bytes" };
  if (/CHAR|TEXT|CLOB|STRING|GRAPHIC|^UUID\b|^NAME\b/.test(t))
    return { type: "text" };
  return { type: "unknown" };
}

/** The portable type a value suggests, for a column whose driver gave no type. */
export function typeOfValue(v: unknown): PortableType {
  if (typeof v === "bigint") return "integer";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "float";
  if (typeof v === "string") return "text";
  if (typeof v === "boolean") return "boolean";
  if (v instanceof Date) return "timestamp";
  if (v instanceof Uint8Array) return "bytes";
  if (Array.isArray(v)) return "unknown";
  if (v && typeof v === "object") return "json";
  return "unknown";
}

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const base64 = (v: Uint8Array) =>
  Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString("base64");
const intWire = (b: bigint) =>
  b <= MAX_SAFE && b >= -MAX_SAFE ? Number(b) : b.toString();

/** A value of no known type, in a form JSON can hold: no bigint, no bytes, no Date, no NaN. */
function plainWire(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === "bigint") return intWire(v);
  if (typeof v === "number") return Number.isFinite(v) ? v : String(v);
  if (v instanceof Uint8Array) return base64(v);
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return v.map(plainWire);
  if (typeof v === "object")
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [k, plainWire(x)]),
    );
  return v;
}

/** The wire value of a value in a column of this type (see PortableType in the contract). */
export function toWire(
  v: unknown,
  col: Pick<Column, "type" | "scale">,
): unknown {
  if (v === null || v === undefined) return null;
  switch (col.type) {
    case "integer":
      if (typeof v === "bigint") return intWire(v);
      if (typeof v === "string" && /^-?\d+$/.test(v)) return intWire(BigInt(v));
      // A whole number past 2^53 - 1 is no longer exact as a number, so it travels as a string, as the contract says.
      if (
        typeof v === "number" &&
        Number.isInteger(v) &&
        !Number.isSafeInteger(v)
      )
        return BigInt(v).toString();
      return plainWire(v);
    case "decimal":
      if (typeof v === "number" && Number.isFinite(v))
        return col.scale !== undefined ? v.toFixed(col.scale) : String(v);
      if (typeof v === "bigint")
        return col.scale ? `${v}.${"0".repeat(col.scale)}` : String(v);
      return typeof v === "string" ? v : plainWire(v);
    case "float":
      if (typeof v === "number") return Number.isFinite(v) ? v : String(v);
      if (typeof v === "bigint") return Number(v);
      if (
        typeof v === "string" &&
        /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(v)
      )
        return Number(v);
      return plainWire(v);
    case "text":
      return typeof v === "string"
        ? v
        : typeof v === "object"
          ? JSON.stringify(plainWire(v))
          : String(v);
    case "boolean":
      if (typeof v === "boolean") return v;
      if (typeof v === "number") return v !== 0;
      if (typeof v === "bigint") return v !== 0n;
      if (typeof v === "string" && /^(t|true|1|y|yes)$/i.test(v)) return true;
      if (typeof v === "string" && /^(f|false|0|n|no)$/i.test(v)) return false;
      return plainWire(v);
    case "date":
      return v instanceof Date ? v.toISOString().slice(0, 10) : plainWire(v);
    case "timestamp":
      return plainWire(v);
    case "json":
      if (typeof v === "string") {
        try {
          return JSON.parse(v);
        } catch {
          return v;
        }
      }
      return plainWire(v);
    case "bytes":
      return v instanceof Uint8Array ? base64(v) : plainWire(v);
    default:
      return plainWire(v);
  }
}

/** A driver column with its portable type, or undefined when the driver gave nothing to go on. */
function typed(d: DriverColumn | undefined, name: string): Column | undefined {
  if (d?.type)
    return {
      name,
      type: d.type,
      nativeType: d.nativeType ?? null,
      ...(d.scale !== undefined ? { scale: d.scale } : {}),
    };
  if (d?.nativeType) {
    const p = portableType(d.nativeType);
    const scale = d.scale ?? p.scale;
    if (p.type !== "unknown")
      return {
        name,
        type: p.type,
        nativeType: d.nativeType,
        ...(p.type === "decimal" && scale !== undefined ? { scale } : {}),
      };
  }
  return undefined;
}

const isAsync = (x: object): x is AsyncIterable<DriverRow> =>
  Symbol.asyncIterator in x;

/** Read at most maxRows + 1 rows, then give them in the contract's shape. `check` runs before each row. */
async function collect(
  result: DriverResult,
  maxRows: number,
  check: () => void,
): Promise<ExecuteResult> {
  if (
    !result ||
    typeof result !== "object" ||
    !result.rows ||
    typeof result.rows !== "object"
  )
    throw new AdapterFailure({
      code: "OTHER",
      message:
        "the connector's execute returned no rows: it must return { columns?, rows }",
    });
  const given = result.columns;
  if (given) {
    const seen = new Set<string>();
    for (const c of given) {
      if (seen.has(c.name))
        throw new AdapterFailure({
          code: "OTHER",
          message: `the result has more than one column named ${c.name}: give each column a distinct alias (expr AS name)`,
        });
      seen.add(c.name);
    }
  }
  const limit = maxRows + 1;
  const raw: DriverRow[] = [];
  check();
  if (Array.isArray(result.rows))
    raw.push(...(result.rows as DriverRow[]).slice(0, limit));
  else if (isAsync(result.rows)) {
    for await (const row of result.rows) {
      check();
      raw.push(row);
      if (raw.length >= limit) break;
    }
  } else {
    for (const row of result.rows as Iterable<DriverRow>) {
      check();
      raw.push(row);
      if (raw.length >= limit) break;
    }
  }
  check();
  const truncated = raw.length > maxRows;
  if (truncated) raw.length = maxRows;
  const first = raw[0];
  if (!given && Array.isArray(first))
    throw new AdapterFailure({
      code: "OTHER",
      message: "the connector gave rows as arrays without columns",
    });
  const names = given
    ? given.map((c) => c.name)
    : first
      ? Object.keys(first)
      : [];
  const values = raw.map((r) =>
    Array.isArray(r)
      ? names.map((_, i) => r[i])
      : names.map((n) => (r as Record<string, unknown>)[n]),
  );
  const columns: Column[] = names.map((name, i) => {
    const t = typed(given?.[i], name);
    if (t) return t;
    const sample = values.find(
      (row) => row[i] !== null && row[i] !== undefined,
    )?.[i];
    return {
      name,
      type: typeOfValue(sample),
      nativeType: given?.[i]?.nativeType ?? null,
      inferred: true,
    };
  });
  const rows = values.map((row) =>
    Object.fromEntries(columns.map((c, i) => [c.name, toWire(row[i], c)])),
  );
  return {
    rows,
    columns,
    truncated,
    ...(result.affectedRows !== undefined
      ? { affectedRows: result.affectedRows }
      : {}),
  };
}

const STANDARD_FRAGMENTS: Adapter["fragments"] = {
  bucket: (unit, expr) =>
    `SUBSTRING(CAST(${expr} AS VARCHAR(10)) FROM 1 FOR ${({ year: 4, month: 7, day: 10 } as const)[unit]})`,
  decimal: (expr, scale) => `CAST(${expr} AS DECIMAL(38, ${scale}))`,
};

/** An Adapter from a connector's functions. */
export function defineAdapter(def: AdapterDefinition): Adapter {
  const { card } = def;
  const missing = [
    ...(card.level >= 2
      ? (["describe", "explain", "cancel"] as const).filter(
          (f) => typeof def[f] !== "function",
        )
      : []),
    // Only a level 1 source has a person's statement that its account may only read (readOnlyAccount).
    ...(card.level >= 2 && !def.identity ? ["identity"] : []),
    ...(card.level === 3 && typeof def.transaction !== "function"
      ? ["transaction"]
      : []),
  ];
  if (missing.length)
    throw new Error(
      `card.level ${card.level} needs ${missing.join(", ")}, which this connector does not supply. State the level it reaches.`,
    );

  const fail = (e: unknown) => toAdapterFailure(e, def.mapError);
  const guard = async <T>(fn: () => T | Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      throw fail(e);
    }
  };
  // The statements in flight, by call id, so that cancel(callId) stops one and cancel() stops all.
  const inflight = new Map<string, AbortController>();
  let unnamed = 0;

  async function execute(
    text: string,
    params: unknown[],
    options: ExecuteOptions,
  ): Promise<ExecuteResult> {
    const controller = new AbortController();
    // A call without an id gets one, so that its deadline cancels it alone: cancel() with no id stops everything.
    const key = options.callId ?? `#${++unnamed}`;
    inflight.set(key, controller);
    const deadline = performance.now() + options.timeoutMs;
    let timedOut = false;
    const late = () =>
      new AdapterFailure({
        code: "TIMEOUT",
        message: `the statement ran past its deadline of ${options.timeoutMs} ms`,
      });
    const failure = () =>
      timedOut
        ? late()
        : new AdapterFailure({
            code: "TIMEOUT",
            message: "the statement was cancelled",
          });
    // An asynchronous driver is stopped by this timer. A synchronous one blocks the timer, so the kit also
    // reads the clock before each row.
    const timer = setTimeout(
      () => {
        timedOut = true;
        controller.abort();
        if (def.cancel)
          Promise.resolve()
            .then(() => def.cancel!(key))
            .catch(() => {});
      },
      Math.max(0, options.timeoutMs),
    );
    const stopped = new Promise<never>((_, no) =>
      controller.signal.addEventListener("abort", () => no(failure()), {
        once: true,
      }),
    );
    stopped.catch(() => {});
    const check = () => {
      if (!controller.signal.aborted && performance.now() > deadline) {
        timedOut = true;
        controller.abort();
      }
      if (controller.signal.aborted) throw failure();
    };
    try {
      const running = Promise.resolve().then(() =>
        def.execute(text, params, {
          ...options,
          callId: key,
          signal: controller.signal,
        }),
      );
      running.catch(() => {});
      const result = await Promise.race([running, stopped]);
      return await Promise.race([
        collect(result, options.maxRows, check),
        stopped,
      ]);
    } catch (e) {
      throw controller.signal.aborted ? failure() : fail(e);
    } finally {
      clearTimeout(timer);
      inflight.delete(key);
    }
  }

  const CATALOG_OPTIONS = { maxRows: 1_000_000, timeoutMs: 30_000 };
  const query = async (text: string, params: unknown[]) =>
    (await execute(text, params, CATALOG_OPTIONS)).rows.map((r) =>
      Object.fromEntries(
        Object.entries(r).map(([k, v]) => [k.toLowerCase(), v]),
      ),
    );

  const catalog: Adapter["catalog"] = def.catalog
    ? {
        schemas: () => guard(() => def.catalog!.schemas()),
        tables: (schema) => guard(() => def.catalog!.tables(schema)),
        columns: (table) => guard(() => def.catalog!.columns(table)),
        keys: (table) => guard(() => def.catalog!.keys(table)),
      }
    : informationSchema(query, card, def.defaultSchema);

  return {
    name: def.name,
    card,
    identity: def.identity ?? {
      user: "unknown",
      safe: true,
      canWrite: false,
      reasons: [],
    },
    ...(def.writerUser ? { writerUser: def.writerUser } : {}),
    fragments: { ...STANDARD_FRAGMENTS, ...def.fragments },
    describe: (text) =>
      guard(async () => {
        if (!def.describe)
          throw new AdapterFailure({
            code: "OTHER",
            message: `${card.engine}: this connector cannot describe a statement without running it`,
          });
        const columns = await def.describe(text);
        return columns.map(
          (d) =>
            typed(d, d.name) ?? {
              name: d.name,
              type: "unknown",
              nativeType: d.nativeType ?? null,
            },
        );
      }),
    execute,
    explain: (text, params) =>
      guard(async () =>
        def.explain
          ? def.explain(text, params)
          : { estimatedRows: null, plan: "" },
      ),
    catalog,
    ...(def.transaction
      ? {
          async transaction<T>(
            fn: (tx: Transaction) => Promise<T>,
            options: { commit: boolean; timeoutMs: number },
          ): Promise<T> {
            // An error from fn is the runtime's own, such as a refused change, and passes through unchanged.
            let fromFn: unknown;
            try {
              return await def.transaction!(async (tx) => {
                try {
                  return await fn({
                    execute: (text, params) =>
                      guard(async () =>
                        collect(
                          await tx.execute(text, params),
                          Infinity,
                          () => {},
                        ),
                      ),
                  });
                } catch (e) {
                  fromFn = e;
                  throw e;
                }
              }, options);
            } catch (e) {
              throw e === fromFn ? e : fail(e);
            }
          },
        }
      : {}),
    async cancel(callId?: string) {
      if (callId !== undefined && !inflight.has(callId)) return;
      for (const [key, c] of inflight)
        if (callId === undefined || key === callId) c.abort();
      await Promise.resolve(def.cancel?.(callId)).catch(() => {});
    },
    ...(def.extensions ? { extensions: def.extensions } : {}),
    async close() {
      await def.close?.();
    },
  };
}

type Query = (
  text: string,
  params: unknown[],
) => Promise<Record<string, unknown>[]>;
const SYSTEM_SCHEMA = /^(information_schema|pg_.*)$/i;

/** The catalog read from the standard INFORMATION_SCHEMA views, through the connector's own execute. */
function informationSchema(
  query: Query,
  card: DialectCard,
  defaultSchema?: string,
): Adapter["catalog"] {
  const p = (n: number) =>
    card.parameters.style === "numbered" ? `$${n}` : "?";
  const str = (v: unknown) =>
    v === null || v === undefined ? null : String(v);
  /** "schema.table" or "table", with the default schema for a bare name. */
  const split = (table: string) => {
    const dot = table.indexOf(".");
    return dot > 0
      ? { schema: table.slice(0, dot), table: table.slice(dot + 1) }
      : { schema: defaultSchema ?? null, table };
  };
  /** The WHERE clause for one table, and its parameters. */
  const where = (alias: string, table: string) => {
    const t = split(table);
    return t.schema === null
      ? { sql: `${alias}.table_name = ${p(1)}`, params: [t.table] }
      : {
          sql: `${alias}.table_name = ${p(1)} AND ${alias}.table_schema = ${p(2)}`,
          params: [t.table, t.schema],
        };
  };

  const catalog: Adapter["catalog"] = {
    async schemas(): Promise<CatalogSchema[]> {
      const rows = await query(
        "SELECT schema_name FROM information_schema.schemata ORDER BY schema_name",
        [],
      );
      return rows
        .map((r) => String(r.schema_name))
        .filter((s) => !SYSTEM_SCHEMA.test(s))
        .map((schema) => ({ schema, default: schema === defaultSchema }));
    },
    async tables(schema?: string): Promise<CatalogTable[]> {
      const s = schema ?? defaultSchema;
      const rows = await query(
        `SELECT table_schema, table_name, table_type FROM information_schema.tables ${s === undefined ? "" : `WHERE table_schema = ${p(1)} `}ORDER BY table_schema, table_name`,
        s === undefined ? [] : [s],
      );
      return rows
        .filter((r) => !SYSTEM_SCHEMA.test(String(r.table_schema)))
        .map((r) => ({
          schema: String(r.table_schema),
          name: String(r.table_name),
          kind: /VIEW/i.test(String(r.table_type)) ? "view" : "table",
          rows: null,
        }));
    },
    async columns(table: string): Promise<CatalogColumn[]> {
      const w = where("c", table);
      const rows = await query(
        `SELECT c.table_schema, c.table_name, c.column_name, c.ordinal_position, c.data_type, c.numeric_scale, c.is_nullable, c.column_default
         FROM information_schema.columns c WHERE ${w.sql} ORDER BY c.table_schema, c.ordinal_position`,
        w.params,
      );
      // A bare name with no default schema may match tables in several schemas: the first schema wins.
      const schema = rows[0]?.table_schema;
      const pk = new Set(
        (
          await catalog.keys(
            schema === undefined ? table : `${schema}.${split(table).table}`,
          )
        ).find((k) => k.kind === "primary")?.columns ?? [],
      );
      return rows
        .filter((r) => r.table_schema === schema)
        .map((r) => {
          const native = String(r.data_type);
          const pt = portableType(native);
          const scale =
            pt.type === "decimal"
              ? r.numeric_scale === null || r.numeric_scale === undefined
                ? (pt.scale ?? null)
                : Number(r.numeric_scale)
              : null;
          return {
            schema: String(r.table_schema),
            table: String(r.table_name),
            name: String(r.column_name),
            position: Number(r.ordinal_position),
            type: pt.type,
            nativeType: native,
            scale,
            nullable: /^YES$/i.test(String(r.is_nullable)),
            default: str(r.column_default),
            primaryKey: pk.has(String(r.column_name)),
          };
        });
    },
    async keys(table: string): Promise<CatalogKey[]> {
      const w = where("tc", table);
      const rows = await query(
        `SELECT tc.table_schema, tc.table_name, tc.constraint_schema, tc.constraint_name, tc.constraint_type, kcu.column_name, kcu.ordinal_position
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu
           ON kcu.constraint_schema = tc.constraint_schema AND kcu.constraint_name = tc.constraint_name
          AND kcu.table_schema = tc.table_schema AND kcu.table_name = tc.table_name
         WHERE ${w.sql} AND tc.constraint_type IN ('PRIMARY KEY', 'FOREIGN KEY', 'UNIQUE')
         ORDER BY tc.constraint_type DESC, tc.constraint_name, kcu.ordinal_position`,
        w.params,
      );
      const byName = new Map<
        string,
        { row: Record<string, unknown>; columns: string[] }
      >();
      for (const r of rows) {
        const k = `${r.constraint_schema}.${r.constraint_name}`;
        const entry = byName.get(k) ?? { row: r, columns: [] };
        entry.columns.push(String(r.column_name));
        byName.set(k, entry);
      }
      const keys: CatalogKey[] = [];
      for (const { row, columns } of byName.values()) {
        const type = String(row.constraint_type).toUpperCase();
        const kind =
          type === "PRIMARY KEY"
            ? "primary"
            : type === "FOREIGN KEY"
              ? "foreign"
              : "unique";
        let references: CatalogKey["references"] = null;
        if (kind === "foreign") {
          const ref = await query(
            `SELECT kcu.table_schema, kcu.table_name, kcu.column_name
             FROM information_schema.referential_constraints rc
             JOIN information_schema.key_column_usage kcu
               ON kcu.constraint_schema = rc.unique_constraint_schema AND kcu.constraint_name = rc.unique_constraint_name
             WHERE rc.constraint_schema = ${p(1)} AND rc.constraint_name = ${p(2)}
             ORDER BY kcu.ordinal_position`,
            [row.constraint_schema, row.constraint_name],
          );
          if (ref[0])
            references = {
              schema: String(ref[0].table_schema),
              table: String(ref[0].table_name),
              columns: ref.map((r) => String(r.column_name)),
            };
        }
        keys.push({
          schema: String(row.table_schema),
          table: String(row.table_name),
          kind,
          name: str(row.constraint_name),
          columns,
          references,
        });
      }
      return keys;
    },
  };
  return catalog;
}
