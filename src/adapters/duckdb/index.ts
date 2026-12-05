// The DuckDB adapter: an in-memory DuckDB that holds a run's workspace, `local`. It implements contract 1.0
// on the read path only. It has no writer, so the runtime never offers it to propose or apply, and its
// execute, describe and explain refuse every statement that DuckDB's own parser does not classify as a
// SELECT. Tables are created and filled only through the host-side loader that openDuckdb returns beside
// the adapter, which a script cannot reach.
//
// DuckDB can read and write files and URLs (read_csv, read_text, ATTACH, COPY ... TO, extensions such as
// httpfs). The instance is opened with external access disabled, extension autoloading and autoinstalling
// off, community and unsigned extensions off, no temporary directory and the configuration locked, so that
// no statement can read anything outside the workspace or turn those settings back on.
import {
  type DuckDBConnection,
  DuckDBDateValue,
  type DuckDBDecimalType,
  DuckDBInstance,
  type DuckDBPreparedStatement,
  type DuckDBType,
  DuckDBTypeId,
  JsonDuckDBValueConverter,
  StatementType,
} from "@duckdb/node-api";
import type {
  Adapter,
  CatalogColumn,
  CatalogKey,
  CatalogSchema,
  CatalogTable,
  Column,
  DialectCard,
  ExecuteOptions,
  ExecuteResult,
  PortableType,
} from "../../../spec/adapter.js";
import { DbError } from "../../runtime/errors.js";

/**
 * The settings the instance is created with. `temp_directory: ""` turns spilling to disk off, which also
 * empties `allowed_directories`: DuckDB otherwise lets a query read the temporary directory (`.tmp/` under
 * the working directory) even with external access disabled. The path given to DuckDBInstance.create is
 * left out on purpose, because ":memory:" puts `<cwd>/:memory:` on `allowed_paths`. DuckDB applies the settings
 * in this order, and refuses to change the temporary directory once external access is off, so it comes first.
 * `home_directory` is a fixed path that does not exist, because DuckDB derives the secret and extension
 * directories from it, and a script could otherwise read the `nf` user's home path from `duckdb_settings()`
 * or from the error of `duckdb_extensions()`. No secret is ever written, so persistent secrets are off too.
 */
export const DUCKDB_SETTINGS: Record<string, string> = {
  temp_directory: "",
  home_directory: "/nonexistent/nf-workspace",
  allow_persistent_secrets: "false",
  enable_external_access: "false",
  autoload_known_extensions: "false",
  autoinstall_known_extensions: "false",
  allow_community_extensions: "false",
  allow_unsigned_extensions: "false",
};

/**
 * Table functions that read files. External access is disabled, so DuckDB refuses them anyway; the bridge
 * refuses them first, before a statement is prepared, as a second layer.
 */
const FILE_FUNCTIONS = [
  "read_csv",
  "read_csv_auto",
  "read_text",
  "read_blob",
  "read_parquet",
  "parquet_scan",
  "parquet_metadata",
  "parquet_schema",
  "parquet_file_metadata",
  "parquet_kv_metadata",
  "read_json",
  "read_json_auto",
  "read_json_objects",
  "read_json_objects_auto",
  "read_ndjson",
  "read_ndjson_auto",
  "read_ndjson_objects",
  "sniff_csv",
  "glob",
];
/** Statements that change the session or reach outside it, refused by the bridge before they are prepared. */
const SESSION_STATEMENTS = [
  "SET",
  "RESET",
  "PRAGMA",
  "ATTACH",
  "DETACH",
  "INSTALL",
  "FORCE INSTALL",
  "LOAD",
  "COPY",
  "EXPORT",
  "IMPORT",
  "USE",
  "CALL",
  "CHECKPOINT",
  "UPDATE EXTENSIONS",
];

