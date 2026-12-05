// nf-connector-sqlite: a Normal Form connector for a SQLite file, on node:sqlite. It is the example in
// docs/connectors.md, and it reaches level 1. node:sqlite cannot interrupt a running statement, so each statement
// runs in a child process (run.js), which the connector kills at the statement's deadline or when it is cancelled.
//
// In nf.yaml:
//   sources:
//     shop:
//       type: module
//       module: nf-connector-sqlite
//       file: ./shop.db          # relative to the folder that holds nf.yaml
//       readOnlyAccount: true    # required for a level 1 connector
import { fork } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { userInfo } from "node:os";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AdapterFailure, CONTRACT_VERSION, defineAdapter } from "@normalform/adapter-kit";

/** @typedef {import("@normalform/adapter-kit").DriverColumn} DriverColumn */

/** The script that runs one statement in a child process. */
const RUNNER = new URL("./run.js", import.meta.url);

/**
 * The leading keywords of a statement, and whether more than one statement follows. Skips white space, comments,
 * and string literals and quoted names ('...', "...", `...`, [...]), which may hold a semicolon.
 * @param {string} text
 */
function scan(text) {
  let i = 0;
  /** @type {string[]} */
  const words = [];
  let leading = true;
  let ended = false;
  let more = false;
  while (i < text.length) {
    const c = text[i];
    if (/\s/.test(c)) i++;
    else if (text.startsWith("--", i)) {
      const end = text.indexOf("\n", i);
      i = end < 0 ? text.length : end + 1;
    } else if (text.startsWith("/*", i)) {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
    } else {
      if (ended) {
        more = true;
        break;
      }
      if (c === ";") {
        ended = true;
        i++;
      } else if (c === "'" || c === '"' || c === "`" || c === "[") {
        const close = c === "[" ? "]" : c;
        let j = i + 1;
        // A doubled quote inside a literal stands for the quote itself.
        while (j < text.length && !(text[j] === close && text[j + 1] !== close)) j += text[j] === close ? 2 : 1;
        i = j + 1;
        leading = false;
      } else {
        const word = /^[A-Za-z_]+/.exec(text.slice(i));
        // Only the words before any quoted text or punctuation lead the statement.
        if (word && leading && words.length < 4) words.push(word[0].toUpperCase());
        else leading = false;
        i += word ? word[0].length : 1;
      }
    }
  }
  return { words, more };
}

const QUERIES = new Set(["SELECT", "WITH", "VALUES"]);
/** The other keywords that start a statement in SQLite. Any other first word is a syntax error. */
const STATEMENTS = new Set([
  "ALTER", "ANALYZE", "ATTACH", "BEGIN", "COMMIT", "CREATE", "DELETE", "DETACH", "DROP", "END", "INSERT", "PRAGMA",
  "REINDEX", "RELEASE", "REPLACE", "ROLLBACK", "SAVEPOINT", "UPDATE", "VACUUM",
]);

/**
 * Refuse, before SQLite compiles it, a statement that is not a query. SQLite applies many PRAGMAs while it
 * compiles them, so the statement must be refused from its text alone. EXPLAIN and EXPLAIN QUERY PLAN must be
 * followed by a query too: EXPLAIN PRAGMA compiles, and so applies, the PRAGMA.
 * @param {string} text
 */
function check(text) {
  const { words, more } = scan(text);
  if (more) throw new AdapterFailure({ code: "SYNTAX", message: "one statement per call: the text holds more than one" });
  let at = 0;
  if (words[0] === "EXPLAIN") at = words[1] === "QUERY" && words[2] === "PLAN" ? 3 : 1;
  const word = words[at];
  if (word && QUERIES.has(word)) return;
  if (word && STATEMENTS.has(word))
    throw new AdapterFailure({ code: "READ_ONLY", message: `${word} is not a query: the SQLite connector runs only SELECT, WITH and VALUES, alone or after EXPLAIN` });
  throw new AdapterFailure({ code: "SYNTAX", message: `${word ? `near "${word}"` : "the statement"}: syntax error. The SQLite connector runs only SELECT, WITH and VALUES, alone or after EXPLAIN` });
}


/** node:sqlite binds null, numbers, bigints, strings and bytes. */
const bind = (/** @type {unknown[]} */ params) =>
  params.map((v) =>
    v === undefined ? null
    : typeof v === "boolean" ? (v ? 1 : 0)
    : v instanceof Date ? v.toISOString()
    : v !== null && typeof v === "object" && !(v instanceof Uint8Array) ? JSON.stringify(v)
    : v,
  );

/** SQLite errors carry a result code and a message, not a SQLSTATE. */
function mapError(/** @type {any} */ e) {
  if (e?.code === "ERR_INVALID_ARG_TYPE") return { code: "TYPE", message: e.message };
  if (e?.code !== "ERR_SQLITE_ERROR") return undefined;
  const message = String(e.message);
  const primary = Number(e.errcode) & 0xff;
  const code =
    primary === 8 ? "READ_ONLY"
    : primary === 23 ? "DENIED"
    : primary === 20 ? "TYPE"
    : /no such column/.test(message) ? "UNKNOWN_COLUMN"
    : /no such table/.test(message) ? "UNKNOWN_TABLE"
    : /syntax error|incomplete input|unrecognized token/.test(message) ? "SYNTAX"
    : "OTHER";
  return { code, message };
}

