// The engine profile of a type: jdbc source: any database whose JDBC driver the person supplies. nf does not know
// the engine, so the profile learns what it can from the driver's DatabaseMetaData (the bridge's dbinfo request):
// the product and version, the identifier quote and case, whether tables sit in schemas or catalogs, and the
// driver's keyword and function lists, which go on the card for the agent that writes the SQL.
//
// What it cannot learn is whether the engine refuses a write on the read path, or what the account may do: JDBC
// has no portable way to ask either. So the source is level 1, has no writer, and is accepted only with
// readOnlyAccount: true, which is the person's statement that the account may only read. The read path still asks
// the driver for a read-only connection, runs one statement per call and rolls back after each, but nf does not
// count on any of them.
import type {
  DialectCard,
  ErrorCode,
  Identity,
} from "../../../spec/adapter.js";
import { lex } from "../../runtime/lexer.js";
import type { MapepireDbInfo } from "../mapepire/client.js";
import {
  type EngineProfile,
  jdbcEscape,
  type SignOn,
} from "../mapepire/profiles/profile.js";

type Quote = '"' | "`" | "[";

/** The engines the profile writes some fragments differently for, by the product name the driver reports. */
type Family = "mysql" | "sqlite" | "sqlserver" | "standard";

function familyOf(product: string | null | undefined): Family {
  const p = (product ?? "").toLowerCase();
  if (p.includes("mysql") || p.includes("mariadb")) return "mysql";
  if (p.includes("sqlite")) return "sqlite";
  if (p.includes("microsoft sql server") || p.includes("sybase"))
    return "sqlserver";
  return "standard";
}

/** How the engine limits rows. FETCH FIRST is SQL:2008, which most engines that lack LIMIT accept. */
function limitOf(product: string | null | undefined): DialectCard["limit"] {
  const p = (product ?? "").toLowerCase();
  if (p.includes("microsoft sql server") || p.includes("sybase")) return "top";
  if (
    [
      "mysql",
      "mariadb",
      "sqlite",
      "postgres",
      "h2",
      "duckdb",
      "hsql",
      "clickhouse",
      "snowflake",
      "trino",
      "presto",
      "spark",
      "databricks",
      "redshift",
      "cockroach",
      "vertica",
      "exasol",
      "singlestore",
    ].some((n) => p.includes(n))
  )
    return "limit";
  return "fetch-first";
}

function quoteOf(info: MapepireDbInfo | undefined): Quote {
  const q = info?.quote?.trim();
  return q === "`" || q === "[" ? q : '"';
}

/** The common error code of an SQLSTATE, by the SQL standard's classes and the codes common drivers use. */
function codeOfState(s: string): ErrorCode | null {
  if (s === "42S22" || s === "42703") return "UNKNOWN_COLUMN";
  if (s === "42S02" || s === "42P01" || s === "42704") return "UNKNOWN_TABLE";
  if (s === "25006") return "READ_ONLY";
  if (s === "42501" || s.startsWith("28")) return "DENIED";
  if (s === "57014" || s === "HYT00" || s === "HYT01") return "TIMEOUT";
  if (s === "42601" || s.startsWith("37")) return "SYNTAX";
  if (s.startsWith("22") || s === "42804" || s === "42883") return "TYPE";
  return null;
}

/** The common error code from a driver's message, for drivers, such as SQLite's, that send no SQLSTATE. */
function codeOfMessage(m: string): ErrorCode | null {
  if (/read[- ]?only/i.test(m)) return "READ_ONLY";
  if (/no such column|unknown column|invalid column/i.test(m))
    return "UNKNOWN_COLUMN";
  if (
    /no such table|unknown table|table .* (doesn't|does not) exist|invalid object name/i.test(
      m,
    )
  )
    return "UNKNOWN_TABLE";
  if (/syntax error|you have an error in your sql syntax/i.test(m))
    return "SYNTAX";
  if (/permission denied|access denied|not authori[sz]ed/i.test(m))
    return "DENIED";
  return null;
}

/** The driver's comma-separated list, as a short note, or nothing when the driver gives none. */
function listNote(what: string, list: string | null | undefined): string[] {
  const items = (list ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!items.length) return [];
  const shown = items.slice(0, 60);
  return [
    `${what}: ${shown.join(", ")}${items.length > shown.length ? `, and ${items.length - shown.length} more` : ""}.`,
  ];
}