/** The card of the workspace adapter. Only the engine's version changes between installations. */
export function duckdbCard(version: string): DialectCard {
  return {
    contract: "1.0",
    engine: "duckdb",
    version,
    level: 2,
    parameters: { style: "question" },
    identifiers: { quote: '"', unquotedFold: "none" },
    limit: "limit",
    catalog: "duckdb_tables(), duckdb_columns() and duckdb_constraints()",
    features: {
      describe: true,
      describeExpressionTypes: true,
      exactDecimal: true,
      rowEstimate: true,
      returning: false,
      readOnly: "connection",
      concurrentStatements: true,
    },
    guard: {
      sideEffectRoutines: FILE_FUNCTIONS,
      sessionStatements: SESSION_STATEMENTS,
    },
    notes: [
      "This is the run's workspace: an in-memory DuckDB that holds only the tables the script loaded with local.table.",
      "Only a single SELECT runs: DuckDB's parser classifies each statement, and anything else, such as CREATE, INSERT, SET or COPY, is refused with READ_ONLY in every mode. Make a derived table with local.table(name, local.sql`...`).",
      "The workspace reads nothing outside itself: external access, extension loading and the configuration are locked, so read_csv, read_text, ATTACH, COPY and INSTALL fail.",
      "Names are case-insensitive, quoted or not, and keep the case they were created with.",
      "DECIMAL arrives as a string with its scale; BIGINT and HUGEINT arrive as a string when they do not fit a JavaScript number.",
      "TIMESTAMP arrives with no zone and TIMESTAMP WITH TIME ZONE in UTC with a Z, both with up to six fractional digits.",
      "A list, struct, map, interval or time arrives in its JSON form; its column type is unknown.",
    ],
  };
}

/** A column of a table that the loader creates: its name and its DuckDB type. */
export interface LoadColumn {
  name: string;
  sqlType: string;
}
/** The host-side loader: create a table and fill it. Values are strings that DuckDB casts to the column's type, or null. */
export type Loader = (
  table: string,
  columns: LoadColumn[],
  rows: (string | null)[][],
) => Promise<void>;

export interface OpenedDuckdb {
  adapter: Adapter;
  /** Create and fill a table. Not part of the adapter, so that nothing a script sends can reach it. */
  load: Loader;
}

/**
 * Create an in-memory DuckDB instance with the locked settings above, and the time zone set to UTC.
 * `disabledOptimizers` is for the conformance test only: DuckDB's statistics prove the kit's slow statement
 * empty without running it, unless statistics propagation is off.
 */
export async function createLockedInstance(
  opts: { disabledOptimizers?: string } = {},
): Promise<DuckDBInstance> {
  const instance = await DuckDBInstance.create(undefined, {
    ...DUCKDB_SETTINGS,
    ...(opts.disabledOptimizers
      ? { disabled_optimizers: opts.disabledOptimizers }
      : {}),
  });
  const c = await instance.connect();
  try {
    // TimeZone belongs to the built-in ICU extension, so it cannot be passed to create(); it is set, and the
    // configuration locked, before any other connection exists.
    await c.run("SET GLOBAL TimeZone = 'UTC'");
    await c.run("SET GLOBAL lock_configuration = true");
  } finally {
    c.closeSync();
  }
  return instance;
}

/** Quote a name for DuckDB. */
export const quoteName = (n: string) => `"${n.replaceAll('"', '""')}"`;

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const INTEGER_IDS = new Set([
  DuckDBTypeId.TINYINT,
  DuckDBTypeId.SMALLINT,
  DuckDBTypeId.INTEGER,
  DuckDBTypeId.BIGINT,
  DuckDBTypeId.HUGEINT,
  DuckDBTypeId.UTINYINT,
  DuckDBTypeId.USMALLINT,
  DuckDBTypeId.UINTEGER,
  DuckDBTypeId.UBIGINT,
  DuckDBTypeId.UHUGEINT,
]);
const TIMESTAMP_IDS = new Set([
  DuckDBTypeId.TIMESTAMP,
  DuckDBTypeId.TIMESTAMP_S,
  DuckDBTypeId.TIMESTAMP_MS,
  DuckDBTypeId.TIMESTAMP_NS,
]);
const TIMESTAMP_TZ_IDS = new Set([
  DuckDBTypeId.TIMESTAMP_TZ,
  DuckDBTypeId.TIMESTAMP_TZ_NS,
]);

