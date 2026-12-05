// PostgreSQL through pgjdbc. This profile is a test bed that compares the JDBC path with the native adapter; it is
// not a supported way to reach PostgreSQL. The read path matches the native adapter's: the session starts with
// default_transaction_read_only on, the reader runs with autocommit off, and the adapter rolls back after every
// statement, so a statement runs alone in a read-only transaction that is rolled back.
import type {
  DialectCard,
  ErrorCode,
  Identity,
} from "../../../../spec/adapter.js";
import { lex } from "../../../runtime/lexer.js";
import { SIDE_EFFECT_ROUTINES } from "../../postgres/index.js";
import {
  type EngineProfile,
  jdbcEscape,
  type ProfileConfig,
  type ReadRows,
} from "./profile.js";

const IDENTITY_SQL = `
  SELECT current_user, r.rolsuper, current_setting('server_version'), current_schema(),
    pg_has_role(current_user, 'pg_execute_server_program', 'MEMBER'),
    pg_has_role(current_user, 'pg_write_server_files', 'MEMBER'),
    pg_has_role(current_user, 'pg_read_server_files', 'MEMBER'),
    has_database_privilege(current_database(), 'CREATE'),
    EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema' AND has_schema_privilege(n.oid, 'CREATE')),
    EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
              AND (has_table_privilege(c.oid, 'INSERT') OR has_table_privilege(c.oid, 'UPDATE')
                   OR has_table_privilege(c.oid, 'DELETE') OR has_table_privilege(c.oid, 'TRUNCATE')))
  FROM pg_roles r WHERE r.rolname = current_user`;

const position = /\n\s*Position: (\d+)/;
const hint = /Perhaps you meant to reference the column "([^"]+)"/;

