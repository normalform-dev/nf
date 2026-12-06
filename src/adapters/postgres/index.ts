// The PostgreSQL adapter, over the network with node-postgres.
//
// Read path: every statement runs alone, through the extended protocol (so one statement only), in a
// transaction that is READ ONLY and always rolled back, with a statement timeout set inside it. The
// session also starts with default_transaction_read_only on. Under both sits the identity: the reader
// role must hold no privilege that bypasses read-only mode, and by default no write privilege at all.
// Write path: a separate pool that signs on as the writer role. It exists only when one is configured,
// and it signs on the first time a transaction needs it, so a run that only reads never uses the writer.
import pg from "pg";
import { parseIntoClientConfig } from "pg-connection-string";
import Cursor from "pg-cursor";
import type {
  Adapter,
  CatalogColumn,
  CatalogKey,
  CatalogSchema,
  CatalogTable,
  Column,
  DialectCard,
  ExecuteResult,
  Identity,
  PortableType,
  Transaction,
} from "../../../spec/adapter.js";
import { DbError, reasonOf, SignOnError } from "../../runtime/errors.js";
import { cutName } from "../../runtime/guard.js";
import { leadingKeywords, lex } from "../../runtime/lexer.js";
import {
  classifyEffects,
  EFFECTS_FUNCTIONS_SQL,
  EFFECTS_VIEWS_SQL,
  type Effects,
  type FunctionRow,
  statementActsOutside,
  type ViewRow,
} from "./effects.js";

export interface PostgresConfig {
  /** The source name a script uses. */
  name: string;
  /** A connection URL. The fields below override its parts. */
  url?: string;
  host?: string;
  port?: number;
  database?: string;
  user?: string;
  password?: string;
  /** true, or the options node-postgres takes for TLS. */
  ssl?: boolean | Record<string, unknown>;
  /** The identity of the write path. Without it the source is level 2: propose and apply are refused. */
  writer?: { user: string; password?: string };
  /** The longest any one statement may run. Default 30 s. The run's own time budget can shorten it. */
  statementTimeoutMs?: number;
  /** Connections on the read path. Default 4. */
  poolSize?: number;
  connectTimeoutMs?: number;
}

// Values that node-postgres would turn into a lossy JavaScript form are kept as the server's text:
// numeric, int8, date, time and timestamps. Arrays are also kept as text, and converted element by element (see convertersOf).
const RAW = new Set([1700, 20, 1082, 1083, 1114, 1184, 1266]);
const defaultParser = pg.types.getTypeParser as (
  o: number,
  f?: string,
) => (v: string) => unknown;
// pg-types exports the parser of PostgreSQL's array text as an object with create(), though its types say a function.
const arrayParser = pg.types.arrayParser as unknown as {
  create(text: string, element: (v: string) => unknown): { parse(): unknown[] };
};

const OID: Record<number, [PortableType, string]> = {
  16: ["boolean", "boolean"],
  20: ["integer", "bigint"],
  21: ["integer", "smallint"],
  23: ["integer", "integer"],
  26: ["integer", "oid"],
  700: ["float", "real"],
  701: ["float", "double precision"],
  1700: ["decimal", "numeric"],
  25: ["text", "text"],
  1043: ["text", "character varying"],
  1042: ["text", "character"],
  19: ["text", "name"],
  18: ["text", "char"],
  1082: ["date", "date"],
  1114: ["timestamp", "timestamp without time zone"],
  1184: ["timestamp", "timestamp with time zone"],
  114: ["json", "json"],
  3802: ["json", "jsonb"],
  17: ["bytes", "bytea"],
  2950: ["text", "uuid"],
};

/** A column of PostgreSQL's row description. tableID and columnID are zero when the column is not a plain reference to a table's column. */
interface Field {
  name: string;
  dataTypeID: number;
  dataTypeModifier: number;
  tableID?: number;
  columnID?: number;
}
function columnOf(f: Field): Column {
  const [type, nativeType] =
    OID[f.dataTypeID] ??
    (["unknown", `oid ${f.dataTypeID}`] as [PortableType, string]);
  const col: Column = { name: f.name, type, nativeType };
  if (f.dataTypeID === 1700 && f.dataTypeModifier >= 4)
    col.scale = (f.dataTypeModifier - 4) & 0xffff;
  return col;
}

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
/** The portable wire value (see spec/adapter.d.ts). */
function wire(v: unknown, col: Column): unknown {
  if (v === null || v === undefined) return null;
  switch (col.type) {
    case "integer": {
      if (typeof v === "number") return v;
      const b = BigInt(v as string);
      return b <= MAX_SAFE && b >= -MAX_SAFE ? Number(b) : b.toString();
    }
    case "decimal":
      return String(v);
    case "float":
      // JSON has no NaN or Infinity, so these travel as the strings "NaN", "Infinity" and "-Infinity".
      return typeof v === "number" && !Number.isFinite(v) ? String(v) : v;
    case "date":
      return String(v);
    case "timestamp": {
      // The session's TimeZone is UTC, so a timestamptz arrives as "2025-01-01 03:00:00+00".
      const s = String(v);
      const m =
        /^(\d{4,}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)(\+00(?::00)?)?$/.exec(
          s,
        );
      return m ? `${m[1]}T${m[2]}${m[3] ? "Z" : ""}` : s;
    }
    case "bytes":
      return Buffer.isBuffer(v) ? v.toString("base64") : String(v);
    default:
      return Buffer.isBuffer(v) ? v.toString("base64") : v;
  }
}