export const jdbc: EngineProfile = {
  engine: "jdbc",
  driverJar: "",
  urlPrefix: "jdbc:",
  maxLevel: 1,
  readOnlyHint: true,
  problem(cfg) {
    if (!cfg.url) return "give url, the driver's JDBC URL (jdbc:...)";
    return null;
  },
  url: (cfg) => cfg.url!,
  readerProps: () => ({}),
  writerProps: () => ({}),
  returning: false,
  async signOn(_read, cfg, info) {
    if (!info) throw new Error("the JDBC profile needs the driver's metadata");
    const i = await info().catch((e: unknown) => {
      // A bridge built before the dbinfo request answers that it does not know it.
      if (e instanceof Error && /Unknown request type: dbinfo/.test(e.message))
        throw new Error(
          "the nf-jdbc-bridge jar is older than the jdbc source and cannot report the database's metadata: rebuild it with scripts/build-mapepire.sh",
        );
      throw e;
    });
    const namespace: SignOn["namespace"] = i.schemasInTables
      ? "schema"
      : i.catalogsInTables
        ? "catalog"
        : "none";
    const defaultSchema =
      (namespace === "schema"
        ? i.schema
        : namespace === "catalog"
          ? i.catalog
          : (i.schema ?? i.catalog)) ?? "default";
    // JDBC cannot say what the account may do; readOnlyAccount, which the source must set, is the statement that
    // it may only read.
    const identity: Identity = {
      user: i.user ?? (cfg as { user?: string }).user ?? "unknown",
      safe: true,
      canWrite: false,
      reasons: [],
    };
    return {
      identity,
      version: i.productVersion ?? "unknown",
      defaultSchema,
      namespace,
      info: i,
    };
  },
  card(version, level, signOn): DialectCard {
    const i = signOn?.info;
    const product = i?.product ?? "unknown";
    const quote = quoteOf(i);
    return {
      contract: "1.0",
      engine: product.toLowerCase(),
      version,
      level,
      parameters: { style: "question" },
      identifiers: {
        quote,
        unquotedFold:
          i?.unquotedCase === "upper"
            ? "upper"
            : i?.unquotedCase === "lower"
              ? "lower"
              : "none",
      },
      limit: limitOf(i?.product),
      catalog: `${product}'s catalog, through JDBC DatabaseMetaData`,
      features: {
        describe: true,
        describeExpressionTypes: false,
        exactDecimal: familyOf(i?.product) !== "sqlite",
        rowEstimate: false,
        returning: false,
        readOnly: "identity",
        concurrentStatements: false,
      },
      // nf knows no engine's side-effect routines here, so the guard lists none: the account is the guard.
      guard: { sideEffectRoutines: [], sessionStatements: [] },
      notes: [
        `This is ${product} ${version} through its JDBC driver${i?.driver ? ` (${i.driver}${i.driverVersion ? ` ${i.driverVersion}` : ""})` : ""} and nf-jdbc-bridge. The type: jdbc source is experimental.`,
        "nf learned this dialect from the driver's DatabaseMetaData and does not know the engine otherwise. Write the engine's own SQL; the limit style and the fragments are nf's best guess for this product.",
        `Read-only rests on the account: the source sets readOnlyAccount and each statement is rolled back, but nf cannot prove that the engine refuses a write. The driver ${i?.readOnly ? "accepted" : "did not accept"} the request for a read-only connection.`,
        "Parameters are ? markers. nf refuses a JDBC escape clause such as {fn ...}, a backslash in a string literal, a /* comment, a # or // outside a string, a -- not followed by a space, and a dollar-quoted string, because engines read them differently. A -- comment followed by a space is fine.",
        ...(i?.schemasInTables
          ? []
          : i?.catalogsInTables
            ? [
                `Tables are named within catalogs (databases); the catalog list shows them as schemas. Unqualified names resolve to ${signOn?.defaultSchema}.`,
              ]
            : [
                `The driver names tables in no schema; the catalog shows every table in ${signOn?.defaultSchema}.`,
              ]),
        ...listNote(
          "Keywords beyond SQL:2003 that the driver lists",
          i?.keywords,
        ),
        ...listNote("Numeric functions the driver lists", i?.numericFunctions),
        ...listNote("String functions the driver lists", i?.stringFunctions),
        ...listNote(
          "Date and time functions the driver lists",
          i?.timeFunctions,
        ),
      ],
    };
  },
  // The fragments are the profile's best guess for the product; a script can always write the engine's own SQL.
  // They depend on the product, which is known only after sign-on, so the adapter asks fragmentsOf.
  fragments: fragmentsFor(undefined),
  fragmentsOf: (signOn) => fragmentsFor(signOn.info?.product),
  async explain() {
    return {
      estimatedRows: null,
      plan: "a jdbc source gives no plan; the statement was prepared without error",
    };
  },
  refuse(text, quote = '"') {
    const tokens = lex(text, { quote, dollarQuotes: false });
    const refusal = (what: string, why: string) => ({
      code: "SYNTAX" as const,
      message: `${what} cannot be used through a jdbc source, because ${why}`,
    });
    if (tokens.some((t) => t.kind === "string" && t.text.includes("\\")))
      return refusal(
        "a backslash in a string literal",
        "engines differ on whether it escapes the next character",
      );
    // A pattern that appears more often in the statement than inside its strings and quoted names is outside them.
    const inside = tokens
      .filter((t) => t.kind === "string" || (t.kind === "word" && t.quoted))
      .map((t) => (t as { text: string }).text)
      .join("\n");
    const outside = (re: RegExp) =>
      (text.match(re) ?? []).length > (inside.match(re) ?? []).length;
    if (outside(/#/g))
      return refusal(
        "a # outside a string",
        "some engines read it as the start of a comment",
      );
    if (outside(/\/\*/g))
      return refusal(
        "a /* comment",
        "engines differ on whether comments nest, and MySQL runs the text of a /*! comment",
      );
    if (outside(/\/\//g))
      return refusal(
        "a // outside a string",
        "some engines read it as the start of a comment",
      );
    // The guard's lexer reads -- as a comment; MySQL reads one only when a space follows.
    if (outside(/--(?![ \t\r\n]|$)/g))
      return refusal(
        "a -- not followed by a space",
        "engines differ on whether it starts a comment",
      );
    // PostgreSQL and others read $$...$$ as a string, which the guard's lexer does not.
    if (
      JSON.stringify(tokens) !==
      JSON.stringify(lex(text, { quote, dollarQuotes: true }))
    )
      return refusal(
        "a dollar-quoted string ($$...$$)",
        "some engines read it as a string and others do not",
      );
    return jdbcEscape(text, false, quote);
  },
  columnName: (label) => label,
  errorCode(sqlstate, _sqlCode, _text, message) {
    return (
      (sqlstate ? codeOfState(sqlstate) : null) ??
      (message ? codeOfMessage(message) : null) ??
      "OTHER"
    );
  },
};

/** The portable fragments for a product, by family. */
export function fragmentsFor(
  product: string | null | undefined,
): EngineProfile["fragments"] {
  const family = familyOf(product);
  const pattern = {
    mysql: { year: "%Y", month: "%Y-%m", day: "%Y-%m-%d" },
    sqlite: { year: "%Y", month: "%Y-%m", day: "%Y-%m-%d" },
    sqlserver: { year: "yyyy", month: "yyyy-MM", day: "yyyy-MM-dd" },
  } as const;
  return {
    bucket(unit, expr) {
      if (family === "mysql")
        return `DATE_FORMAT(${expr}, '${pattern.mysql[unit]}')`;
      if (family === "sqlite")
        return `strftime('${pattern.sqlite[unit]}', ${expr})`;
      if (family === "sqlserver")
        return `FORMAT(${expr}, '${pattern.sqlserver[unit]}')`;
      // SQL standard: the date's text form is YYYY-MM-DD, so the bucket is its first 4, 7 or 10 characters.
      const n = { year: 4, month: 7, day: 10 }[unit];
      return `SUBSTRING(CAST(CAST(${expr} AS DATE) AS VARCHAR(32)) FROM 1 FOR ${n})`;
    },
    decimal: (expr, scale) =>
      family === "sqlite"
        ? `printf('%.${scale}f', ${expr})`
        : `CAST(${expr} AS DECIMAL(38, ${scale}))`,
  };
}
