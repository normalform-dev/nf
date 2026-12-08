// An engine profile: everything the mapepire adapter does differently for one engine, as data and a few small
// functions. The adapter (../index.ts) is the same for every engine; it asks the profile for the JDBC URL and
// driver properties, the identity check, the dialect card, the fragments, explain, and how to map columns,
// values and errors.
import type {
  Column,
  DialectCard,
  ErrorCode,
  Identity,
  PortableType,
} from "../../../../spec/adapter.js";
import { lex } from "../../../runtime/lexer.js";
import type { MapepireColumn, MapepireDbInfo } from "../client.js";

/** The fields of a `type: mapepire` source that a profile reads. */
export interface ProfileConfig {
  name: string;
  /** A JDBC URL. When it is absent, the profile builds one from host, port and database. */
  url?: string;
  host?: string;
  port?: number;
  database?: string;
  /** Db2 for i: the library that unqualified names resolve to. */
  library?: string;
  allowWritableReader?: boolean;
}

/** Run a statement on the read path and return its rows as arrays in column order. */
export type ReadRows = (
  text: string,
  params?: unknown[],
) => Promise<unknown[][]>;

export interface SignOn {
  identity: Identity;
  /** The engine's version, for the card. */
  version: string;
  /** The schema that an unqualified name resolves to. */
  defaultSchema: string;
  /**
   * What the catalog calls the level above a table: a schema (the default), a JDBC catalog, as on MySQL, where
   * a database is a catalog, or nothing, as on SQLite, where every table is in defaultSchema.
   */
  namespace?: "schema" | "catalog" | "none";
  /** What the driver said about the database, for a profile that builds its card from it. */
  info?: MapepireDbInfo;
}

export interface EngineProfile {
  engine: "db2i" | "postgresql" | "jdbc";
  /** The file name of the JDBC driver jar in the folder that scripts/build-mapepire.sh writes. */
  driverJar: string;
  /** The JDBC URL prefix this profile accepts in a source's url. */
  urlPrefix: string;
  /** Check the source's fields; return a message for the first problem, or null. */
  problem(cfg: ProfileConfig): string | null;
  url(cfg: ProfileConfig): string;
  /** Driver properties of the read path, which make the connection refuse writes where the driver can. */
  readerProps(cfg: ProfileConfig): Record<string, string | number | boolean>;
  writerProps(cfg: ProfileConfig): Record<string, string | number | boolean>;
  /** INSERT, UPDATE and DELETE ... RETURNING, which propose needs: without it the profile has no write path. */
  returning: boolean;
  /**
   * The highest level the profile can reach. A profile that cannot make the engine refuse a write on the read path
   * is level 1, whatever the source's writer.
   */
  maxLevel?: 1;
  /** Ask the driver to make the read path's connection read-only, on top of the profile's own properties. */
  readOnlyHint?: boolean;
  /**
   * Who signed on and what that identity may do. Runs on the read path, before any script call. `info` reads the
   * driver's DatabaseMetaData.
   */
  signOn(
    read: ReadRows,
    cfg: ProfileConfig,
    info?: () => Promise<MapepireDbInfo>,
  ): Promise<SignOn>;
  card(version: string, level: 1 | 2 | 3, signOn?: SignOn): DialectCard;
  fragments: {
    bucket(unit: "year" | "month" | "day", expr: string): string;
    decimal(expr: string, scale: number): string;
  };
  /** The fragments for the engine that signed on, for a profile whose fragments depend on it. */
  fragmentsOf?(signOn: SignOn): EngineProfile["fragments"];
  /** The optimizer's estimate, or null with a plan text where the engine gives none cheaply. */
  explain(
    read: ReadRows,
    text: string,
    params: unknown[],
  ): Promise<{ estimatedRows: number | null; plan: string }>;
  /**
   * Refuse a statement the adapter cannot run safely on this engine. The adapter asks before every statement a
   * script sends, on every path and in every mode. Returns the error to throw, or null.
   */
  refuse?(
    text: string,
    quote?: '"' | "`" | "[",
  ): { code: ErrorCode; message: string } | null;
  /** The name a result column has in a row. */
  columnName(label: string): string;
  /** The common error code of an engine error, given the statement that failed when there was one. */
  errorCode(
    sqlstate: string | undefined,
    sqlCode: number | undefined,
    text?: string,
    message?: string,
  ): ErrorCode;
  /** The position and candidate names an engine writes into its message, when it does. */
  errorDetail?(
    message: string,
    params: unknown[],
  ): { position?: number; candidates?: string[] };
}