/** Map a PostgreSQL error to the common shape. Anything that is not a database error passes through. */
function mapError(e: unknown): unknown {
  const err = e as {
    code?: string;
    message?: string;
    position?: string;
    hint?: string;
  };
  if (!(e instanceof pg.DatabaseError)) return e;
  const s = err.code ?? "";
  const code =
    s === "42703"
      ? "UNKNOWN_COLUMN"
      : s === "42P01"
        ? "UNKNOWN_TABLE"
        : s === "42601" || s === "42P02"
          ? "SYNTAX"
          : s === "25006"
            ? "READ_ONLY"
            : s === "42501"
              ? "DENIED"
              : s === "57014"
                ? "TIMEOUT"
                : s === "42804" ||
                    s === "42883" ||
                    s === "42P18" ||
                    s.startsWith("22")
                  ? "TYPE"
                  : "OTHER";
  const hint = /Perhaps you meant to reference the column "([^"]+)"/.exec(
    err.hint ?? "",
  );
  return new DbError({
    code,
    sqlstate: s,
    message: String(err.message),
    ...(err.position ? { position: Number(err.position) } : {}),
    ...(hint ? { candidates: [hint[1]!] } : {}),
  });
}
const rethrow = (e: unknown): never => {
  throw mapError(e);
};

/**
 * Parse and Describe a statement without binding or executing it. node-postgres has no public call
 * for this; it is a Submittable built on the same connection calls that pg-cursor uses.
 */
class Describe {
  private fields: Field[] = [];
  readonly done: Promise<Field[]>;
  private ok!: (f: Field[]) => void;
  private no!: (e: unknown) => void;
  constructor(private readonly text: string) {
    this.done = new Promise((ok, no) => {
      this.ok = ok;
      this.no = no;
    });
  }
  submit(con: {
    parse(o: object): void;
    describe(o: object): void;
    sync(): void;
  }) {
    con.parse({ text: this.text, name: "" });
    con.describe({ type: "S", name: "" });
    con.sync();
  }
  handleRowDescription(msg: { fields: Field[] }) {
    this.fields = msg.fields;
  }
  // On an error node-postgres forgets the active query before ReadyForQuery arrives, so settle here.
  handleError(e: unknown) {
    this.no(e);
  }
  handleReadyForQuery() {
    this.ok(this.fields);
  }
  handleEmptyQuery() {}
  handleCommandComplete() {}
  handleDataRow() {}
  handlePortalSuspended() {}
}

const TIMEOUT_GRACE_MS = 2000;

/**
 * The routines the bridge refuses in observe mode, because their effect outlives the read-only transaction
 * that is rolled back after each statement, or because they run SQL text that the guard cannot read. Each
 * entry was checked on PostgreSQL 17 as a superuser in a read-only transaction: the transaction did not
 * refuse it, and its effect stayed after the rollback. Routines that the read-only transaction already
 * refuses (nextval, setval, lo_create, lo_import, lo_unlink, lo_put and the other large-object writes) and
 * routines whose effect the rollback undoes (pg_notify, set_config, pg_advisory_xact_lock and its kin,
 * pg_replication_origin_create and _drop, pg_import_system_collations) are left out, and so are those with
 * no effect outside the statement: pg_sleep, which the deadline bounds, txid_current and pg_current_xact_id,
 * which only use up a transaction id, and the readers of server files such as pg_read_file and pg_ls_dir.
 */
export const SIDE_EFFECT_ROUTINES = [
  // Reach another server.
  "dblink",
  "dblink_exec",
  "dblink_connect",
  "dblink_connect_u",
  // Run SQL text that the guard cannot read, so a listed routine could hide in it.
  "query_to_xml",
  "query_to_xmlschema",
  "query_to_xml_and_xmlschema",
  "ts_stat",
  "ts_rewrite",
  "crosstab",
  "crosstab2",
  "crosstab3",
  "crosstab4",
  // connectby pastes its text arguments unquoted into a query, so a subquery given as the table name runs.
  "connectby",
  // Signal another session or the server.
  "pg_terminate_backend",
  "pg_cancel_backend",
  "pg_reload_conf",
  "pg_rotate_logfile",
  "pg_log_backend_memory_contexts",
  // Take a session lock that outlives the transaction.
  "pg_advisory_lock",
  "pg_advisory_lock_shared",
  "pg_try_advisory_lock",
  "pg_try_advisory_lock_shared",
  // Write a file on the server.
  "lo_export",
  // Write-ahead log, backups, recovery and replication.
  "pg_switch_wal",
  "pg_create_restore_point",
  "pg_backup_start",
  "pg_backup_stop",
  "pg_promote",
  "pg_wal_replay_pause",
  "pg_wal_replay_resume",
  "pg_logical_emit_message",
  "pg_create_physical_replication_slot",
  "pg_create_logical_replication_slot",
  "pg_drop_replication_slot",
  "pg_copy_physical_replication_slot",
  "pg_copy_logical_replication_slot",
  "pg_replication_slot_advance",
  "pg_logical_slot_get_changes",
  "pg_logical_slot_get_binary_changes",
  "pg_replication_origin_advance",
  // Reset statistics that other sessions read.
  "pg_stat_reset",
  "pg_stat_reset_shared",
  "pg_stat_reset_single_table_counters",
  "pg_stat_reset_single_function_counters",
  "pg_stat_reset_slru",
  "pg_stat_reset_replication_slot",
  "pg_stat_reset_subscription_stats",
  // Change an index outside the transaction.
  "brin_summarize_new_values",
  "brin_summarize_range",
  "brin_desummarize_range",
  "gin_clean_pending_list",
];