export const postgresql: EngineProfile = {
  engine: "postgresql",
  driverJar: "postgresql.jar",
  urlPrefix: "jdbc:postgresql:",
  problem(cfg: ProfileConfig) {
    if (!cfg.url && !cfg.host)
      return "give host and database, or url (jdbc:postgresql://<host>:<port>/<database>)";
    if (!cfg.url && !cfg.database) return "give database";
    return null;
  },
  url: (cfg) =>
    cfg.url ||
    `jdbc:postgresql://${cfg.host}:${cfg.port ?? 5432}/${cfg.database}`,
  readerProps: () => ({
    // standard_conforming_strings is pinned on because the guard's lexer reads a backslash in a plain string
    // literal as an ordinary character; a statement that turns it off is rolled back with its transaction.
    options:
      "-c default_transaction_read_only=on -c TimeZone=UTC -c standard_conforming_strings=on",
  }),
  writerProps: () => ({ options: "-c TimeZone=UTC" }),
  returning: true,
  async signOn(read: ReadRows) {
    const [row] = await read(IDENTITY_SQL);
    const [
      user,
      superuser,
      version,
      schema,
      program,
      writeFiles,
      readFiles,
      createSchema,
      createTable,
      writeTable,
    ] = row ?? [];
    const unsafe = [
      ...(superuser ? ["superuser"] : []),
      ...(program ? ["pg_execute_server_program"] : []),
      ...(writeFiles ? ["pg_write_server_files"] : []),
      ...(readFiles ? ["pg_read_server_files"] : []),
    ];
    const writes = [
      ...(writeTable ? ["INSERT, UPDATE, DELETE or TRUNCATE on a table"] : []),
      ...(createTable ? ["CREATE in a schema"] : []),
      ...(createSchema ? ["CREATE on the database"] : []),
    ];
    const identity: Identity = {
      user: String(user),
      safe: unsafe.length === 0,
      canWrite: writes.length > 0 || unsafe.length > 0,
      reasons: [...unsafe, ...writes],
    };
    return {
      identity,
      version: String(version),
      defaultSchema: String(schema ?? "public"),
    };
  },
  card(version: string, level: 2 | 3): DialectCard {
    return {
      contract: "1.0",
      engine: "postgresql",
      version,
      level,
      parameters: { style: "question" },
      identifiers: { quote: '"', unquotedFold: "lower" },
      limit: "limit",
      catalog:
        "pg_catalog and information_schema, through JDBC DatabaseMetaData",
      features: {
        describe: true,
        describeExpressionTypes: true,
        exactDecimal: true,
        rowEstimate: true,
        returning: true,
        readOnly: "transaction",
        concurrentStatements: false,
      },
      // The same lists as the native adapter, for the same reason: each statement runs alone in a read-only
      // transaction that is rolled back, which undoes a SET, set_config and pg_notify.
      guard: {
        sideEffectRoutines: SIDE_EFFECT_ROUTINES,
        sessionStatements: ["DO"],
      },
      notes: [
        "This is PostgreSQL through pgjdbc and the Mapepire server, a test bed for the JDBC path. Use the postgres source type to reach PostgreSQL.",
        "Parameters are ? markers, so the jsonb operators ?, ?| and ?& cannot be written; use jsonb_exists, jsonb_exists_any and jsonb_exists_all.",
        "A dollar-quoted string ($$...$$) is refused, because the guard reads statements with ? parameters without dollar quoting. So is a JDBC escape clause such as {fn ...}, which pgjdbc rewrites before PostgreSQL sees it.",
        "Unquoted names fold to lower case; a quoted name must match the stored case.",
        "numeric arrives as a string; bigint arrives as a string when it does not fit a JavaScript number.",
        "timestamptz arrives in UTC with a Z; timestamp without time zone arrives with no zone.",
        'An array arrives as PostgreSQL\'s array text, such as "{1,2}"; its column type is unknown.',
        "In observe mode the bridge refuses a statement that calls a routine on guard.sideEffectRoutines, and a DO block.",
      ],
    };
  },
  fragments: {
    bucket: (unit, expr) =>
      `to_char(${expr}, '${({ year: "YYYY", month: "YYYY-MM", day: "YYYY-MM-DD" } as const)[unit]}')`,
    decimal: (expr, scale) => `CAST(${expr} AS DECIMAL(38, ${scale}))`,
  },
  async explain(read: ReadRows, text: string, params: unknown[]) {
    const [row] = await read(`EXPLAIN (FORMAT JSON) ${text}`, params);
    const raw = row?.[0];
    const plan = typeof raw === "string" ? JSON.parse(raw) : raw;
    const n = (plan as { Plan?: { "Plan Rows"?: number } }[] | undefined)?.[0]
      ?.Plan?.["Plan Rows"];
    return {
      estimatedRows: typeof n === "number" ? n : null,
      plan: JSON.stringify(plan),
    };
  },
  refuse(text: string) {
    // The bridge's guard reads a statement as the card's parameter style says, and with ? parameters it does not
    // know dollar quoting, which pgjdbc and PostgreSQL do. A statement that reads differently with dollar quoting
    // could hide a call from the guard, so it is refused. So is a JDBC escape, which pgjdbc rewrites.
    const plain = JSON.stringify(
      lex(text, { quote: '"', dollarQuotes: false }),
    );
    const dollar = JSON.stringify(
      lex(text, { quote: '"', dollarQuotes: true }),
    );
    if (plain !== dollar)
      return {
        code: "SYNTAX",
        message:
          "a dollar-quoted string ($$...$$) cannot be used through the mapepire adapter; use a standard string literal",
      };
    return jdbcEscape(text, false);
  },
  columnName: (label) => label,
  errorCode(sqlstate: string | undefined): ErrorCode {
    const s = sqlstate ?? "";
    return s === "42703"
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
  },
  errorDetail(message: string, params: unknown[]) {
    const p = position.exec(message);
    const h = hint.exec(message);
    return {
      // pgjdbc rewrites each ? as $1, $2 ..., which moves every position after the first parameter, so a position
      // is passed on only for a statement without parameters, where the text PostgreSQL saw is the text sent.
      ...(p && !params.length ? { position: Number(p[1]) } : {}),
      ...(h ? { candidates: [h[1]!] } : {}),
    };
  },
};