function columnOf(name: string, t: DuckDBType): Column {
  const id = t.typeId;
  const nativeType = t.toString();
  const type: PortableType = INTEGER_IDS.has(id)
    ? "integer"
    : id === DuckDBTypeId.DECIMAL
      ? "decimal"
      : id === DuckDBTypeId.FLOAT || id === DuckDBTypeId.DOUBLE
        ? "float"
        : id === DuckDBTypeId.VARCHAR ||
            id === DuckDBTypeId.UUID ||
            id === DuckDBTypeId.ENUM
          ? "text"
          : id === DuckDBTypeId.BOOLEAN
            ? "boolean"
            : id === DuckDBTypeId.DATE
              ? "date"
              : TIMESTAMP_IDS.has(id) || TIMESTAMP_TZ_IDS.has(id)
                ? "timestamp"
                : id === DuckDBTypeId.BLOB
                  ? "bytes"
                  : "unknown";
  const col: Column = { name, type, nativeType };
  if (id === DuckDBTypeId.DECIMAL) col.scale = (t as DuckDBDecimalType).scale;
  return col;
}

/** A timestamp's microseconds since the epoch as ISO 8601, or null when the year is outside 0001 to 9999. */
function isoOf(micros: bigint, zone: boolean): string | null {
  const secs = micros / 1_000_000n - (micros % 1_000_000n < 0n ? 1n : 0n);
  const frac = Number(micros - secs * 1_000_000n);
  const d = new Date(Number(secs) * 1000);
  const y = d.getUTCFullYear();
  if (!Number.isFinite(d.getTime()) || y < 1 || y > 9999) return null;
  const f = frac ? `.${String(frac).padStart(6, "0").replace(/0+$/, "")}` : "";
  return `${d.toISOString().slice(0, 19)}${f}${zone ? "Z" : ""}`;
}

/** The portable wire value of a DuckDB value (see spec/adapter.d.ts). `json` is the value in DuckDB's JSON form. */
function wire(
  v: unknown,
  col: Column,
  id: DuckDBTypeId,
  json: () => unknown,
): unknown {
  if (v === null || v === undefined) return null;
  switch (col.type) {
    case "integer": {
      const b = typeof v === "bigint" ? v : BigInt(v as number);
      return b <= MAX_SAFE && b >= -MAX_SAFE ? Number(b) : b.toString();
    }
    case "float":
      return typeof v === "number" && !Number.isFinite(v) ? String(v) : v;
    case "date": {
      // The node-api writes DuckDB's infinite dates as the calendar dates of their day numbers, not as DuckDB's
      // own text, which CAST(d AS VARCHAR) gives.
      const days = (v as { days?: number }).days;
      if (days === DuckDBDateValue.PosInf.days) return "infinity";
      if (days === DuckDBDateValue.NegInf.days) return "-infinity";
      return String(v);
    }
    case "decimal":
    case "text":
      return String(v);
    case "timestamp": {
      const micros = v as {
        micros?: bigint;
        millis?: bigint;
        seconds?: bigint;
        nanos?: bigint;
      };
      const us =
        micros.micros ??
        (micros.millis !== undefined
          ? micros.millis * 1000n
          : micros.seconds !== undefined
            ? micros.seconds * 1_000_000n
            : micros.nanos !== undefined
              ? micros.nanos / 1000n
              : undefined);
      return (
        (us !== undefined ? isoOf(us, TIMESTAMP_TZ_IDS.has(id)) : null) ??
        String(v)
      );
    }
    case "boolean":
      return v;
    case "bytes":
      return Buffer.from((v as { bytes: Uint8Array }).bytes).toString("base64");
    default:
      return json();
  }
}