/**
 * Open the SQLite file named by `file`, read-only.
 * @param {{ name: string, file?: string, configDir?: string }} options
 */
export default async function connect(options) {
  if (!options.file) throw new Error(`source ${options.name}: give the SQLite file in file:`);
  const path = resolve(options.configDir ?? process.cwd(), options.file);
  const db = new DatabaseSync(path, { readOnly: true });
  // SQLite has no accounts: what may write is whoever may write the file. A file this process can write is
  // reported as an identity that may write, which a run refuses unless the source sets allowWritableReader.
  let writable = true;
  try {
    accessSync(path, constants.W_OK);
  } catch {
    writable = false;
  }
  const version = String(db.prepare("SELECT sqlite_version() AS v").get()?.v);

  /**
   * Refuse what the read-only connection lets through, then compile the statement, which runs nothing. The
   * connection lets through a second statement, which node:sqlite would silently drop, and statements that are
   * not queries, such as VACUUM INTO (which writes a new file even from a read-only connection), ATTACH (which
   * opens another file) and PRAGMA (which changes the session, and some settings of the whole process).
   * @param {string} text
   */
  function prepare(text) {
    check(text);
    const stmt = db.prepare(text);
    stmt.setReadBigInts(true);
    stmt.setReturnArrays(true);
    return stmt;
  }
  /**
   * A column of a table has its declared type. An expression has none, and the kit reads its type off its first value.
   * @returns {DriverColumn[]}
   */
  const columnsOf = (/** @type {import("node:sqlite").StatementSync} */ stmt) =>
    stmt.columns().map((c) => {
      const d = c.type ? declared(c.type) : undefined;
      return d && d.type !== "unknown" ? { name: c.name, nativeType: c.type, ...d } : { name: c.name, nativeType: c.type };
    });

  /** @param {string} text @param {unknown[]} [params] */
  const all = (text, params = []) => /** @type {Record<string, any>[]} */ (db.prepare(text).all(.../** @type {any[]} */ (params)));
  /** "main.t" or "t": only the main database is open. */
  const tableOf = (/** @type {string} */ table) => (table.startsWith("main.") ? table.slice(5) : table);
  /** The child process of each statement that is running, by call id. */
  const running = new Map();
  const stop = (/** @type {string | undefined} */ callId) => {
    for (const [id, child] of running) if (callId === undefined || id === callId) child.kill("SIGKILL");
  };
  const primaryKey = (/** @type {string} */ table) =>
    all("SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk", [table]).map((r) => String(r.name));

  return defineAdapter({
    name: options.name,
    card: {
      contract: CONTRACT_VERSION,
      engine: "sqlite",
      version,
      level: 1,
      parameters: { style: "question" },
      identifiers: { quote: '"', unquotedFold: "none" },
      limit: "limit",
      catalog: "sqlite_master and pragma table_info",
      features: {
        describe: true, describeExpressionTypes: false, exactDecimal: false, rowEstimate: false, returning: true,
        readOnly: "connection", concurrentStatements: false,
      },
      // The connector itself refuses every statement that is not a query (see check), so this list repeats what it refuses.
      guard: { sideEffectRoutines: [], sessionStatements: ["PRAGMA", "ATTACH", "DETACH", "VACUUM"] },
      notes: [
        "Level 1. node:sqlite cannot interrupt a statement, so each statement runs in a child process, which the connector kills at the deadline or on cancel. Starting it adds some tens of milliseconds to each statement.",
        "The file is opened read-only, and only SELECT, WITH and VALUES run, alone or after EXPLAIN. Every other statement, such as PRAGMA, ATTACH or VACUUM, is refused before SQLite compiles it.",
        "SQLite stores DECIMAL as a float: sums can carry float error, and sql.decimal rounds with printf.",
        "A column of a table has its declared type; an expression has none, so its type is read off its first value.",
        "Dates are text, YYYY-MM-DD, and compare as text.",
        "Unquoted names match in any case.",
      ],
    },
    identity: {
      user: userInfo().username,
      safe: true,
      canWrite: writable,
      reasons: writable ? [`the file ${path} is writable by this process`] : [],
    },
    fragments: {
      bucket: (unit, expr) => `strftime('${{ year: "%Y", month: "%Y-%m", day: "%Y-%m-%d" }[unit]}', ${expr})`,
      decimal: (expr, scale) => `printf('%.${scale}f', ${expr})`,
    },
    execute(text, params, { callId, maxRows, signal }) {
      const columns = columnsOf(prepare(text));
      return new Promise((done, failed) => {
        const child = fork(RUNNER, [], {
          serialization: "advanced", stdio: ["ignore", "ignore", "pipe", "ipc"], execArgv: ["--disable-warning=ExperimentalWarning"],
        });
        running.set(callId, child);
        const kill = () => child.kill("SIGKILL");
        signal.addEventListener("abort", kill, { once: true });
        if (signal.aborted) kill();
        let stderr = "";
        child.stderr?.on("data", (d) => (stderr += d));
        child.once("message", (/** @type {any} */ m) => (m.error ? failed(Object.assign(new Error(m.error.message), m.error)) : done({ columns, rows: m.rows })));
        child.once("exit", (code, sig) => {
          running.delete(callId);
          signal.removeEventListener("abort", kill);
          // After an answer this changes nothing. Before one, the statement was killed or its process failed.
          failed(new AdapterFailure(sig
            ? { code: "TIMEOUT", message: "the statement was stopped" }
            : { code: "OTHER", message: `the statement's process exited with code ${code}${stderr.trim() ? `: ${stderr.trim()}` : ""}` }));
        });
        child.send({ path, text, params: bind(params), maxRows });
      });
    },
    describe(text) {
      return columnsOf(prepare(text));
    },
    async explain(text, params) {
      prepare(text);
      const plan = all(`EXPLAIN QUERY PLAN ${text}`, bind(params)).map((r) => String(r.detail));
      return { estimatedRows: null, plan: plan.join("\n") };
    },
    catalog: {
      async schemas() {
        return [{ schema: "main", default: true }];
      },
      async tables(schema) {
        if (schema !== undefined && schema !== "main") return [];
        return all("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name").map((r) => ({
          schema: "main", name: String(r.name), kind: r.type === "view" ? "view" : "table", rows: null,
        }));
      },
      async columns(table) {
        const t = tableOf(table);
        const pk = new Set(primaryKey(t));
        return all("SELECT cid, name, type, \"notnull\" AS not_null, dflt_value FROM pragma_table_info(?) ORDER BY cid", [t]).map((r) => {
          const native = String(r.type ?? "");
          const d = declared(native);
          return {
            schema: "main", table: t, name: String(r.name), position: Number(r.cid) + 1,
            type: d.type, nativeType: native, scale: d.scale ?? null,
            nullable: !r.not_null, default: r.dflt_value === null ? null : String(r.dflt_value), primaryKey: pk.has(String(r.name)),
          };
        });
      },
      async keys(table) {
        const t = tableOf(table);
        /** @type {import("@normalform/adapter-kit").CatalogKey[]} */
        const keys = [];
        const pk = primaryKey(t);
        if (pk.length) keys.push({ schema: "main", table: t, kind: "primary", name: null, columns: pk, references: null });
        /** @type {Map<number, Record<string, any>[]>} */
        const fks = new Map();
        for (const r of all("SELECT id, seq, \"table\" AS ref, \"from\" AS col, \"to\" AS refcol FROM pragma_foreign_key_list(?) ORDER BY id, seq", [t]))
          fks.set(Number(r.id), [...(fks.get(Number(r.id)) ?? []), r]);
        for (const parts of fks.values()) {
          const ref = String(parts[0]?.ref);
          // A foreign key that names no columns refers to the parent's primary key.
          const refPk = parts.some((r) => r.refcol === null) ? primaryKey(ref) : [];
          keys.push({
            schema: "main", table: t, kind: "foreign", name: null, columns: parts.map((r) => String(r.col)),
            references: { schema: "main", table: ref, columns: parts.map((r, i) => String(r.refcol ?? refPk[i])) },
          });
        }
        for (const idx of all("SELECT name FROM pragma_index_list(?) WHERE \"unique\" = 1 AND origin = 'u' ORDER BY name", [t]))
          keys.push({
            schema: "main", table: t, kind: "unique", name: String(idx.name),
            columns: all("SELECT name FROM pragma_index_info(?) ORDER BY seqno", [idx.name]).map((r) => String(r.name)), references: null,
          });
        return keys;
      },
    },
    cancel: stop,
    mapError,
    close() {
      stop();
      db.close();
    },
  });
}