/**
 * The routines and relations that make a statement exposed on a source with restricted columns (the card's
 * `exposing`), checked against the PostgreSQL 17 documentation. The routines run SQL text or read a table
 * named in a string: the XML mappings of tables, queries, cursors, schemas and databases (section 9.15.4),
 * ts_stat and ts_rewrite, which run a query given as text, tablefunc's crosstab and connectby, and dblink's
 * calls, among them dblink_build_sql_insert and dblink_build_sql_update, which read a local row by its key.
 * The others read a whole row or many values as one: row_to_json, to_json, to_jsonb, hstore and the
 * aggregates. A statement that reads a whole row of a restricted table names that table, so the rule on
 * tables already covers them; they are listed as the design asks. The relations are the statistics views,
 * whose most common values and histogram bounds are stored values of a column.
 */
const EXPOSING_ROUTINES = [
  "query_to_xml",
  "query_to_xmlschema",
  "query_to_xml_and_xmlschema",
  "cursor_to_xml",
  "cursor_to_xmlschema",
  "table_to_xml",
  "table_to_xmlschema",
  "table_to_xml_and_xmlschema",
  "schema_to_xml",
  "schema_to_xmlschema",
  "schema_to_xml_and_xmlschema",
  "database_to_xml",
  "database_to_xmlschema",
  "database_to_xml_and_xmlschema",
  "ts_stat",
  "ts_rewrite",
  "crosstab",
  "crosstab2",
  "crosstab3",
  "crosstab4",
  "connectby",
  "dblink",
  "dblink_exec",
  "dblink_open",
  "dblink_fetch",
  "dblink_send_query",
  "dblink_get_result",
  "dblink_build_sql_insert",
  "dblink_build_sql_update",
  "dblink_build_sql_delete",
  "row_to_json",
  "to_json",
  "to_jsonb",
  "hstore",
  "json_agg",
  "jsonb_agg",
  "json_object_agg",
  "jsonb_object_agg",
  "array_agg",
  "string_agg",
  "xmlagg",
];
const EXPOSING_RELATIONS = [
  "pg_stats",
  "pg_stats_ext",
  "pg_stats_ext_exprs",
  "pg_statistic",
  "pg_statistic_ext_data",
];
/**
 * A prepared statement outlives the transaction that is rolled back after each statement, so EXECUTE runs SQL
 * that an earlier statement named, and a DO block runs code in a string, whose errors can quote any value.
 */
const EXPOSING_STATEMENTS = ["EXECUTE", "DO"];

const splitName = (table: string) => {
  const parts = table.split(".");
  return parts.length > 1
    ? { schema: parts[0]!, table: parts.slice(1).join(".") }
    : { schema: null, table: parts[0]! };
};

/**
 * The columns of a result. Rows are read by position and returned as objects keyed by name, so two
 * columns with one name would leave one value where there were two: such a statement is refused.
 */
function columnsOf(fields: Field[]): Column[] {
  const seen = new Set<string>();
  for (const f of fields) {
    if (seen.has(f.name))
      throw new DbError({
        code: "OTHER",
        message: `the result has more than one column named ${f.name}: give each column a distinct alias (expr AS name)`,
      });
    seen.add(f.name);
  }
  return fields.map(columnOf);
}

/** Drop the settings that are absent: undefined, null, or the empty string pg-connection-string gives for a missing part. */
const present = (o: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(o).filter(
      ([, v]) => v !== undefined && v !== null && v !== "",
    ),
  );

/** How many marked functions and views the card's notes name one by one; the rest are counted. */
const EFFECT_NOTES = 20;

/** The card's notes on the functions and views found at sign-on (effects.ts), at most EFFECT_NOTES of them named. */
function effectNotes(effects: Effects): string[] {
  const all = [
    ...effects.views.map(
      (v) => `The view ${v.schema}.${v.name} is refused: ${v.why}.`,
    ),
    ...effects.functions.map(
      (f) => `The function ${f.schema}.${f.name} is refused: ${f.why}.`,
    ),
  ];
  if (all.length <= EFFECT_NOTES) return all;
  return [
    ...all.slice(0, EFFECT_NOTES),
    `${all.length - EFFECT_NOTES} more functions and views are refused for the same reasons; a refusal names the object and why.`,
  ];
}