/**
 * The refusal of a JDBC escape clause, such as {call X} or {fn F()}, outside string literals, quoted names and
 * comments. jt400 and pgjdbc both rewrite an escape before the engine sees the statement, so {call X} reaches the
 * engine as a CALL that the bridge's guard, which reads the statement as written, does not see. Neither engine's
 * own SQL has a brace outside a string, so a profile refuses every one.
 */
export function jdbcEscape(
  text: string,
  dollarQuotes: boolean,
  quote: '"' | "`" | "[" = '"',
): { code: ErrorCode; message: string } | null {
  return lex(text, { quote, dollarQuotes }).some(
    (t) => t.kind === "punct" && (t.text === "{" || t.text === "}"),
  )
    ? {
        code: "SYNTAX",
        message:
          "a JDBC escape clause, such as {call ...} or {fn ...}, cannot be used through the mapepire adapter: write the statement in the engine's own SQL",
      }
    : null;
}

/** The portable type of a JDBC column, from its java.sql.Types code and the driver's type name. */
export function portableType(jdbcType: number, typeName: string): PortableType {
  switch (jdbcType) {
    case -7: // BIT: pgjdbc's bool
    case 16: // BOOLEAN
      return "boolean";
    case -6: // TINYINT
    case 5: // SMALLINT
    case 4: // INTEGER
    case -5: // BIGINT
      return "integer";
    case 2: // NUMERIC
    case 3: // DECIMAL
      return "decimal";
    case 6: // FLOAT
    case 7: // REAL
    case 8: // DOUBLE
      return "float";
    case 1: // CHAR
    case 12: // VARCHAR
    case -1: // LONGVARCHAR
    case -15: // NCHAR
    case -9: // NVARCHAR
    case -16: // LONGNVARCHAR
    case 2005: // CLOB
    case 2011: // NCLOB
    case 92: // TIME: there is no portable time type
    case 2013: // TIME_WITH_TIMEZONE
    case 2009: // SQLXML
    case -8: // ROWID
      return "text";
    case 91: // DATE
      return "date";
    case 93: // TIMESTAMP
    case 2014: // TIMESTAMP_WITH_TIMEZONE
      return "timestamp";
    case -2: // BINARY
    case -3: // VARBINARY
    case -4: // LONGVARBINARY
    case 2004: // BLOB
      return "bytes";
    default: {
      // OTHER (1111) and the rest: drivers put json, jsonb and uuid here.
      const t = typeName.toLowerCase();
      if (t === "json" || t === "jsonb") return "json";
      if (t === "uuid") return "text";
      return "unknown";
    }
  }
}

/** A result column in the contract's shape. */
export function columnOf(c: MapepireColumn, name: string): Column {
  const type = portableType(c.jdbcType, c.type);
  const col: Column = { name, type, nativeType: c.type || null };
  // pgjdbc reports an unconstrained numeric with precision 0; it has no declared scale.
  if (type === "decimal" && c.precision > 0) col.scale = c.scale;
  return col;
}

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
// "2025-01-31 10:00:00.123456" and "2025-01-31 10:00:00+00" (pgjdbc, in UTC) or "-06" or "+05:30".
const TIMESTAMP =
  /^(\d{4,}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)(?:([+-])(\d{2})(?::?(\d{2}))?)?$/;

/** The portable wire value of one value of a column (see spec/adapter.d.ts). */
export function wireValue(v: unknown, col: Column): unknown {
  if (v === null || v === undefined) return null;
  switch (col.type) {
    case "integer": {
      if (typeof v === "number") return v;
      const b = BigInt(String(v));
      return b <= MAX_SAFE && b >= -MAX_SAFE ? Number(b) : b.toString();
    }
    case "decimal":
      return String(v);
    case "timestamp": {
      const s = String(v);
      const m = TIMESTAMP.exec(s);
      if (!m) return s;
      const [, date, time, sign, hh, mm] = m;
      if (!sign) return `${date}T${time}`;
      return hh === "00" && (mm ?? "00") === "00"
        ? `${date}T${time}Z`
        : `${date}T${time}${sign}${hh}:${mm ?? "00"}`;
    }
    case "json":
      if (typeof v !== "string") return v;
      try {
        return JSON.parse(v);
      } catch {
        return v;
      }
    default:
      return v;
  }
}