/** The names DuckDB offers after "Candidate bindings:" or "Did you mean", for UNKNOWN_COLUMN and UNKNOWN_TABLE. */
function candidatesIn(message: string): string[] | undefined {
  const found = [
    ...message.matchAll(
      /(?:Candidate bindings:|Did you mean)\s*((?:"[^"]+"(?:,\s*)?)+)/g,
    ),
  ].flatMap((m) => [...m[1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]!));
  return found.length ? [...new Set(found)] : undefined;
}

/** Map a DuckDB error to the common shape. `stopped` is true when the adapter interrupted the statement. */
function mapError(e: unknown, stopped: boolean): DbError {
  // extractStatements wraps the parser's error in a prefix of its own.
  const message = String((e as Error)?.message ?? e).replace(
    /^Failed to extract statements: /,
    "",
  );
  const code =
    stopped || /^INTERRUPT Error/i.test(message)
      ? "TIMEOUT"
      : /^Binder Error: (?:Referenced column|Values list .* does not have a column)|column .* not found/i.test(
            message,
          )
        ? "UNKNOWN_COLUMN"
        : /^Catalog Error: (?:Table|Table Function|View) with name .* does not exist/i.test(
              message,
            )
          ? "UNKNOWN_TABLE"
          : /^Parser Error/i.test(message)
            ? "SYNTAX"
            : /^(?:Conversion Error|Mismatch Type Error|Out of Range Error|Binder Error: No function matches|Binder Error: Cannot compare)/i.test(
                  message,
                )
              ? "TYPE"
              : /^Permission Error/i.test(message)
                ? "DENIED"
                : "OTHER";
  const candidates =
    code === "UNKNOWN_COLUMN" || code === "UNKNOWN_TABLE"
      ? candidatesIn(message)
      : undefined;
  return new DbError({
    code,
    message: stopped ? `the statement was cancelled: ${message}` : message,
    ...(candidates ? { candidates } : {}),
  });
}

/** Bind the script's values: each one as the type its JavaScript form has, which DuckDB casts to the parameter's type. */
function bind(st: DuckDBPreparedStatement, params: unknown[]) {
  if (params.length !== st.parameterCount)
    throw new DbError({
      code: "SYNTAX",
      message: `the statement has ${st.parameterCount} parameter markers and ${params.length} values were given`,
    });
  params.forEach((v, i) => {
    const n = i + 1;
    if (v === null || v === undefined) st.bindNull(n);
    else if (typeof v === "boolean") st.bindBoolean(n, v);
    else if (typeof v === "number") {
      if (Number.isSafeInteger(v)) st.bindBigInt(n, BigInt(v));
      else st.bindDouble(n, v);
    } else st.bindVarchar(n, typeof v === "string" ? v : JSON.stringify(v));
  });
}

/**
 * Open an in-memory DuckDB for a run's workspace, or wrap an instance the caller already made (the conformance
 * test seeds one). The adapter closes an instance it opened itself, and leaves one it was given open.
 */
export async function openDuckdb(
  name: string,
  given?: DuckDBInstance,
): Promise<OpenedDuckdb> {
  const instance = given ?? (await createLockedInstance());
  const ownsInstance = !given;
  /** The connection of each call id that is running. A statement runs on a connection of its own, so that cancel stops it alone. */
  const running = new Map<
    string,
    { conn: DuckDBConnection; stop: () => void }
  >();
  const open = new Set<DuckDBConnection>();
  let closed = false;
  let anon = 0;

  const connect = async () => {
    if (closed)
      throw new DbError({ code: "OTHER", message: "the workspace is closed" });
    const conn = await instance.connect();
    open.add(conn);
    return conn;
  };
  const release = (conn: DuckDBConnection) => {
    open.delete(conn);
    try {
      conn.closeSync();
    } catch {
      // already closed
    }
  };

  /** Prepare one statement and refuse it unless DuckDB's parser classifies it as a SELECT. */
  const prepareSelect = async (conn: DuckDBConnection, text: string) => {
    const extracted = await conn.extractStatements(text);
    if (extracted.count !== 1)
      throw new DbError({
        code: extracted.count === 0 ? "SYNTAX" : "READ_ONLY",
        message:
          extracted.count === 0
            ? "the statement is empty"
            : `the workspace runs one statement per call, and this text holds ${extracted.count}`,
      });
    const st = await extracted.prepare(0);
    if (st.statementType !== StatementType.SELECT)
      throw new DbError({
        code: "READ_ONLY",
        message: `the workspace is read-only: DuckDB classifies this statement as ${StatementType[st.statementType] ?? st.statementType}, and only a SELECT runs. Make a table with local.table(name, local.sql\`...\`)`,
      });
    return st;
  };

  /**
   * Run `work` on a connection of its own, registered under the call id. Past the deadline, or once cancelled,
   * the connection is interrupted every 50 ms until the work ends, because an interrupt that arrives between
   * two steps of a statement can be missed.
   */
  const guarded = async <T>(
    callId: string | undefined,
    timeoutMs: number,
    work: (conn: DuckDBConnection) => Promise<T>,
  ): Promise<T> => {
    const conn = await connect();
    const id = callId ?? `anon-${++anon}`;
    let stopped = false;
    let repeat: NodeJS.Timeout | undefined;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      conn.interrupt();
      repeat = setInterval(() => conn.interrupt(), 50);
    };
    running.set(id, { conn, stop });
    const timer = setTimeout(stop, Math.max(1, timeoutMs));
    try {
      const out = await work(conn);
      if (stopped) throw new Error("INTERRUPT Error: Interrupted!");
      return out;
    } catch (e) {
      throw e instanceof DbError ? e : mapError(e, stopped);
    } finally {
      clearTimeout(timer);
      clearInterval(repeat);
      if (running.get(id)?.conn === conn) running.delete(id);
      release(conn);
    }
  };

  /** Run a statement of the adapter's own, such as a catalog read, and return its rows as objects in their JSON form. */
  const all = async (
    text: string,
    params: unknown[] = [],
  ): Promise<Record<string, unknown>[]> => {
    const conn = await connect();
    try {
      const st = await conn.prepare(text);
      bind(st, params);
      return (await st.runAndReadAll()).getRowObjectsJson() as Record<
        string,
        unknown
      >[];
    } catch (e) {
      throw e instanceof DbError ? e : mapError(e, false);
    } finally {
      release(conn);
    }
  };

  const version = String(
    (await all("SELECT version() AS v"))[0]?.v ?? "unknown",
  ).replace(/^v/, "");
  const card = duckdbCard(version);

  const splitName = (table: string) => {
    const parts = table.split(".");
    return parts.length > 1
      ? {
          schema: parts.slice(0, -1).join("."),
          table: parts[parts.length - 1]!,
        }
      : { schema: null, table };
  };
  const portableOfName = (t: string): PortableType =>
    /^(?:TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|UHUGEINT)$/.test(
      t,
    )
      ? "integer"
      : /^DECIMAL\(/.test(t)
        ? "decimal"
        : /^(?:FLOAT|DOUBLE)$/.test(t)
          ? "float"
          : /^(?:VARCHAR|UUID)$/.test(t)
            ? "text"
            : t === "BOOLEAN"
              ? "boolean"
              : t === "DATE"
                ? "date"
                : /^TIMESTAMP/.test(t)
                  ? "timestamp"
                  : t === "BLOB"
                    ? "bytes"
                    : "unknown";

  const catalog: Adapter["catalog"] = {
    async schemas(): Promise<CatalogSchema[]> {
      return (
        await all(`SELECT schema_name AS schema, schema_name = current_schema() AS is_default FROM duckdb_schemas()
        WHERE database_name = current_database() AND schema_name NOT IN ('information_schema', 'pg_catalog') ORDER BY 1`)
      ).map((r) => ({
        schema: String(r.schema),
        default: r.is_default === true,
      }));
    },
    async tables(schema?: string): Promise<CatalogTable[]> {
      return (
        await all(
          `SELECT schema_name AS schema, table_name AS name, 'table' AS kind, estimated_size AS rows FROM duckdb_tables()
          WHERE database_name = current_database() AND schema_name = COALESCE(?, current_schema())
        UNION ALL
        SELECT schema_name, view_name, 'view', NULL FROM duckdb_views()
          WHERE database_name = current_database() AND NOT internal AND schema_name = COALESCE(?, current_schema())
        ORDER BY 2`,
          [schema ?? null, schema ?? null],
        )
      ).map((r) => ({
        schema: String(r.schema),
        name: String(r.name),
        kind: r.kind === "view" ? "view" : "table",
        rows: r.rows === null || r.rows === undefined ? null : Number(r.rows),
      }));
    },
    async columns(table: string): Promise<CatalogColumn[]> {
      const t = splitName(table);
      const pk = new Set(
        (await catalog.keys(table)).find((k) => k.kind === "primary")
          ?.columns ?? [],
      );
      const rows = await all(
        `SELECT schema_name AS schema, table_name AS "table", column_name AS name, column_index AS position, data_type AS native,
          numeric_scale AS scale, is_nullable AS nullable, column_default AS "default"
        FROM duckdb_columns() WHERE database_name = current_database() AND schema_name = COALESCE(?, current_schema()) AND lower(table_name) = lower(?)
        ORDER BY column_index`,
        [t.schema, t.table],
      );
      return rows.map((r) => {
        const native = String(r.native);
        const type = portableOfName(native);
        return {
          schema: String(r.schema),
          table: String(r.table),
          name: String(r.name),
          position: Number(r.position),
          type,
          nativeType: native,
          scale:
            type === "decimal" && r.scale !== null ? Number(r.scale) : null,
          nullable: r.nullable === true,
          default:
            r.default === null || r.default === undefined
              ? null
              : String(r.default),
          primaryKey: pk.has(String(r.name)),
        };
      });
    },
    async keys(table: string): Promise<CatalogKey[]> {
      const t = splitName(table);
      const rows = await all(
        `SELECT schema_name AS schema, table_name AS "table", constraint_type AS kind, constraint_name AS name,
          constraint_column_names AS cols, referenced_table AS ref_table, referenced_column_names AS ref_cols
        FROM duckdb_constraints() WHERE database_name = current_database() AND schema_name = COALESCE(?, current_schema()) AND lower(table_name) = lower(?)
          AND constraint_type IN ('PRIMARY KEY', 'FOREIGN KEY', 'UNIQUE')
        ORDER BY CASE constraint_type WHEN 'PRIMARY KEY' THEN 1 WHEN 'FOREIGN KEY' THEN 2 ELSE 3 END, constraint_name`,
        [t.schema, t.table],
      );
      return rows.map((r) => ({
        schema: String(r.schema),
        table: String(r.table),
        kind:
          r.kind === "PRIMARY KEY"
            ? "primary"
            : r.kind === "FOREIGN KEY"
              ? "foreign"
              : "unique",
        name: r.name === null || r.name === undefined ? null : String(r.name),
        columns: (r.cols as string[]) ?? [],
        // DuckDB keeps a foreign key in the referencing table's schema.
        references:
          r.kind === "FOREIGN KEY"
            ? {
                schema: String(r.schema),
                table: String(r.ref_table),
                columns: (r.ref_cols as string[]) ?? [],
              }
            : null,
      }));
    },
  };

  const adapter: Adapter = {
    name,
    card,
    identity: { user: "workspace", safe: true, canWrite: false, reasons: [] },
    fragments: {
      bucket: (unit, expr) =>
        `strftime(CAST(${expr} AS DATE), '${unit === "year" ? "%Y" : unit === "month" ? "%Y-%m" : "%Y-%m-%d"}')`,
      decimal: (expr, scale) => `CAST(${expr} AS DECIMAL(38, ${scale}))`,
    },
    async describe(text) {
      return guarded(undefined, 60_000, async (conn) => {
        const st = await prepareSelect(conn, text);
        return Array.from({ length: st.columnCount }, (_, i) =>
          columnOf(st.columnName(i), st.columnType(i)),
        );
      });
    },
    async execute(
      text: string,
      params: unknown[],
      options: ExecuteOptions,
    ): Promise<ExecuteResult> {
      return guarded(options.callId, options.timeoutMs, async (conn) => {
        const st = await prepareSelect(conn, text);
        bind(st, params);
        const result = await st.stream();
        const types = result.columnTypes();
        const columns = result
          .columnNames()
          .map((n, i) => columnOf(n, types[i]!));
        const names = result.deduplicatedColumnNames();
        const rows: Record<string, unknown>[] = [];
        let truncated = false;
        for (;;) {
          const chunk = await result.fetchChunk();
          if (!chunk || chunk.rowCount === 0) break;
          const raw = chunk.getRows();
          let json: unknown[][] | undefined;
          for (let r = 0; r < raw.length; r++) {
            if (rows.length >= options.maxRows) {
              truncated = true;
              break;
            }
            const row: Record<string, unknown> = {};
            for (let c = 0; c < columns.length; c++)
              row[names[c]!] = wire(
                raw[r]![c],
                columns[c]!,
                types[c]!.typeId,
                () => {
                  json ??= chunk.convertRows(JsonDuckDBValueConverter);
                  return json[r]![c];
                },
              );
            rows.push(row);
          }
          if (truncated) break;
        }
        result.closeSync?.();
        return { rows, columns, truncated };
      });
    },
    async explain(text, params) {
      return guarded(undefined, 60_000, async (conn) => {
        await prepareSelect(conn, text);
        const st = await conn.prepare(`EXPLAIN ${text}`);
        bind(st, params);
        const rows = (await st.runAndReadAll()).getRowObjectsJson() as {
          explain_value?: unknown;
        }[];
        const plan = rows.map((r) => String(r.explain_value ?? "")).join("\n");
        const m = /~([\d,]+) rows?/.exec(plan);
        return {
          estimatedRows: m ? Number(m[1]!.replaceAll(",", "")) : null,
          plan,
        };
      });
    },
    catalog,
    async cancel(callId?: string) {
      if (callId === undefined) for (const r of running.values()) r.stop();
      else running.get(callId)?.stop();
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const r of running.values()) r.stop();
      for (const conn of [...open]) release(conn);
      if (ownsInstance) instance.closeSync();
    },
  };

  const load: Loader = async (table, columns, rows) => {
    const conn = await connect();
    const q = quoteName(table);
    try {
      await conn.run(
        `CREATE TABLE ${q} (${columns.map((c) => `${quoteName(c.name)} ${c.sqlType}`).join(", ")})`,
      );
      try {
        const appender = await conn.createAppender(table);
        try {
          for (const row of rows) {
            for (const v of row) {
              if (v === null) appender.appendNull();
              else appender.appendVarchar(v);
            }
            appender.endRow();
          }
        } finally {
          appender.closeSync();
        }
      } catch (e) {
        await conn.run(`DROP TABLE IF EXISTS ${q}`).catch(() => {});
        throw e;
      }
    } catch (e) {
      throw e instanceof DbError ? e : mapError(e, false);
    } finally {
      release(conn);
    }
  };

  return { adapter, load };
}