export async function connectPostgres(cfg: PostgresConfig): Promise<Adapter> {
  const cap = cfg.statementTimeoutMs ?? 30_000;
  // The URL is parsed here rather than handed to node-postgres as connectionString, because node-postgres
  // lets the URL's parts win over the separate fields. Here the fields win, as PostgresConfig documents.
  let fromUrl: Record<string, unknown> = {};
  try {
    if (cfg.url) fromUrl = present({ ...parseIntoClientConfig(cfg.url) });
  } catch (e) {
    throw new SignOnError(
      cfg.name,
      `source ${cfg.name}: the url is not a PostgreSQL connection URL: ${(e as Error).message}`,
    );
  }
  const { user: urlUser, password: urlPassword, ...urlRest } = fromUrl;
  // The URL's credentials belong to the reader. The writer and its cancel client use only writer.user and writer.password.
  const readerAuth = present({
    user: cfg.user || urlUser,
    password: cfg.password || urlPassword,
  }) as { user?: string; password?: string };
  const writerCfg = cfg.writer;
  const writerAuth = writerCfg
    ? (present({ user: writerCfg.user, password: writerCfg.password }) as {
        user?: string;
        password?: string;
      })
    : undefined;
  const base: pg.PoolConfig = {
    ...(urlRest as pg.PoolConfig),
    ...(cfg.host ? { host: cfg.host } : {}),
    ...(cfg.port ? { port: cfg.port } : {}),
    ...(cfg.database ? { database: cfg.database } : {}),
    ...(cfg.ssl !== undefined ? { ssl: cfg.ssl as pg.PoolConfig["ssl"] } : {}),
    application_name: "normalform",
    connectionTimeoutMillis: cfg.connectTimeoutMs ?? 10_000,
  };
  const reader = new pg.Pool({
    ...base,
    ...readerAuth,
    max: cfg.poolSize ?? 4,
    // The second layer of read-only, at sign-on. The first is the identity; the third is each transaction.
    // standard_conforming_strings is pinned on because the guard's lexer reads a backslash in a plain
    // string literal as an ordinary character. A statement that turns it off is rolled back with its
    // transaction, and the setting cannot change how the statement that sets it was read.
    options:
      "-c default_transaction_read_only=on -c TimeZone=UTC -c standard_conforming_strings=on",
  });
  reader.on("error", () => {}); // an idle client that dies is replaced; the error surfaces on the next query
  // A pool signs on only when a client is first asked of it, so creating the writer pool here signs on as nobody.
  const writer = writerAuth
    ? new pg.Pool({
        ...base,
        ...writerAuth,
        max: 2,
        options: "-c TimeZone=UTC",
      })
    : undefined;
  writer?.on("error", () => {});
  // The backends with a statement in flight, per identity: a role may cancel only its own backends. A read
  // maps its backend's process id to the call id the runtime gave it, so cancel(callId) stops that read only.
  const readerInflight = new Map<number, string | undefined>();
  const writerInflight = new Set<number>();
  // Cancels still being sent, per reader backend. A backend is not given back to the pool until its cancel
  // has arrived, so that a late cancel cannot stop the next statement that runs on it.
  const cancelling = new Map<number, Promise<void>>();

  // The element type of every array type, by the array type's OID. It is read from pg_type at sign-on,
  // so an array of a type created later in the session arrives as PostgreSQL's array text. The array parser
  // splits elements at commas only, so an array whose element type has another delimiter (box uses ;) is left
  // out and also arrives as PostgreSQL's array text, rather than as wrongly split pieces.
  const elementOf = new Map<number, number>();
  const parserOf = (oid: number, format?: string) =>
    RAW.has(oid) || elementOf.has(oid)
      ? (v: string) => v
      : defaultParser(oid, format);
  const TYPES = { getTypeParser: parserOf };

  /** The wire value of each column of a result: an array becomes a JSON array of its elements' wire values. */
  function convertersOf(
    fields: Field[],
    columns: Column[],
  ): ((v: unknown) => unknown)[] {
    return fields.map((f, i) => {
      const elem = elementOf.get(f.dataTypeID);
      if (elem === undefined) return (v) => wire(v, columns[i]!);
      // An array column's type modifier is its element's, so numeric(10,2)[] keeps its scale.
      const ecol = columnOf({
        name: f.name,
        dataTypeID: elem,
        dataTypeModifier: f.dataTypeModifier,
      });
      const parse = parserOf(elem);
      // The parser yields nested arrays for more dimensions and null for a NULL element; it calls parse only for the others.
      return (v) =>
        v === null || v === undefined
          ? null
          : arrayParser.create(String(v), (s) => wire(parse(s), ecol)).parse();
    });
  }
  /**
   * The columns of each table, by the table's OID, read from pg_attribute, pg_class and pg_namespace the
   * first time a result names the OID and kept for the life of the adapter, because an OID names the same
   * relation for as long as it exists. Null: the relation is not a table (a view, a materialized view or a
   * composite type), so its columns get no origin.
   */
  const tableColumns = new Map<
    number,
    Map<number, { schema: string; table: string; column: string }> | null
  >();
  /** Fill each column's origin from the row description, on the client that ran the statement. */
  async function addOrigins(
    client: pg.PoolClient,
    fields: Field[],
    columns: Column[],
  ): Promise<void> {
    const missing = [
      ...new Set(
        fields
          .map((f) => f.tableID ?? 0)
          .filter((id) => id > 0 && !tableColumns.has(id)),
      ),
    ];
    if (missing.length) {
      const { rows } = await client.query(
        `SELECT c.oid, n.nspname, c.relname, c.relkind, a.attnum, a.attname
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
         WHERE c.oid = ANY($1::oid[])`,
        [missing],
      );
      for (const id of missing) tableColumns.set(id, null);
      for (const r of rows) {
        // Ordinary, partitioned and foreign tables. A view's or a materialized view's column is not a stored
        // column of a table, so it gets no origin, and a statement exposed to a restricted column refuses it.
        if (!["r", "p", "f"].includes(String(r.relkind)) || r.attnum === null)
          continue;
        const oid = Number(r.oid);
        let cols = tableColumns.get(oid);
        if (!cols) {
          cols = new Map();
          tableColumns.set(oid, cols);
        }
        cols.set(Number(r.attnum), {
          schema: String(r.nspname),
          table: String(r.relname),
          column: String(r.attname),
        });
      }
    }
    fields.forEach((f, i) => {
      // Column number 0 is a whole row, which has no origin.
      const origin = f.columnID
        ? tableColumns.get(f.tableID ?? 0)?.get(f.columnID)
        : undefined;
      if (origin) columns[i]!.origin = { ...origin };
    });
  }

  /** Rows as objects keyed by column name, read by position. */
  function shape(
    fields: Field[],
    rows: unknown[][],
  ): { columns: Column[]; rows: Record<string, unknown>[] } {
    const columns = columnsOf(fields);
    const convert = convertersOf(fields, columns);
    return {
      columns,
      rows: rows.map((r) =>
        Object.fromEntries(columns.map((c, i) => [c.name, convert[i]!(r[i])])),
      ),
    };
  }

  /** Cancel reader backends, and remember each cancel until it has been sent. */
  function cancelReaders(pids: number[]): Promise<void> {
    const sent = cancelPids(pids, readerAuth);
    for (const pid of pids) {
      const all = Promise.all([cancelling.get(pid), sent]).then(() => {});
      cancelling.set(pid, all);
      void all.then(() => {
        if (cancelling.get(pid) === all) cancelling.delete(pid);
      });
    }
    return sent;
  }

  /** A read on a pooled reader connection, in a read-only transaction that is always rolled back. */
  async function onReader<T>(
    timeoutMs: number,
    fn: (c: pg.PoolClient) => Promise<T>,
    callId?: string,
  ): Promise<T> {
    const client = await reader.connect().catch(rethrow);
    const pid = (client as unknown as { processID: number }).processID;
    const ms = Math.max(1, Math.min(cap, Math.floor(timeoutMs)));
    let broken: unknown;
    readerInflight.set(pid, callId);
    const timer = setTimeout(
      () => void cancelReaders([pid]),
      ms + TIMEOUT_GRACE_MS,
    );
    try {
      await client.query(
        `BEGIN TRANSACTION READ ONLY; SET LOCAL statement_timeout = ${ms}`,
      );
      return await fn(client);
    } catch (e) {
      throw mapError(e);
    } finally {
      clearTimeout(timer);
      readerInflight.delete(pid);
      await cancelling.get(pid);
      try {
        await client.query("ROLLBACK");
      } catch (e) {
        broken = e;
      }
      client.release(broken as Error | undefined);
    }
  }

  /** Cancel backends of one identity, signed on as that identity. With no backend in flight nothing signs on. */
  async function cancelPids(
    pids: number[],
    auth: { user?: string; password?: string },
  ) {
    if (!pids.length) return;
    const c = new pg.Client({ ...base, ...auth });
    try {
      await c.connect();
      await c.query(
        "SELECT pg_cancel_backend(pid) FROM unnest($1::int[]) AS pid",
        [pids],
      );
    } catch {
      /* the statement may already be gone */
    } finally {
      await c.end().catch(() => {});
    }
  }

  /**
   * Refuse, before it is sent, a statement that the adapter cannot carry or that acts outside the transaction: a
   * COPY to STDOUT or from STDIN, whose data stream the cursor cannot read (a COPY ... TO STDOUT once crashed the
   * whole process inside the pg driver), and a statement that names a view or calls a function found at sign-on to
   * act outside the transaction (effects.ts). Other forms of COPY, such as TO PROGRAM, reach the server, which
   * refuses them to the reading identity. The check runs in every mode and on both identities, because a read in
   * propose or apply mode and a proposed write also run in a transaction that is rolled back.
   */
  function refuseOutside(text: string): void {
    const tokens = lex(text, { quote: '"', dollarQuotes: true });
    if (
      leadingKeywords(tokens).some((k) => k[0] === "COPY") &&
      tokens.some(
        (t) =>
          t.kind === "word" && !t.quoted && /^(stdout|stdin)$/i.test(t.text),
      )
    )
      throw new DbError({
        code: "OTHER",
        message:
          "COPY to STDOUT or from STDIN is not supported: its data does not arrive as rows. Read the rows with SELECT instead",
      });
    const hit = statementActsOutside(tokens, effects, (name) =>
      cutName(
        { identifiers: { maxBytes: identifierBytes } } as DialectCard,
        name,
      ),
    );
    if (hit)
      throw new DbError({
        code: "READ_ONLY",
        message: `${hit.schema}.${hit.name} is a ${hit.kind} whose effect can outlive the transaction (${hit.why}), so nf refuses a statement that ${hit.kind === "view" ? "names" : "calls"} it`,
      });
  }

  /** A read on the read path. With `origins`, each column's origin is filled after the cursor is closed, on the same client. */
  const read = async (
    text: string,
    params: unknown[],
    maxRows: number,
    timeoutMs: number,
    callId?: string,
    origins = false,
  ): Promise<ExecuteResult> => {
    refuseOutside(text);
    return onReader(
      timeoutMs,
      async (client) => {
        const cursor = client.query(
          new Cursor(
            text,
            params as unknown[],
            { types: TYPES, rowMode: "array" } as never,
          ),
        );
        let got: { rows: unknown[][]; fields: Field[] };
        try {
          got = await new Promise<{ rows: unknown[][]; fields: Field[] }>(
            (ok, no) =>
              // pg-cursor takes a count that fits in 32 bits, so a larger limit, or none, reads at most a billion rows.
              cursor.read(
                Number.isFinite(maxRows)
                  ? Math.min(maxRows + 1, 1_000_000_000)
                  : 1_000_000_000,
                (err, rows, result) =>
                  err
                    ? no(err)
                    : ok({
                        rows: rows as unknown as unknown[][],
                        fields:
                          (result as unknown as { fields: Field[] })?.fields ??
                          [],
                      }),
              ),
          );
        } finally {
          await cursor.close().catch(() => {});
        }
        const truncated = got.rows.length > maxRows;
        const shaped = shape(
          got.fields,
          truncated ? got.rows.slice(0, maxRows) : got.rows,
        );
        if (origins) await addOrigins(client, got.fields, shaped.columns);
        return { ...shaped, truncated };
      },
      callId,
    );
  };
  const all = async (text: string, params: unknown[] = []) =>
    (await read(text, params, Infinity, cap)).rows;

  // Sign on, and find out who we are and what that identity may do.
  let who: Record<string, unknown>;
  /** The functions and views of this database that act outside the transaction (effects.ts), read at sign-on. */
  let effects: Effects = { functions: [], views: [] };
  /** The server's identifier length in bytes, read at sign-on; PostgreSQL cuts a longer name to it. */
  let identifierBytes = 63;
  try {
    [who] = (
      await reader.query(`
      SELECT current_user AS "user", r.rolsuper AS superuser, current_setting('server_version') AS version,
        current_setting('max_identifier_length')::int AS max_identifier_length,
        pg_has_role(current_user, 'pg_execute_server_program', 'MEMBER') AS server_program,
        pg_has_role(current_user, 'pg_write_server_files', 'MEMBER') AS write_files,
        pg_has_role(current_user, 'pg_read_server_files', 'MEMBER') AS read_files,
        has_database_privilege(current_database(), 'CREATE') AS create_schema,
        EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema' AND has_schema_privilege(n.oid, 'CREATE')) AS create_table,
        EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
                  AND (has_table_privilege(c.oid, 'INSERT') OR has_table_privilege(c.oid, 'UPDATE')
                       OR has_table_privilege(c.oid, 'DELETE') OR has_table_privilege(c.oid, 'TRUNCATE'))) AS write_table
      FROM pg_roles r WHERE r.rolname = current_user`)
    ).rows as Record<string, unknown>[] as [Record<string, unknown>];
    for (const r of (
      await reader.query(
        "SELECT typarray, oid FROM pg_type WHERE typarray <> 0 AND typdelim = ','",
      )
    ).rows)
      elementOf.set(Number(r.typarray), Number(r.oid));
    identifierBytes = Number(who.max_identifier_length) || 63;
    effects = classifyEffects(
      (await reader.query(EFFECTS_FUNCTIONS_SQL)).rows as FunctionRow[],
      (await reader.query(EFFECTS_VIEWS_SQL)).rows as ViewRow[],
      SIDE_EFFECT_ROUTINES,
    );
  } catch (e) {
    await reader.end().catch(() => {});
    await writer?.end().catch(() => {});
    throw new SignOnError(
      cfg.name,
      `source ${cfg.name}: sign-on failed: ${reasonOf(e)}`,
    );
  }
  const unsafe = [
    ...(who.superuser ? ["superuser"] : []),
    ...(who.server_program ? ["pg_execute_server_program"] : []),
    ...(who.write_files ? ["pg_write_server_files"] : []),
    ...(who.read_files ? ["pg_read_server_files"] : []),
  ];
  const writes = [
    ...(who.write_table
      ? ["INSERT, UPDATE, DELETE or TRUNCATE on a table"]
      : []),
    ...(who.create_table ? ["CREATE in a schema"] : []),
    ...(who.create_schema ? ["CREATE on the database"] : []),
  ];
  const identity: Identity = {
    user: String(who.user),
    safe: unsafe.length === 0,
    canWrite: writes.length > 0 || unsafe.length > 0,
    reasons: [...unsafe, ...writes],
  };
  const version = String(who.version);

  const card: DialectCard = {
    contract: "1.1",
    engine: "postgresql",
    version,
    level: writer ? 3 : 2,
    parameters: { style: "numbered" },
    // PostgreSQL cuts a longer name to max_identifier_length bytes (63 unless the server was built otherwise).
    identifiers: {
      quote: '"',
      unquotedFold: "lower",
      maxBytes: Number(who.max_identifier_length),
    },
    limit: "limit",
    catalog: "pg_catalog and information_schema",
    features: {
      describe: true,
      describeExpressionTypes: true,
      exactDecimal: true,
      rowEstimate: true,
      returning: true,
      readOnly: "transaction",
      concurrentStatements: false,
      columnOrigin: true,
    },
    // Each statement runs alone in a read-only transaction that is rolled back, which undoes any setting
    // it changes, so no SET statement needs refusing. DO is listed because its body is a string that the
    // guard does not read, so a listed routine could run inside it.
    guard: {
      sideEffectRoutines: SIDE_EFFECT_ROUTINES,
      sessionStatements: ["DO"],
    },
    exposing: {
      routines: EXPOSING_ROUTINES,
      relations: EXPOSING_RELATIONS,
      statements: EXPOSING_STATEMENTS,
    },
    notes: [
      "Unquoted names fold to lower case; a quoted name must match the stored case.",
      "A WITH clause can hold INSERT, UPDATE or DELETE. Only the read-only transaction refuses it.",
      "One statement per call: the extended protocol refuses text with several statements.",
      "In observe mode the bridge refuses a statement that calls a routine on guard.sideEffectRoutines, such as dblink or pg_advisory_lock, and a DO block. At sign-on the adapter also finds the functions the reading identity may execute that call a listed routine, read a view that does, run dynamic SQL, or are written in an untrusted language or in C outside an extension, and the views it may select whose definition calls or reads one; it refuses a statement that calls such a function or names such a view, in every mode. A routine reached in any other way, such as through a trigger or an operator, is not checked; the identity's privileges guard those.",
      ...effectNotes(effects),
      "COPY to STDOUT or from STDIN is refused on the read path, because its data does not arrive as rows.",
      "numeric arrives as a string; bigint arrives as a string when it does not fit a JavaScript number.",
      "timestamptz arrives in UTC with a Z; timestamp without time zone arrives with no zone. Both keep PostgreSQL's fractional digits.",
      'A date or timestamp that PostgreSQL writes as infinity, -infinity or with BC arrives as PostgreSQL\'s own text, such as "0044-03-15 BC".',
      'real and double precision NaN, Infinity and -Infinity arrive as the strings "NaN", "Infinity" and "-Infinity".',
      "An array arrives as a JSON array (nested for more dimensions) whose elements follow the rules above; its column type is unknown.",
      'An array of box, or of any type whose array delimiter is not a comma, arrives as PostgreSQL\'s array text, such as "{(1,1),(0,0);(3,3),(2,2)}"; its column type is unknown.',
    ],
  };

  const catalog = {
    async schemas(): Promise<CatalogSchema[]> {
      return (
        await all(`SELECT nspname AS schema, nspname = current_schema() AS is_default FROM pg_namespace
        WHERE nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema' AND has_schema_privilege(oid, 'USAGE') ORDER BY 1`)
      ).map((r) => ({
        schema: String(r.schema),
        default: r.is_default === true,
      }));
    },
    async tables(schema?: string): Promise<CatalogTable[]> {
      return (
        await all(
          `SELECT n.nspname AS schema, c.relname AS name, c.relkind AS kind, c.reltuples AS rows
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = COALESCE($1, current_schema()) AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
        ORDER BY 2`,
          [schema ?? null],
        )
      ).map((r) => ({
        schema: String(r.schema),
        name: String(r.name),
        kind: r.kind === "v" || r.kind === "m" ? "view" : "table",
        rows:
          r.rows === null || Number(r.rows) < 0
            ? null
            : Math.round(Number(r.rows)),
      }));
    },
    async columns(table: string): Promise<CatalogColumn[]> {
      const t = splitName(table);
      const pk = new Set(
        (await catalog.keys(table)).find((k) => k.kind === "primary")
          ?.columns ?? [],
      );
      const rows = await all(
        `SELECT n.nspname AS schema, c.relname AS table, a.attname AS name, a.attnum AS position,
          a.atttypid AS oid, a.atttypmod AS typmod, format_type(a.atttypid, a.atttypmod) AS native, NOT a.attnotnull AS nullable,
          pg_get_expr(d.adbin, d.adrelid) AS "default"
        FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE n.nspname = COALESCE($1, current_schema()) AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY a.attnum`,
        [t.schema, t.table],
      );
      return rows.map((r) => {
        const col = columnOf({
          name: String(r.name),
          dataTypeID: Number(r.oid),
          dataTypeModifier: Number(r.typmod),
        });
        return {
          schema: String(r.schema),
          table: String(r.table),
          name: String(r.name),
          position: Number(r.position),
          type: col.type,
          nativeType: String(r.native),
          scale: col.scale ?? null,
          nullable: r.nullable === true,
          default: (r.default as string | null) ?? null,
          primaryKey: pk.has(String(r.name)),
        };
      });
    },
    async keys(table: string): Promise<CatalogKey[]> {
      const t = splitName(table);
      const rows = await all(
        `
        SELECT n.nspname AS schema, c.relname AS table, con.contype, con.conname, fn.nspname AS ref_schema, fc.relname AS ref_table,
          (SELECT array_agg(a.attname::text ORDER BY u.ord) FROM unnest(con.conkey) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = u.attnum) AS cols,
          (SELECT array_agg(a.attname::text ORDER BY u.ord) FROM unnest(con.confkey) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = u.attnum) AS ref_cols
        FROM pg_constraint con JOIN pg_class c ON c.oid = con.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        LEFT JOIN pg_class fc ON fc.oid = con.confrelid LEFT JOIN pg_namespace fn ON fn.oid = fc.relnamespace
        WHERE n.nspname = COALESCE($1, current_schema()) AND c.relname = $2 AND con.contype IN ('p', 'f', 'u')
        ORDER BY con.contype DESC, con.conname`,
        [t.schema, t.table],
      );
      return rows.map((r) => ({
        schema: String(r.schema),
        table: String(r.table),
        kind: ({ p: "primary", f: "foreign", u: "unique" } as const)[
          r.contype as "p" | "f" | "u"
        ],
        name: (r.conname as string) ?? null,
        columns: (r.cols as string[]) ?? [],
        references:
          r.contype === "f"
            ? {
                schema: String(r.ref_schema),
                table: String(r.ref_table),
                columns: (r.ref_cols as string[]) ?? [],
              }
            : null,
      }));
    },
  };

  const adapter: Adapter = {
    name: cfg.name,
    card,
    identity,
    fragments: {
      bucket: (unit, expr) =>
        `to_char(${expr}, '${({ year: "YYYY", month: "YYYY-MM", day: "YYYY-MM-DD" } as const)[unit]}')`,
      decimal: (expr, scale) => `CAST(${expr} AS DECIMAL(38, ${scale}))`,
    },
    async describe(text) {
      const client = await reader.connect().catch(rethrow);
      try {
        const d = new Describe(text);
        client.query(d as never);
        return columnsOf(await d.done.catch(rethrow));
      } finally {
        client.release();
      }
    },
    execute: (text, params, { maxRows, timeoutMs, callId }) =>
      read(text, params, maxRows, timeoutMs, callId, true),
    async explain(text, params) {
      const rows = (await read(`EXPLAIN (FORMAT JSON) ${text}`, params, 1, cap))
        .rows;
      const raw = rows[0]?.["QUERY PLAN"];
      const plan = typeof raw === "string" ? JSON.parse(raw) : raw;
      const n = (plan as { Plan?: { "Plan Rows"?: number } }[] | undefined)?.[0]
        ?.Plan?.["Plan Rows"];
      return {
        estimatedRows: typeof n === "number" ? n : null,
        plan: JSON.stringify(plan),
      };
    },
    catalog,
    ...(writer && writerCfg
      ? {
          writerUser: writerCfg.user,
          async transaction<T>(
            fn: (tx: Transaction) => Promise<T>,
            { commit, timeoutMs }: { commit: boolean; timeoutMs: number },
          ): Promise<T> {
            // The writer signs on here, the first time a transaction needs it, so that a wrong writer
            // password fails the change that needs the writer and not a run that only reads.
            const client = await writer.connect().catch((e: Error) => {
              const sqlstate = (e as { code?: unknown }).code;
              throw new DbError({
                code: "SIGN_ON_FAILED",
                message: `source ${cfg.name}: sign-on of the writer ${writerCfg.user} failed: ${reasonOf(e)}`,
                ...(e instanceof pg.DatabaseError &&
                typeof sqlstate === "string"
                  ? { sqlstate }
                  : {}),
              });
            });
            const pid = (client as unknown as { processID: number }).processID;
            const ms = Math.max(1, Math.min(cap, Math.floor(timeoutMs)));
            let broken: unknown;
            writerInflight.add(pid);
            try {
              await client.query(`BEGIN; SET LOCAL statement_timeout = ${ms}`);
              const tx: Transaction = {
                async execute(text, params) {
                  refuseOutside(text);
                  const r = await client
                    .query({
                      text,
                      values: params,
                      types: TYPES,
                      rowMode: "array",
                      queryMode: "extended",
                    } as pg.QueryArrayConfig)
                    .catch(rethrow);
                  const shaped = shape(r.fields as Field[], r.rows);
                  // The runtime tokenizes a proposed change's samples by these origins, as it does a read's result.
                  await addOrigins(
                    client,
                    r.fields as Field[],
                    shaped.columns,
                  ).catch(rethrow);
                  // A rule on the table a write names can replace the write, and its RETURNING with it, while the
                  // row description still names that table's columns: the values may come from another table. So
                  // a result from a table with rules has no origins, and the runtime withholds it. The check is
                  // made on every write, because a rule can be created after the adapter connected.
                  const ids = [
                    ...new Set(
                      (r.fields as Field[])
                        .map((f) => f.tableID ?? 0)
                        .filter((id) => id > 0),
                    ),
                  ];
                  if (
                    ids.length &&
                    (
                      await client
                        .query(
                          "SELECT 1 FROM pg_class WHERE oid = ANY($1::oid[]) AND relhasrules",
                          [ids],
                        )
                        .catch(rethrow)
                    ).rowCount
                  )
                    for (const c of shaped.columns) delete c.origin;
                  return {
                    ...shaped,
                    truncated: false,
                    affectedRows: r.rowCount ?? undefined,
                  };
                },
              };
              const out = await fn(tx);
              await client.query(commit ? "COMMIT" : "ROLLBACK");
              return out;
            } catch (e) {
              await client.query("ROLLBACK").catch((err) => (broken = err));
              throw mapError(e);
            } finally {
              writerInflight.delete(pid);
              client.release(broken as Error | undefined);
            }
          },
        }
      : {}),
    // With a call id, only the read that runs for that call. With none, every statement in flight, the
    // writer's included.
    cancel: async (callId?: string) => {
      if (callId !== undefined) {
        await cancelReaders(
          [...readerInflight]
            .filter(([, id]) => id === callId)
            .map(([pid]) => pid),
        );
        return;
      }
      await Promise.all([
        cancelReaders([...readerInflight.keys()]),
        ...(writerAuth ? [cancelPids([...writerInflight], writerAuth)] : []),
      ]);
    },
    async close() {
      await Promise.all([
        reader.end().catch(() => {}),
        writer?.end().catch(() => {}),
      ]);
    },
  };
  return adapter;
}
