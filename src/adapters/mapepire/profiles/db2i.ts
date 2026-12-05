// Db2 for i through jt400. The read path has three layers under the guard: the user profile's authority, the
// connection (jt400's access=read call refuses INSERT, UPDATE, DELETE, DDL and SET), and commitment control (the
// reader runs with autocommit off, and the adapter rolls back after every statement, so a data-change table
// reference such as SELECT ... FROM FINAL TABLE (INSERT ...), which jt400 passes as a query, is either refused
// by Db2 on a table that is not journaled or rolled back on one that is).
import type {
  DialectCard,
  ErrorCode,
  Identity,
} from "../../../../spec/adapter.js";
import { guardRefusal } from "../../../runtime/guard.js";
import { lex } from "../../../runtime/lexer.js";
import {
  type EngineProfile,
  jdbcEscape,
  type ProfileConfig,
  type ReadRows,
} from "./profile.js";

/** A system name for a library: what jt400's libraries property takes, and what may be pasted into SQL. */
const LIBRARY = /^[A-Za-z$#@][A-Za-z0-9_$#@]{0,9}$/;

/** The special authorities that reach far beyond tables: a profile with one is unsafe (see signOn). */
const UNSAFE = ["*ALLOBJ", "*SECADM", "*SERVICE"];

/**
 * The routines the bridge refuses in observe mode, because their effect outlives the statement: they run CL
 * commands, send messages, write the IFS, change data queues, user indexes or user spaces, reach another server,
 * end jobs or statements, change profiles, the plan cache, query options or the system's configuration. Each name
 * was checked against QSYS2.SYSROUTINES on IBM i 7.4, in the schemas QSYS2, SYSTOOLS, SYSPROC and QSYS, and the
 * list was chosen by effect, not by SQL_DATA_ACCESS, which says NO SQL for IFS_WRITE and HTTP_POST and READS for
 * SEND_MESSAGE and RECEIVE_DATA_QUEUE. The names are unqualified, so a call matches in any schema. Db2 Mirror,
 * migration and replication administration procedures are left out; CALL is refused as a whole (see below).
 */
const SIDE_EFFECT_ROUTINES = [
  // Run a CL command.
  "qcmdexc",
  // Messages, data queues, user indexes, user spaces and MQ.
  "send_message",
  "send_data_queue",
  "send_data_queue_binary",
  "send_data_queue_utf8",
  "receive_data_queue",
  "clear_data_queue",
  "add_user_index_entry",
  "add_user_index_entry_binary",
  "remove_user_index_entry",
  "remove_user_index_entry_binary",
  "create_user_index",
  "create_user_space",
  "change_user_space",
  "change_user_space_binary",
  "change_user_space_attributes",
  "mqsend",
  "mqreceive",
  "mqreceiveclob",
  "mqreceiveall",
  "mqreceiveallclob",
  // Write, rename or remove files in the IFS.
  "ifs_write",
  "ifs_write_binary",
  "ifs_write_utf8",
  "ifs_rename",
  "ifs_unlink",
  "qtemp_to_ifs",
  "generate_pdf",
  "generate_spreadsheet",
  // Reach another server.
  "http_get",
  "http_get_blob",
  "http_get_verbose",
  "http_get_blob_verbose",
  "http_post",
  "http_post_blob",
  "http_post_verbose",
  "http_post_blob_verbose",
  "http_put",
  "http_put_blob",
  "http_put_verbose",
  "http_put_blob_verbose",
  "http_patch",
  "http_patch_blob",
  "http_patch_verbose",
  "http_patch_blob_verbose",
  "http_delete",
  "http_delete_blob",
  "http_delete_verbose",
  "http_delete_blob_verbose",
  "httpgetclob",
  "httpgetblob",
  "httpgetclobverbose",
  "httpgetblobverbose",
  "httppostclob",
  "httppostblob",
  "httppostclobverbose",
  "httppostblobverbose",
  "httpputclob",
  "httpputblob",
  "httpputclobverbose",
  "httpputblobverbose",
  "httpdeleteclob",
  "httpdeleteblob",
  "httpdeleteclobverbose",
  "httpdeleteblobverbose",
  "httpclob",
  "httpblob",
  "httpclobverbose",
  "httpblobverbose",
  "httphead",
  "send_email",
  // End jobs, threads or statements.
  "cancel_sql",
  "find_and_cancel_qsqsrvr_sql",
  "end_idle_sqe_threads",
  "end_jobs",
  // Change profiles, validation lists, environment variables or reply to messages.
  "change_user_profile",
  "change_usrprf",
  "add_validation_list_entry",
  "change_validation_list_entry",
  "remove_validation_list_entry",
  "putenv",
  "reply_inquiry_messages",
  "inquiry_responder",
  "swap_dynusrprf",
  "wlm_set_client_info",
  // The plan cache, database monitors and query options.
  "change_plan_cache_size",
  "clear_plan_cache",
  "dump_plan_cache",
  "dump_plan_cache_properties",
  "dump_plan_cache_topn",
  "dump_snap_shot_properties",
  "dump_sql_cursors",
  "start_plan_cache_event_monitor",
  "end_plan_cache_event_monitor",
  "end_all_plan_cache_event_monitors",
  "modify_plan_cache",
  "modify_plan_cache_properties",
  "import_pc_event_monitor",
  "import_pc_snapshot",
  "remove_pc_event_monitor",
  "remove_pc_snapshot",
  "remove_performance_monitor",
  "override_qaqqini",
  "override_table",
  "add_query_threshold",
  "remove_query_threshold",
  // Create, change or remove database objects, statistics, journal receivers or spooled files.
  "generate_sql",
  "generate_sql_objects",
  "extract_statements",
  "create_sql_sample",
  "create_xml_sample",
  "create_sample_db",
  "harvest_index_advice",
  "act_on_index_advice",
  "remove_indexes",
  "reset_table_index_statistics",
  "restart_identity",
  "reset_environmental_limits",
  "set_column_attribute",
  "delete_old_journal_receivers",
  "delete_old_spooled_files",
  "cleanup_receivers",
  "add_tracked_job_queue",
  "remove_tracked_job_queue",
  "clear_tracked_job_info",
  // The system's configuration, devices and auditing.
  "set_server_sbs_routing",
  "set_pase_shell_info",
  "set_jvm",
  "change_service_tools_server",
  "add_time_server",
  "remove_time_server",
  "unlock_device",
  "factory_reset_device",
  "change_iop",
  "change_disk_paths",
  "add_iscsi_target",
  "change_iscsi_target",
  "remove_iscsi_target",
  "create_locking_policy",
  "delete_locking_policy",
  "add_device_locking_policy",
  "change_device_locking_policy",
  "remove_device_locking_policy",
  "sysaudit_start",
  "sysaudit_start_batch",
  "sysaudit_end",
];

/**
 * The words a Db2 for i SQL statement can start with. On the read path jt400 refuses, with SQLSTATE 42505, every
 * statement that does not start as a query or a CALL, before Db2 parses it; a statement that starts with none of
 * these words is a syntax error, such as SELEC, and not a write.
 */
const STATEMENT_WORDS = new Set([
  "allocate",
  "alter",
  "associate",
  "begin",
  "call",
  "close",
  "comment",
  "commit",
  "connect",
  "create",
  "deallocate",
  "declare",
  "delete",
  "describe",
  "disconnect",
  "drop",
  "execute",
  "fetch",
  "free",
  "get",
  "grant",
  "hold",
  "include",
  "insert",
  "label",
  "lock",
  "merge",
  "open",
  "prepare",
  "refresh",
  "release",
  "rename",
  "resignal",
  "revoke",
  "rollback",
  "savepoint",
  "select",
  "set",
  "signal",
  "transfer",
  "truncate",
  "update",
  "values",
  "whenever",
  "with",
]);
/** The first word of a statement, past white space, comments and opening parentheses, in lower case. */
const firstWord = (text: string) =>
  /^(?:\s|\(|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*([A-Za-z]+)/
    .exec(text)?.[1]
    ?.toLowerCase() ?? "";

const SYNTAX = new Set([
  "42601",
  "42603",
  "42604",
  "42605",
  "42606",
  "42607",
  "42608",
  "42612",
  "42614",
  "42617",
]);
const TYPE = new Set(["42815", "42818", "42820", "42884"]);

export const db2i: EngineProfile = {
  engine: "db2i",
  driverJar: "jt400.jar",
  urlPrefix: "jdbc:as400:",
  problem(cfg: ProfileConfig) {
    if (!cfg.url && !cfg.host) return "give host, or url (jdbc:as400:<host>)";
    if (cfg.library !== undefined && !LIBRARY.test(cfg.library))
      return `library ${JSON.stringify(cfg.library)} is not a library name of at most 10 characters`;
    return null;
  },
  url: (cfg) =>
    cfg.url || `jdbc:as400:${cfg.host}${cfg.port ? `:${cfg.port}` : ""}`,
  readerProps(cfg) {
    return {
      ...this.writerProps(cfg),
      // jt400 refuses INSERT, UPDATE, DELETE, DDL and SET on this connection, and still allows a CALL; refuse()
      // refuses CALL in every mode. "read only" would make the Mapepire server allow only basic queries, which
      // refuses QSYS2 functions such as the identity check's.
      access: "read call",
      // Commitment control on the read path, at the level that takes no row locks for reads (*CHG). A change to
      // a table that is not journaled then fails with SQL7008, and the adapter rolls back after each statement.
      "transaction isolation": "read uncommitted",
    };
  },
  writerProps(cfg) {
    return {
      naming: "sql",
      // Never open a sign-on window.
      prompt: false,
      // A statement's timeout cancels it, instead of comparing the optimizer's estimate with the limit first.
      "query timeout mechanism": "cancel",
      // Without these, jt400 writes a DATE in the job's format, such as 01/31/25.
      "date format": "iso",
      "time format": "iso",
      ...(cfg.library ? { libraries: cfg.library.toUpperCase() } : {}),
    };
  },
  returning: false,
  async signOn(read: ReadRows) {
    const [me] =
      await read(`SELECT CURRENT USER, CURRENT SCHEMA, (SELECT OS_VERSION CONCAT '.' CONCAT OS_RELEASE FROM SYSIBMADM.ENV_SYS_INFO),
      (SELECT SPECIAL_AUTHORITIES FROM QSYS2.USER_INFO WHERE AUTHORIZATION_NAME = CURRENT USER),
      QSYS2.SQL_CHECK_SPECIAL_AUTHORITY('*ALLOBJ'), QSYS2.SQL_CHECK_SPECIAL_AUTHORITY('*SECADM'), QSYS2.SQL_CHECK_SPECIAL_AUTHORITY('*SERVICE')
      FROM SYSIBM.SYSDUMMY1`);
    const [user, schema, version, own, ...checks] = me ?? [];
    // The profile's own list from USER_INFO, and SQL_CHECK_SPECIAL_AUTHORITY, which also counts a group profile's
    // authorities: a profile may lack the authority to read its group's USER_INFO row.
    const held = new Set(
      String(own ?? "")
        .split(/\s+/)
        .filter((a) => UNSAFE.includes(a)),
    );
    UNSAFE.forEach((a, i) => {
      if (Number(checks[i]) === 1) held.add(a);
    });
    const unsafe = UNSAFE.filter((a) => held.has(a));
    // *PUBLIC is *CHANGE on a new object unless a library or system value says otherwise, and the tables a profile
    // may change cannot be listed without reading the authority of every object. So a Db2 for i profile counts as
    // one that may write, and the source must set allowWritableReader. The connection and the rollback after each
    // statement then guard the read path.
    const reasons = [
      ...unsafe.map((a) => `special authority ${a}`),
      "a Db2 for i profile may change any table whose authority allows it (*PUBLIC is *CHANGE by default)",
    ];
    // A special authority makes the identity unsafe whatever the source says. The runtime refuses it unless the
    // source sets allowSpecialAuthorities, and then names the authorities in the envelope's warnings.
    const identity: Identity = {
      user: String(user ?? "").trim(),
      safe: unsafe.length === 0,
      canWrite: true,
      reasons,
    };
    return {
      identity,
      version: String(version ?? "unknown"),
      defaultSchema: String(schema ?? "").trim(),
    };
  },
  card(version: string): DialectCard {
    return {
      contract: "1.0",
      engine: "db2i",
      version,
      level: 2,
      parameters: { style: "question" },
      identifiers: { quote: '"', unquotedFold: "upper" },
      limit: "fetch-first",
      catalog:
        "QSYS2 catalog views (SYSTABLES, SYSCOLUMNS) and JDBC DatabaseMetaData",
      features: {
        describe: true,
        describeExpressionTypes: true,
        exactDecimal: true,
        rowEstimate: false,
        returning: false,
        readOnly: "transaction",
        concurrentStatements: false,
      },
      // SET changes a special register, such as CURRENT SCHEMA or CURRENT PATH, for the rest of the job. CALL can
      // run any program object on the system, registered as a procedure or not, so no list of routines covers it.
      guard: {
        sideEffectRoutines: SIDE_EFFECT_ROUTINES,
        sessionStatements: ["SET", "CALL"],
      },
      notes: [
        "Unquoted names fold to upper case. A result column whose name has no lower-case letter, which is what an unquoted alias folds to, arrives in lower case: SELECT name AS region gives the key region. A quoted alias with a lower-case letter keeps its case.",
        "The catalog gives names as Db2 stores them, in upper case for an unquoted name.",
        "Limit rows with FETCH FIRST n ROWS ONLY. GROUP BY takes expressions, not column positions; ORDER BY takes either.",
        "DECIMAL and NUMERIC arrive as strings; BIGINT arrives as a string when it does not fit a JavaScript number.",
        "DATE arrives as YYYY-MM-DD and TIMESTAMP as ISO 8601 with no zone; TIME arrives as text.",
        "There is no INSERT, UPDATE or DELETE ... RETURNING (FINAL TABLE takes only INSERT), so propose and apply are not available: the level is 2.",
        "explain gives no row estimate.",
        "SET, CALL, a call of a routine on guard.sideEffectRoutines, such as QSYS2.QCMDEXC or QSYS2.IFS_WRITE, and a JDBC escape clause such as {call ...} are refused in every mode. A routine called inside a view, a trigger or a user function is not checked; the profile's authority guards those.",
      ],
    };
  },
  refuse(text: string) {
    // jt400 rewrites a JDBC escape such as {call X} into a CALL before Db2 sees it, and the guard reads the
    // statement as written, so an escape is refused first.
    const escapeRefusal = jdbcEscape(text, false);
    if (escapeRefusal) return escapeRefusal;
    // jt400 may also read ? = CALL F() without braces as a procedure call (not verified), and the guard's leading
    // keywords stop at the ? or at an opening parenthesis. No Db2 for i statement starts with anything but a word, after any opening
    // parentheses, so the profile refuses every other start and reads that first word itself.
    const tokens = lex(text, { quote: '"', dollarQuotes: false });
    let i = 0;
    while (
      tokens[i]?.kind === "punct" &&
      (tokens[i] as { text: string }).text === "("
    )
      i++;
    const first = tokens[i];
    if (first && (first.kind !== "word" || first.quoted))
      return {
        code: "SYNTAX",
        message:
          "a Db2 for i statement starts with a keyword such as SELECT, VALUES or WITH; a form such as ? = CALL cannot be used",
      };
    // The bridge applies the card's guard in observe mode only. On PostgreSQL a read in propose or apply mode still
    // runs in a read-only transaction, but on Db2 for i neither the connection nor commitment control stops a CALL
    // or a routine that acts outside the database, so the profile applies the same lists to every read.
    const card = db2i.card("", 2);
    const word = first?.kind === "word" ? first.text.toUpperCase() : "";
    const r =
      guardRefusal(card, text) ??
      (card.guard.sessionStatements.includes(word)
        ? { kind: "statement" as const, entry: word }
        : null);
    if (!r) return null;
    return {
      code: "READ_ONLY",
      message:
        r.kind === "routine"
          ? `${r.entry} acts outside the statement, so a Db2 for i source refuses it in every mode`
          : `a ${r.entry} statement outlives the statement or runs a program, so a Db2 for i source refuses it in every mode`,
    };
  },
  fragments: {
    bucket: (unit, expr) =>
      `VARCHAR_FORMAT(${expr}, '${({ year: "YYYY", month: "YYYY-MM", day: "YYYY-MM-DD" } as const)[unit]}')`,
    decimal: (expr, scale) => `CAST(${expr} AS DECIMAL(38, ${scale}))`,
  },
  async explain() {
    return {
      estimatedRows: null,
      plan: "Db2 for i gives no plan here without Visual Explain; the statement was prepared without error",
    };
  },
  columnName: (label) => (/[a-z]/.test(label) ? label : label.toLowerCase()),
  errorCode(
    sqlstate: string | undefined,
    sqlCode: number | undefined,
    text?: string,
  ): ErrorCode {
    const s = sqlstate ?? "";
    if (
      s === "42505" &&
      text !== undefined &&
      !STATEMENT_WORDS.has(firstWord(text))
    )
      return "SYNTAX";
    if (s === "42703") return "UNKNOWN_COLUMN";
    if (s === "42704") return "UNKNOWN_TABLE";
    if (SYNTAX.has(s)) return "SYNTAX";
    // 42505 is jt400 refusing a write on a read-only connection; SQL7008 is a change to a table that is not
    // journaled, under the read path's commitment control.
    if (s === "42505" || sqlCode === -7008) return "READ_ONLY";
    if (s === "42501" || s === "42502") return "DENIED";
    if (s === "57014" || s === "HY008") return "TIMEOUT";
    if (s.startsWith("22") || TYPE.has(s)) return "TYPE";
    return "OTHER";
  },
};