/**
 * The portable type of a declared column type, by SQLite's affinity rules: INT gives integer; CHAR, CLOB or
 * TEXT gives text; BLOB gives bytes; REAL, FLOA or DOUB gives float. The rest have numeric affinity, which
 * this connector reports by name (DECIMAL with its scale, DATE, BOOLEAN and so on), or as unknown.
 * @param {string} native
 * @returns {{ type: import("@normalform/adapter-kit").PortableType, scale?: number }}
 */
function declared(native) {
  const t = native.toUpperCase();
  if (t.includes("INT")) return { type: "integer" };
  if (/CHAR|CLOB|TEXT/.test(t)) return { type: "text" };
  if (t.includes("BLOB")) return { type: "bytes" };
  if (/REAL|FLOA|DOUB/.test(t)) return { type: "float" };
  if (/^(DEC|DECIMAL|NUMERIC)\b/.test(t)) {
    const scale = /,\s*(\d+)\s*\)/.exec(t);
    return scale ? { type: "decimal", scale: Number(scale[1]) } : { type: "decimal" };
  }
  if (/TIMESTAMP|DATETIME/.test(t)) return { type: "timestamp" };
  if (/^DATE\b/.test(t)) return { type: "date" };
  if (/^BOOL/.test(t)) return { type: "boolean" };
  return { type: "unknown" };
}
