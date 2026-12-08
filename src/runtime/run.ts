// The runtime: strip the script's types, read its meta with every call refused, connect the sources,
// run the script in the sandbox, and answer each call at the bridge. The bridge is the one checkpoint:
// the mode of the run, the budgets, the evidence and the journal all live here, the same for every engine.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import type {
  Adapter,
  CatalogColumn,
  Column,
  DialectCard,
  ExecuteResult,
  Identity,
  Transaction,
} from "../../spec/adapter.js";
import type { ToolboxAdapter } from "../adapters/toolbox/index.js";
import {
  type AcceptPolicy,
  buildNote,
  checkId,
  checkProposal,
  checkUpdate,
  heldByPerson,
  type Note,
  type NoteCall,
  type NoteChange,
  type NoteRequest,
  notesAbout,
  placeProposal,
  readNotes,
  rebuildNote,
  writeNotes,
} from "../notes/index.js";
import type { Toolbox } from "../toolbox/load.js";
import {
  type BoundTools,
  bindTools,
  type CatalogReader,
  offeredTools,
  toolsetTools,
} from "../toolbox/tools.js";
import {
  type CachedCatalog,
  cachedCatalog,
  measuresOf,
  PROFILE_COLUMNS,
  PROFILE_TOP,
  profileParts,
  profileRow,
  SAMPLE_DEFAULT,
  SAMPLE_MAX,
  SEARCH_COLUMNS,
  SEARCH_LIMIT,
  sampleParts,
  searchCatalog,
} from "./catalog-content.js";
import {
  type Code,
  DbError,
  EXIT,
  type Exit,
  exitOf,
  GuardError,
  RestrictedError,
  SignOnError,
  STOP_EXIT,
  StopError,
  UsageError,
} from "./errors.js";
import {
  blockMessage,
  blockRefusal,
  cutName,
  guardRefusal,
  refusalMessage,
} from "./guard.js";
import { hintOf, MORE_BUDGET, SCRIPT_GLOBALS } from "./hints.js";
import {
  type EarlierRun,
  type JournalEntry,
  RunFolder,
  readRun,
} from "./journal.js";
import { type FoundLine, Ledger } from "./ledger.js";
import {
  checkMeta,
  type Limits,
  type Meta,
  resolveLimits,
  schemaErrors,
} from "./meta.js";
import { type Rendered, render } from "./render.js";
import {
  type Restricted,
  restrictResult,
  restrictSource,
} from "./restricted.js";
import {
  createSandbox,
  type Host,
  type Sandbox,
  type ScriptFailure,
  strip,
} from "./sandbox.js";
import { untagError, withTraceTag } from "./trace.js";
import { WORKSPACE, Workspace } from "./workspace.js";

export type Mode = "observe" | "propose" | "apply";

export interface SourceSpec {
  /** Sign on and return the adapter. Called once per run, before the script starts. */
  connect(): Promise<Adapter>;
  /**
   * Allow a reading identity that holds a write privilege. The engine's read-only session is then
   * the only guard, and the envelope says so. Default false: such an identity is refused.
   */
  allowWritableReader?: boolean;
  /**
   * The source's restricted columns, as "schema.table.column". Their values reach the sandbox, the evidence,
   * the journal and the run folder only as keyed tokens (src/runtime/restricted.ts).
   */
  restricted?: string[];
  /**
   * Allow a reading identity that is not safe, such as a Db2 for i profile with *ALLOBJ, and name its reasons in
   * a warning in the envelope. nf.yaml sets it only for a Db2 for i source (allowSpecialAuthorities). Default
   * false: such an identity is refused.
   */
  allowUnsafeIdentity?: boolean;
  /**
   * How the source's field notes are accepted: auto, where the notes a run writes are accepted by "auto:<run id>"
   * when it returns, or manual, where every note waits for a person's nf notes accept. Default auto.
   */
  notesAccept?: AcceptPolicy;
  /**
   * Statements (leading keywords, upper case) and routines (names, lower case) that every statement on this
   * source is checked against in every mode, on top of the card's guard. nf.yaml sets it as a source's block.
   */
  block?: { statements: string[]; routines: string[] };
  /**
   * The Toolbox tools attached to a toolbox source (src/adapters/toolbox). A script calls them as tools.<name>, and
   * the adapter's callTool runs each one as Toolbox runs it, instead of nf preparing a statement from it.
   */
  tools?: string[];
}

export interface RunOptions {
  /** The script's text. */
  script: string;
  /** Where the script came from, for messages. */
  scriptPath?: string;
  args?: unknown;
  sources: Record<string, SourceSpec>;
  /** The source `sql` and `catalog` use. Default: the first. */
  defaultSource?: string;
  mode?: Mode;
  /** Change tokens a person or a policy approved. Used only in apply mode. */
  approve?: string[];
  /** The ceiling of each meter. meta.budget can lower it, never raise it. */
  budget?: Partial<Limits>;
  /** Where run folders are kept. null: keep no journal (no resume, no save). */
  runsDir: string | null;
  /** Keep the script's returned result in result.json. Defaults to true. */
  storeResult?: boolean;
  /** Ledger files an apply also reads and never writes, such as ~/.nf/runs/ledger.jsonl from before #66. */
  earlierLedgers?: string[];
  /** The advice of NO_SUCH_RUN when --resume or --replay names a run that is not in runsDir. */
  missingRunNext?: string;
  /**
   * The advice of SCRIPT_ERROR when the script calls source(name) for a source the run does not have, given the
   * name and the run's sources. Default: pass every source with --source, as nf run takes them.
   */
  missingSourceNext?: (name: string, sources: string[]) => string;
  /** Warnings the caller found before the run, such as a notes folder kept from before #66, for the envelope. */
  warnings?: string[];
  /** Answer unchanged calls from this earlier run's journal. */
  resume?: string;
  /** Send nothing: answer every call from this earlier run's journal. */
  replay?: string;
  /** Statements in flight at once, per source. Default 4. */
  concurrency?: number;
  /** Rows a call fetches when it sets no limit. Default 1000. */
  defaultLimit?: number;
  /** Progress lines for a person watching. */
  progress?: (line: string) => void;
  /**
   * The project's field notes folder (by default .nf/notes beside nf.yaml). catalog.notes reads it and notes.propose writes to
   * it. Without one, catalog.notes finds no notes and notes.propose is refused.
   */
  notesDir?: string | null;
  /** The project's token key, created with mode 600 the first time a source with restricted columns needs it. */
  tokenKeyFile?: string;
  /**
   * Add a trace comment, nf_run and nf_ref in the sqlcommenter format, to each statement sent to a source after the
   * guard has read it (see trace.ts). The evidence and the journal keep the statement without it. Default false.
   */
  traceTags?: boolean;
  /**
   * A second JSON Schema that the args are checked against, after meta.args, with BAD_ARGS when they do not match.
   * A saved script's @param lines give it (src/scripts/).
   */
  argsSchema?: Record<string, unknown>;
  /** Named tools from MCP Toolbox files (src/toolbox), which the script calls as tools.<name>({...}). */
  toolbox?: Toolbox;
  /** The run's identity: a token for each auth service of the toolbox, verified before the script starts. */
  identity?: Record<string, string>;
  /** Offer the script only the tools of this toolset. */
  toolset?: string;
}

/** The package, version and proof of level of a custom connector, which src/cli/connector.ts records on its adapter. */
function connectorOf(adapter: Adapter): {
  connector?: {
    package: string | null;
    version: string | null;
    level?: "proven" | "declared";
  };
} {
  const c = (
    adapter as {
      connector?: { package?: unknown; version?: unknown; level?: unknown };
    }
  ).connector;
  if (!c) return {};
  return {
    connector: {
      package: typeof c.package === "string" ? c.package : null,
      version: typeof c.version === "string" ? c.version : null,
      ...(c.level === "proven" || c.level === "declared"
        ? { level: c.level }
        : {}),
    },
  };
}

/**
 * The qualified database job that the source's reader signed on in, which the mapepire adapter reports on Db2 for
 * i. It is read once, at sign-on: a reader that a cancel without an answer replaced runs its later reads in another job.
 */
function jobOf(adapter: Adapter): { job?: string } {
  const job = (adapter as { job?: unknown }).job;
  return typeof job === "string" && job ? { job } : {};
}

export interface EnvelopeError {
  code: string;
  message: string;
  ref?: string;
  at?: { line: number };
  sqlstate?: string;
  position?: number;
  candidates?: string[];
  /** What to do next. The host adds it when it builds the envelope, and never journals it. */
  next?: string;
  /** The command that explains the code in full, `nf guide <CODE>`. Added with next. */
  see?: string;
}

export interface EvidenceEntry {
  ref: string;
  phase: string | null;
  label: string;
  kind: string;
  source: string;
  /** For kind tool: the named tool that ran. */
  tool?: string;
  statement?: string;
  portable?: string;
  params?: unknown[];
  rows?: number;
  truncated?: boolean;
  columns?: number;
  estimated_rows?: number | null;
  affected?: number;
  token?: string;
  committed?: boolean;
  /** For a load: the workspace table it filled. */
  table?: string;
  /** For a load: the ref of the statement whose rows filled the table, or of the call whose rows the script passed. */
  from?: string;
  elapsed_ms?: number;
  cached?: boolean;
  ran_at?: string;
  error?: EnvelopeError;
}

export interface Envelope {
  ok: boolean;
  script: { name: string | null; sha256: string; path: string | null };
  run: {
    id: string;
    mode: Mode;
    elapsed_ms: number;
    resumed_from: string | null;
    replay: boolean;
  };
  sources: {
    name: string;
    engine: string;
    version: string;
    level: 1 | 2 | 3;
    /** The version of the adapter contract that the source's adapter implements, "MAJOR.MINOR". */
    contract: string;
    identity: { user: string; can_write: boolean };
    read_only: string[];
    /** The identity the write path signed on as. Present only when a propose or apply ran on this source. */
    writer?: { user: string };
    /**
     * The custom connector that served this source: its package and version, both null for a connector named by a
     * path, and whether the conformance kit proved its level or the card only declares it.
     */
    connector?: {
      package: string | null;
      version: string | null;
      level?: "proven" | "declared";
    };
    /** The qualified job name (number/user/name) that the source's reader signed on in, on Db2 for i. */
    job?: string;
  }[];
  result?: unknown;
  error?: EnvelopeError;
  evidence: EvidenceEntry[];
  changes: {
    token: string;
    source: string;
    verb: string;
    table: string;
    affected: number;
    applied: boolean;
  }[];
  artifacts: {
    artifact: string;
    path: string;
    rows: number;
    columns: string[];
  }[];
  /** The ids of the field notes the run proposed. Present only when the run returned and proposed at least one. */
  notes?: string[];
  warnings: string[];
  budget: {
    statements: { total: number; spent: number };
    rows: { total: number; spent: number };
    seconds: { total: number; spent: number };
    result_bytes: { total: number; spent: number };
    artifact_bytes: { total: number; spent: number };
    estimated_rows?: { limit: number };
  };
}

export interface RunOutcome {
  exit: Exit;
  envelope: Envelope;
}

const sha = (x: unknown) =>
  createHash("sha256")
    .update(typeof x === "string" ? x : JSON.stringify(x))
    .digest("hex");
/** A digest of a set of rows that does not depend on their order. */
const rowsDigest = (rows: Record<string, unknown>[]) =>
  sha(rows.map((row) => JSON.stringify(row)).sort());
const KINDS = new Set([
  "sql",
  "describe",
  "explain",
  "catalog",
  "propose",
  "apply",
  "tool",
]);
/** Advice for causes of a code whose entry in hints.ts would mislead. */
const NEXT = {
  statements: `Send fewer statements, for example by merging them or by reading once and reusing the rows. ${MORE_BUDGET}`,
  rows: `Read fewer rows: aggregate or filter in SQL, or set a smaller .opts({ limit }). ${MORE_BUDGET}`,
  load: `Load fewer rows: filter or aggregate the query in SQL before local.table loads it. ${MORE_BUDGET}`,
  artifact: `Save fewer rows or columns. ${MORE_BUDGET}`,
  propose:
    "Give propose() one INSERT, UPDATE or DELETE on one table, written as the message says.",
  workspace:
    "The workspace runs one SELECT per call and reads no files or URLs: make a table with local.table from a query or from rows the script holds, and read it with local.sql.",
  workspaceWrite:
    "The workspace is only for reading: compute the values with local.sql, or propose the change on a configured source with propose() in a run started with --mode propose.",
  outside:
    "Stop and tell the person what the message says: nf refuses this view or function in every mode, propose included, because its effect can outlive the transaction. Never reach it through another statement, view or function.",
  blocked:
    "Stop and tell the person what the message says: the source's block list refuses this statement in every mode. Never reach it through another statement, routine or program.",
  noNotes:
    "Leave notes.propose out of this run, and put what you learned in the result instead.",
  heldNote:
    "Leave this note as it is, because a person decided about it: put what you learned in the result, or propose a new note with notes.propose.",
  unknownTable:
    "Look the table up with catalog.tables() or catalog.search(text), and name it as catalog.columns takes it, such as orders or schema.orders.",
  workspaceUnknown:
    "The workspace holds only the tables this script loaded with local.table, which candidates lists: name one of them, or one of its columns. catalog describes the sources, not the workspace.",
} as const;
/** The refusals of a notes call that causeNext() gives its own advice: no notes folder, and a note a person holds. */
const NO_NOTES_ANY =
  /^notes\.(propose|update|delete): this run has no notes folder$/;
const HELD_NOTE =
  /^notes\.(update|delete): .*, because a person decided about it$/;
/** A refusal by a source's block list (guard.ts blockMessage). */
const BLOCKED = /is on the block list of source /;
/** The PostgreSQL adapter's refusal of a view or function whose effect can outlive the transaction (effects.ts). */
const OUTSIDE = /whose effect can outlive the transaction/;
/**
 * Whether a database error is that refusal as the adapter raised it, before anything was sent. The engine's own
 * errors carry a SQLSTATE, so an engine message that quotes a value holding the same words does not count.
 */
const isOutside = (e: DbError) =>
  e.code === "READ_ONLY" && !e.sqlstate && OUTSIDE.test(e.message);
/**
 * The advice for a journaled cause whose code's entry in hints.ts would mislead, read from the error's code and
 * message alone. The journal keeps only those, so a replay finds the same advice as the run it replays.
 */
function causeNext(
  code: string,
  message: string,
  source: string | undefined,
): string | undefined {
  // On the workspace, READ_ONLY and DENIED come from DuckDB's own limits, not from a guard or an identity.
  if (source === WORKSPACE && (code === "READ_ONLY" || code === "DENIED"))
    return NEXT.workspace;
  if (
    source === WORKSPACE &&
    (code === "UNKNOWN_TABLE" || code === "UNKNOWN_COLUMN")
  )
    return NEXT.workspaceUnknown;
  if (code === "READ_ONLY" && OUTSIDE.test(message)) return NEXT.outside;
  if (code === "READ_ONLY" && BLOCKED.test(message)) return NEXT.blocked;
  if (code === "REFUSED" && NO_NOTES_ANY.test(message)) return NEXT.noNotes;
  if (code === "REFUSED" && HELD_NOTE.test(message)) return NEXT.heldNote;
  return undefined;
}
const CACHEABLE = new Set(["sql", "describe", "explain", "catalog", "tool"]);
const CATALOG_CALLS = new Set([
  "schemas",
  "tables",
  "columns",
  "keys",
  "notes",
  "search",
]);
const SAMPLE = 3;
/** Keys per statement when a change reads its rows by primary key: far below any engine's parameter limit. */
const KEY_CHUNK = 1000;
/** One statement may run past the run's deadline by this much before the adapter cancels it. */
const MIN_STATEMENT_MS = 1;
/**
 * How long after a call's deadline the runtime cancels the call itself, with cancel(callId). The adapter
 * cancels a statement at its deadline on its own; this is the backstop for one that does not.
 */
const CALL_CANCEL_GRACE_MS = 1000;
/** The major version of the adapter contract (spec/adapter.d.ts) that this runtime supports, with any minor version. */
export const CONTRACT_MAJOR = 1;

/** Refuse an adapter whose contract version this runtime does not support. */
export function checkContract(source: string, contract: unknown): void {
  const supported = `nf supports contract ${CONTRACT_MAJOR}.x`;
  if (contract === undefined || contract === null || contract === "")
    throw new UsageError(
      `source ${source}: the adapter's card states no contract version, and ${supported}`,
      "ADAPTER_CONTRACT",
    );
  const m =
    typeof contract === "string" ? /^(\d+)\.(\d+)$/.exec(contract) : null;
  if (!m)
    throw new UsageError(
      `source ${source}: the adapter's contract version ${JSON.stringify(contract)} is not MAJOR.MINOR, and ${supported}`,
      "ADAPTER_CONTRACT",
    );
  if (Number(m[1]) !== CONTRACT_MAJOR)
    throw new UsageError(
      `source ${source}: the adapter implements contract ${contract}, and ${supported}`,
      "ADAPTER_CONTRACT",
    );
}

/**
 * Read and check a script's meta without connecting to anything. Every call is refused. `tools` are the named tools
 * the run offers, so that a script that reads one at module scope loads as it will when it runs.
 */
export async function readMeta(
  script: string,
  sourceNames: string[] = ["default"],
  tools?: { name: string; source: string }[],
): Promise<Meta> {
  const js = strip(script);
  const refuse = async () => ({
    error: {
      code: "REFUSED",
      message: "reading meta: no call is sent",
      stop: true,
    },
  });
  const sandbox = await createSandbox(js, {
    info: {
      defaultSource: sourceNames[0],
      sources: sourceNames.map((name) => ({ name, card: null })),
      ...(tools ? { tools } : {}),
    },
    call: refuse,
    budget: () => ({}),
    phase: () => {},
    log: () => {},
  });
  try {
    let ev: ReturnType<Sandbox["load"]>;
    try {
      ev = sandbox.load();
    } catch (e) {
      // The module failed while it loaded, before the script started: a bad script, which is usage.
      // SCRIPT_ERROR is kept for a script that fails while it runs, so that each code has one exit.
      if (e instanceof UsageError && e.code === "SCRIPT_ERROR")
        throw new UsageError(e.message, "BAD_SCRIPT");
      throw e;
    }
    if (!ev.hasDefault)
      throw new UsageError(
        "the script must `export default async function (args) { ... }`",
        "BAD_SCRIPT",
      );
    return checkMeta(ev.meta);
  } finally {
    sandbox.dispose();
  }
}

class Semaphore {
  private active = 0;
  private waiting: (() => void)[] = [];
  constructor(private readonly size: number) {}
  async acquire() {
    if (this.active >= this.size)
      await new Promise<void>((r) => this.waiting.push(r));
    this.active++;
  }
  release() {
    this.active--;
    this.waiting.shift()?.();
  }
}

type Verb = "INSERT" | "UPDATE" | "DELETE";
/**
 * A proposed write as it is sent, with RETURNING <target>.* appended. `pk` is the primary key its rows
 * are read by before it runs; empty when they are not (an INSERT, a DELETE, a table with no primary key).
 */
interface Write {
  source: string;
  text: string;
  params: unknown[];
  verb: Verb;
  table: string;
  pk: string[];
}

/**
 * Where the verb and the table of a proposed write are read from: the statement must start with its verb. The
 * table's name must end where white space, a comment, a parenthesis or a semicolon starts, so that a name this
 * cannot read whole, such as U&"..." with Unicode escapes, is refused rather than read as its first word. ONLY is a
 * reserved word, never a table's name, so it is not read as one when the name after it cannot be read.
 */
const WRITE =
  /^\s*(?:(?:--[^\n]*\n|\/\*[\s\S]*?\*\/)\s*)*(UPDATE|DELETE\s+FROM|INSERT\s+INTO)\s+(?:ONLY\s+)?(?!ONLY(?![\w$]))((?:"(?:[^"]|"")+"|[A-Za-z_][\w$]*)(?:\.(?:"(?:[^"]|"")+"|[A-Za-z_][\w$]*))?)(?=$|[\s(;]|--|\/\*)/i;
/**
 * The alias a write gives its table, read right after the table name: `[AS] alias`, past white space and
 * comments. A word that can follow the table name in its own right is not an alias, so `ALIAS_FOLLOWERS`
 * is checked before the word is taken as one.
 */
const ALIAS =
  /^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)+(?:AS(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)+)?("(?:[^"]|"")+"|[A-Za-z_][\w$]*)/i;
const ALIAS_FOLLOWERS = new Set([
  "SET",
  "USING",
  "WHERE",
  "FROM",
  "VALUES",
  "DEFAULT",
  "SELECT",
  "OVERRIDING",
  "ON",
  "RETURNING",
  "WITH",
  "TABLE",
]);
/**
 * A table name as the catalog stores it: a quoted part as written, an unquoted part folded the way the engine
 * folds it, and each part cut as the engine cuts a long name.
 */
const unquote = (name: string, card: DialectCard) => {
  const fold = card.identifiers.unquotedFold;
  return name
    .split(/\.(?=(?:[^"]*"[^"]*")*[^"]*$)/)
    .map((p) =>
      cutName(
        card,
        p.startsWith('"')
          ? p.slice(1, -1).replaceAll('""', '"')
          : fold === "lower"
            ? p.toLowerCase()
            : fold === "upper"
              ? p.toUpperCase()
              : p,
      ),
    )
    .join(".");
};

/**
 * Read a write statement the way the engine's lexer does, skipping string literals, quoted names and
 * comments: whether it has a RETURNING clause of its own, the text before one trailing semicolon, and
 * whether anything but white space and comments follows that semicolon. A regular expression on the raw
 * text cannot tell a RETURNING clause from the word in a literal or a comment.
 */
function scanWrite(text: string): {
  body: string;
  returning: boolean;
  more: boolean;
} {
  let returning = false;
  let semi = -1;
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (text.startsWith("--", i)) {
      const end = text.indexOf("\n", i);
      i = end < 0 ? text.length : end + 1;
      continue;
    }
    if (text.startsWith("/*", i)) {
      let depth = 0;
      do {
        if (text.startsWith("/*", i)) {
          depth++;
          i += 2;
        } else if (text.startsWith("*/", i)) {
          depth--;
          i += 2;
        } else i++;
      } while (depth > 0 && i < text.length);
      continue;
    }
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (semi >= 0) return { body: text.slice(0, semi), returning, more: true };
    if (ch === "'" || ch === '"') {
      // E'...' is the one literal with backslash escapes.
      const escapes =
        ch === "'" &&
        /[eE]/.test(text[i - 1] ?? "") &&
        !/[\w$]/.test(text[i - 2] ?? "");
      i++;
      while (i < text.length) {
        if (escapes && text[i] === "\\") i += 2;
        else if (text[i] === ch && text[i + 1] === ch) i += 2;
        else if (text[i++] === ch) break;
      }
      continue;
    }
    const dollar =
      ch === "$" ? /^\$(?:[A-Za-z_][\w]*)?\$/.exec(text.slice(i)) : null;
    if (dollar) {
      const end = text.indexOf(dollar[0], i + dollar[0].length);
      i = end < 0 ? text.length : end + dollar[0].length;
      continue;
    }
    if (ch === ";") {
      semi = i++;
      continue;
    }
    const word = /^[A-Za-z_][\w$]*/.exec(text.slice(i));
    if (word) {
      if (word[0].toUpperCase() === "RETURNING") returning = true;
      i += word[0].length;
      continue;
    }
    i++;
  }
  return {
    body: semi >= 0 ? text.slice(0, semi) : text,
    returning,
    more: false,
  };
}

export async function run(opts: RunOptions): Promise<RunOutcome> {
  const t0 = performance.now();
  const mode: Mode = opts.mode ?? "observe";
  const approve = new Set(opts.approve ?? []);
  const progress = opts.progress ?? (() => {});
  const runId = `run_${randomBytes(6).toString("hex")}`;
  const sha256 = sha(opts.script);
  const defaultLimit = opts.defaultLimit ?? 1000;
  const concurrency = opts.concurrency ?? 4;

  let meta: Meta | undefined;
  let limits: Limits = resolveLimits(opts.budget, undefined);
  let folder: RunFolder | null = null;
  /** The ledger of applied tokens, kept in the runs directory. A run with no runs directory keeps none. */
  const ledger = opts.runsDir
    ? new Ledger(opts.runsDir, opts.earlierLedgers)
    : null;
  let earlier: EarlierRun | undefined;
  const adapters = new Map<string, Adapter>();
  /** The workspace, `local`. It opens on the first call that needs it, and the run closes it with the sources. */
  const workspace = new Workspace();
  const cards = new Map<string, DialectCard>();
  /** The restricted columns of each source that has any. Every result of a statement on such a source passes through restrictResult. */
  const restricted = new Map<string, Restricted>();
  /** The Toolbox tools attached to the run's toolbox sources, each with its source. */
  const attached = new Map<string, string>();
  /** Whether a call is one of those tools, which the adapter's callTool runs instead of execute. */
  const toolOf = (ev: EvidenceEntry) =>
    ev.kind === "tool" &&
    ev.tool !== undefined &&
    attached.get(ev.tool) === ev.source;
  const envSources: Envelope["sources"] = [];
  const evidence: EvidenceEntry[] = [];
  const changes: Envelope["changes"] = [];
  const artifacts: Envelope["artifacts"] = [];
  /**
   * The changes the script made to notes, by "<source>/<id>", the last change to a note replacing the earlier ones,
   * written when the run returns; the ids a replay took from the journal; and the ids the envelope lists, filled
   * only once the run has returned.
   */
  const noteChanges = new Map<string, NoteChange>();
  const replayedNoteIds = new Set<string>();
  const noteIds: string[] = [];
  const warnings: string[] = [...(opts.warnings ?? [])];
  /**
   * A raise site's own advice for a failed call, by its ref. It is kept here, on the host, because the evidence
   * entry's error is also what the journal and the sandbox get; the envelope adds next and see only in finish.
   */
  const siteNext = new Map<string, string>();
  /**
   * The refs of the calls that succeeded and that --resume of this run would answer from its journal, by the rules of
   * the cache below: not propose or apply, not a workspace statement, and not catalog.notes or catalog.search.
   */
  const resumable = new Set<string>();
  const spent = { statements: 0, rows: 0, resultBytes: 0, artifactBytes: 0 };
  /**
   * What the calls the journal answered cost the run that journaled them. Such a call spends nothing, but the script's
   * meters count it as that run did, so that a script that reads its budget sees on --resume and --replay what the
   * original saw. That holds only where no other call is in flight: the journal answers all the pending calls of a
   * pipeline or of functions passed to parallel at once, while the original counted each call when its rows
   * arrived, so a reading taken between those arrivals can differ. The run's own meters, which the budgets are
   * checked against and the envelope reports, leave it out.
   */
  const credit = { statements: 0, rows: 0 };
  /** What the journaled unit in progress (a call, a table lookup, a note) has spent, which its journal entry records as its cost. */
  const costs = new AsyncLocalStorage<{ statements: number; rows: number }>();
  const costed = <T>(f: () => Promise<T>) =>
    costs.run({ statements: 0, rows: 0 }, f);
  /** Rows that calls in flight may still read: each holds the most its statement can return. */
  let reservedRows = 0;
  /** Calls waiting for rows that calls in flight hold. Each is woken when a reservation is given back. */
  const rowWaiters: (() => void)[] = [];
  const seen = new Map<string, number>();
  const cache = new Map<string, JournalEntry>();
  const replayed = new Map<string, JournalEntry>();
  const pendingChanges = new Map<
    string,
    Write & { affected: number; pre: string | null; post: string | null }
  >();
  /** Tokens an apply has started on in this run, whether it committed or not. */
  const claimed = new Set<string>();
  /** Host calls the script has made and that have not answered yet. */
  const inflight = new Set<Promise<unknown>>();
  /** Set once the script has settled: from then on no new call is sent. */
  let closed = false;
  const semaphores = new Map<string, Semaphore>();
  /** The error that ended the run, with the raise site's own next when it gave one. The next never reaches the sandbox. */
  let fatal:
    | { code: string; message: string; ref?: string; next?: string }
    | undefined;
  let sandbox: Sandbox | undefined;
  let deadline = Infinity;
  const shown = new Set<string>();

  const elapsed = () => Math.round(performance.now() - t0);
  const meters = () => ({
    statements: { total: limits.statements, spent: spent.statements },
    rows: { total: limits.rows, spent: spent.rows },
    seconds: {
      total: limits.seconds,
      spent: +((performance.now() - t0) / 1000).toFixed(3),
    },
  });
  /**
   * The meters as the script reads them. A script has no clock, so the time spent is not sent into the
   * sandbox: a value that changes with the wall clock would make a resumed or replayed run differ.
   */
  const scriptMeters = () => {
    const m = meters();
    return {
      statements: {
        ...m.statements,
        spent: m.statements.spent + credit.statements,
      },
      rows: { ...m.rows, spent: m.rows.spent + credit.rows },
      seconds: { total: m.seconds.total },
    };
  };
  const group = (p: string | null) => {
    if (p && !shown.has(p)) {
      shown.add(p);
      progress(`▸ ${p}`);
    }
  };

  /**
   * The error as the envelope shows it, with next and see. They are added only here, to copies, so that the journal
   * never holds them: a replay compares what it journaled, and shows today's advice for an old run's error.
   */
  const advised = (err: EnvelopeError, next?: string): EnvelopeError => ({
    ...err,
    ...hintOf(err.code, next),
  });
  const finish = (
    body: { result?: unknown; error?: EnvelopeError },
    exit: Exit,
  ): RunOutcome => {
    let error = body.error && advised(body.error, body.error.next);
    // A query failed after other calls succeeded: a resume answers those from this run's journal. A replay journals
    // nothing of its own to resume from.
    if (
      error &&
      exit === EXIT.query &&
      folder &&
      !opts.replay &&
      evidence.some((ev) => !ev.error && resumable.has(ev.ref))
    )
      error = {
        ...error,
        next: `${error.next} Fix the statement and rerun with --resume ${runId}; the calls the journal can answer are not sent again.`,
      };
    const envelope: Envelope = {
      ok: exit === EXIT.ok,
      script: {
        name: meta?.name ?? null,
        sha256,
        path: folder ? `${folder.dir}/script.ts` : null,
      },
      run: {
        id: runId,
        mode,
        elapsed_ms: elapsed(),
        resumed_from: opts.resume ?? null,
        replay: !!opts.replay,
      },
      sources: envSources,
      ...(exit === EXIT.ok ? { result: body.result ?? null } : { error }),
      evidence: evidence.map((ev) =>
        ev.error
          ? { ...ev, error: advised(ev.error, siteNext.get(ev.ref)) }
          : ev,
      ),
      changes,
      artifacts,
      ...(noteIds.length ? { notes: noteIds } : {}),
      warnings,
      budget: {
        ...meters(),
        result_bytes: { total: limits.resultBytes, spent: spent.resultBytes },
        artifact_bytes: {
          total: limits.artifactBytes,
          spent: spent.artifactBytes,
        },
        ...(limits.estimatedRows !== undefined
          ? { estimated_rows: { limit: limits.estimatedRows } }
          : {}),
      },
    };
    folder?.write(
      "result.json",
      JSON.stringify(
        opts.storeResult === false
          ? { ...envelope, result: undefined }
          : envelope,
        null,
        2,
      ),
    );
    return { exit, envelope };
  };
  /** End the run with an error. Its exit code comes from the one table of codes in errors.ts. */
  const failWith = (
    code: Code,
    message: string,
    extra: Partial<EnvelopeError> = {},
  ) => finish({ error: { code, message, ...extra } }, exitOf(code));

  // ------------------------------------------------------------------ before the script runs
  try {
    if (opts.resume && opts.replay)
      throw new UsageError("--resume and --replay cannot be used together");
    if (mode !== "observe" && mode !== "propose" && mode !== "apply")
      throw new UsageError(
        `mode ${JSON.stringify(mode)}: observe, propose or apply`,
      );
    const names = Object.keys(opts.sources);
    if (names.includes(WORKSPACE))
      throw new UsageError(
        `a source may not be named ${WORKSPACE}: that name is the run's workspace`,
        "BAD_CONFIG",
      );
    if ((opts.resume || opts.replay) && !opts.runsDir)
      throw new UsageError("--resume and --replay need a runs folder");
    if (opts.replay)
      earlier = readRun(opts.runsDir!, opts.replay, opts.missingRunNext);
    if (opts.resume)
      earlier = readRun(opts.runsDir!, opts.resume, opts.missingRunNext, false);
    const sourceNames = opts.replay
      ? earlier!.sources.map((s) => s.name)
      : names;
    if (!sourceNames.length) throw new UsageError("no source is configured");
    // A replay keeps the earlier run's default source; a run recorded before the mark
    // was kept had its default source first.
    const defaultSource =
      opts.defaultSource ??
      (opts.replay
        ? earlier!.sources.find((s) => s.default)?.name
        : undefined) ??
      sourceNames[0]!;
    if (!sourceNames.includes(defaultSource))
      throw new UsageError(`default source ${defaultSource} is not configured`);

    // meta is read without the args, as nf check reads it, because meta.args is what the args are checked against.
    // The tools the run offers depend on the toolset and the sources only, so the meta is read with them before
    // the identity is verified, which may reach an authorization server.
    // The tools attached to the run's toolbox sources. A source with restricted columns offers none, because a tool's
    // result has no column origins that the restricted check could read.
    for (const name of sourceNames)
      for (const tool of opts.sources[name]?.tools ?? []) {
        if (opts.sources[name]!.restricted?.length)
          throw new UsageError(
            `source ${name} restricts columns, so its Toolbox tools cannot run: their results do not say which columns they read. Remove restricted, or move the tools to another source`,
            "BAD_CONFIG",
          );
        if (attached.has(tool))
          throw new UsageError(
            `the tool ${tool} is attached to two sources, ${attached.get(tool)} and ${name}; rename one of them`,
            "BAD_CONFIG",
          );
        attached.set(tool, name);
      }
    const attachedList = [...attached].map(([name, source]) => ({
      name,
      source,
    }));
    const offered = opts.toolbox
      ? [
          ...offeredTools(opts.toolbox, {
            ...(opts.toolset !== undefined ? { toolset: opts.toolset } : {}),
            sources: sourceNames,
          }).map((t) => ({ name: t.name, source: t.source })),
          ...attachedList,
        ]
      : attached.size
        ? attachedList
        : undefined;
    meta = await readMeta(opts.script, sourceNames, offered);
    const argErrors = schemaErrors(meta.args, opts.args ?? {});
    if (argErrors.length)
      throw new UsageError(
        `args do not match meta.args: ${argErrors.join("; ")}`,
        "BAD_ARGS",
      );
    const paramErrors = opts.argsSchema
      ? schemaErrors(opts.argsSchema, opts.args ?? {})
      : [];
    if (paramErrors.length)
      throw new UsageError(
        `args do not match the script's @param lines: ${paramErrors.join("; ")}`,
        "BAD_ARGS",
      );
    if (meta.sources !== "many" && sourceNames.length > 1)
      throw new UsageError(
        `this script reads one source and ${sourceNames.length} are configured: pick one, or set meta.sources to "many"`,
        "TOO_MANY_SOURCES",
      );
    limits = resolveLimits(opts.budget, meta);
    deadline = performance.now() + limits.seconds * 1000;

    if (opts.runsDir) {
      folder = new RunFolder(opts.runsDir, runId);
      folder.write("script.ts", opts.script);
    }
    // The identity is verified before any source signs on. A replay verifies it too, because the values that
    // claims fill are part of each tool call's journal key.
    const tools: BoundTools | undefined = opts.toolbox
      ? await bindTools(opts.toolbox, {
          identity: opts.identity ?? {},
          ...(opts.toolset !== undefined ? { toolset: opts.toolset } : {}),
          sources: sourceNames,
        })
      : undefined;
    if (tools) warnings.push(...tools.warnings);
    // A workspace statement is never answered from the journal, because its answer depends on the tables the
    // resumed run loads, which may differ from the earlier run's.
    if (earlier && opts.resume)
      for (const e of earlier.entries)
        if (!e.error && CACHEABLE.has(e.kind) && e.source !== WORKSPACE)
          cache.set(e.key, e);
    if (earlier && opts.replay)
      for (const e of earlier.entries) replayed.set(e.key, e);

    if (opts.replay) {
      for (const s of earlier!.sources) {
        cards.set(s.name, s.card);
        const recorded = s.envelope;
        // A run recorded before the envelope carried the contract version has it only in its card.
        const contract = s.card?.contract;
        if (recorded)
          envSources.push(
            recorded.contract || !contract
              ? recorded
              : { ...recorded, contract },
          );
      }
    } else {
      for (const name of sourceNames) {
        const spec = opts.sources[name]!;
        const adapter = await spec.connect();
        adapters.set(name, adapter);
        cards.set(name, adapter.card);
        // A toolbox source names the attached tools its sidecar left out.
        for (const w of (adapter as Partial<ToolboxAdapter>).warnings ?? [])
          warnings.push(`source ${name}: ${w}`);
        checkContract(name, adapter.card?.contract);
        const id: Identity = adapter.identity;
        if (!id.safe && !spec.allowUnsafeIdentity)
          throw new SignOnError(
            name,
            `source ${name}: the identity ${id.user} can bypass read-only mode (${id.reasons.join(", ")}). Sign on as a role without these privileges`,
            "IDENTITY_UNSAFE",
          );
        if (!id.safe)
          warnings.push(
            `source ${name}: the reading identity ${id.user} can bypass read-only mode (${id.reasons.join(", ")}), and the source accepts it`,
          );
        if (id.canWrite && !spec.allowWritableReader)
          throw new SignOnError(
            name,
            `source ${name}: the reading identity ${id.user} may write (${id.reasons.join(", ") || "it holds a write privilege"}). Sign on as a read-only role, or set allowWritableReader for this source to rely on the engine's read-only session alone`,
            "IDENTITY_MAY_WRITE",
          );
        if (id.canWrite)
          warnings.push(
            `source ${name}: the reading identity ${id.user} may write; only the engine's read-only ${adapter.card.features.readOnly} guards the read path`,
          );
        if (spec.restricted?.length)
          restricted.set(
            name,
            await restrictSource(
              name,
              adapter,
              spec.restricted,
              opts.tokenKeyFile,
            ),
          );
        envSources.push({
          name,
          engine: adapter.card.engine,
          version: adapter.card.version,
          level: adapter.card.level,
          contract: adapter.card.contract,
          identity: { user: id.user, can_write: id.canWrite },
          read_only: [
            ...(id.canWrite ? [] : ["identity"]),
            adapter.card.features.readOnly,
          ].filter((v, i, a) => a.indexOf(v) === i),
          ...connectorOf(adapter),
          ...jobOf(adapter),
        });
        semaphores.set(name, new Semaphore(concurrency));
      }
      folder?.writeSources(
        envSources.map((e) => ({
          name: e.name,
          card: cards.get(e.name)!,
          envelope: e,
          ...(e.name === defaultSource ? { default: true } : {}),
        })),
      );
    }

    // ---------------------------------------------------------------- the bridge
    const stop = (code: Code, message: string, next?: string): never => {
      throw new StopError(code, message, next);
    };
    const keyOf = (parts: unknown[]) => {
      const base = sha(parts).slice(0, 24);
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      return `${base}:${n}`;
    };
    const remainingMs = () =>
      Math.max(MIN_STATEMENT_MS, Math.floor(deadline - performance.now()));
    /** The text each call's trace comment was added to, by ref, so that an engine's error on it can be read back without the comment. */
    const taggedText = new Map<string, string>();
    /** A statement as it is sent: with its trace comment when the run adds them. The evidence keeps it without. */
    const tagged = (adapter: Adapter, text: string, ref: string) => {
      if (!opts.traceTags) return text;
      const sent = withTraceTag(text, runId, ref, {
        quote: adapter.card.identifiers.quote,
        dollarQuotes: adapter.card.parameters.style === "numbered",
      });
      if (sent !== text) taggedText.set(ref, text);
      return sent;
    };
    /**
     * Spend statements in the same synchronous step as the check, before the await they pay for, so
     * that calls running in parallel cannot all pass the check before any of them counts.
     */
    const takeStatements = (n: number) => {
      if (spent.statements + n > limits.statements)
        stop(
          "BUDGET_EXCEEDED",
          `the statement budget of ${limits.statements} is spent`,
          NEXT.statements,
        );
      spent.statements += n;
      const cost = costs.getStore();
      if (cost) cost.statements += n;
    };
    /** Journal an entry with the cost of the unit in progress, unless it carries the cost of the run that first journaled it. */
    const journal = (entry: JournalEntry) => {
      const cost = costs.getStore();
      folder?.append(
        cost && !("cost" in entry) ? { ...entry, cost: { ...cost } } : entry,
      );
    };
    /**
     * Count a call that the journal answered in the script's meters at what it cost the run that journaled it, less
     * what this run has already spent on it. The rows of a load's query are left to the load, which counts them.
     */
    const creditFrom = (e: JournalEntry | undefined, rows = true) => {
      const c = e?.cost as { statements?: number; rows?: number } | undefined;
      if (!c) return;
      const here = costs.getStore();
      credit.statements += Math.max(
        0,
        (c.statements ?? 0) - (here?.statements ?? 0),
      );
      if (rows) credit.rows += Math.max(0, (c.rows ?? 0) - (here?.rows ?? 0));
    };
    /**
     * End the run with this error, even when the script catches the exception it gets. `next` is the raise site's own
     * advice: it is kept on the host for the envelope, and the sandbox gets the error without it.
     */
    const halt = (err: EnvelopeError, next?: string) => {
      fatal ??= {
        code: err.code,
        message: err.message,
        ...(err.ref ? { ref: err.ref } : {}),
        ...(next ? { next } : {}),
      };
      sandbox?.abort({
        name: "StopError",
        message: err.message,
        details: { ...err },
      });
    };

    /** The real names, for an error the engine reported without them. Not evidence: the catalog is read directly. */
    const candidatesFor = async (
      adapter: Adapter,
      code: string,
      text: string,
    ) => {
      try {
        const tables = await adapter.catalog.tables();
        if (code === "UNKNOWN_TABLE") return tables.map((t) => t.name);
        const used = tables.filter((t) =>
          new RegExp(`(^|[^\\w$"])${t.name}([^\\w$"]|$)`, "i").test(text),
        );
        const cols: string[] = [];
        for (const t of used)
          for (const c of await adapter.catalog.columns(
            `${t.schema}.${t.name}`,
          ))
            cols.push(`${t.name}.${c.name}`);
        return cols;
      } catch {
        return undefined;
      }
    };

    /**
     * The catalog reads that check a named tool's template parameters. They are not evidence, but each spends one
     * statement of the budget, as a catalog call does, after the time budget is checked, and holds the source's slot.
     * With `charge` false a read spends no statement, for the reads behind catalog content (see catalogFor).
     */
    const catalogReader = (
      adapter: Adapter,
      sourceName: string,
      charge = true,
    ): CatalogReader => {
      const read = async <T>(f: () => Promise<T>): Promise<T> => {
        if (fatal) stop(fatal.code as Code, fatal.message, fatal.next);
        if (performance.now() > deadline)
          stop(
            "TIME_EXCEEDED",
            `the time budget of ${limits.seconds} s is spent`,
          );
        if (charge) takeStatements(1);
        const sem = semaphores.get(sourceName)!;
        await sem.acquire();
        try {
          return await f();
        } finally {
          sem.release();
        }
      };
      return {
        tables: () => read(() => adapter.catalog.tables()),
        columns: (table) => read(() => adapter.catalog.columns(table)),
      };
    };
    /**
     * The catalog reads of catalog.search, catalog.sample and catalog.profile: catalogReader's, each made once per run
     * and source and shared by every later call. Never used on a replay, which sends nothing. They check the time
     * budget and hold the source's slot, but spend no statement themselves: the design note has a search send no
     * statement, so its reads of every table's columns cannot spend a budget that a schema of a few hundred tables
     * would exceed. resolveTable charges the lookup of a sample's or a profile's table itself, when it reads.
     */
    const catalogs = new Map<string, CachedCatalog>();
    const catalogFor = (source: string): CachedCatalog => {
      let c = catalogs.get(source);
      if (!c) {
        c = cachedCatalog(catalogReader(adapters.get(source)!, source, false));
        catalogs.set(source, c);
      }
      return c;
    };
    /**
     * A statement that catalog.profile built from the catalog, checked in place of restrictResult. It names a table
     * that holds a restricted column only to measure it, and selects no restricted column's values: for such a column
     * it builds only the counts. So naming such a table does not refuse it, but every other reason a statement is
     * exposed does, such as a view, which may show a restricted value under another name, and so does a result column
     * whose origin is restricted. Only the bridge marks a statement as built, through call()'s `internal` argument,
     * which nothing a script sends can set.
     */
    const restrictBuilt = <T extends Pick<ExecuteResult, "rows" | "columns">>(
      source: string,
      text: string,
      res: T,
    ): T => {
      const keyed = restricted.get(source);
      if (!keyed) return res;
      const e = keyed.exposure(text);
      const other = e
        ? [...e.views, ...e.relations, ...e.routines, ...e.statements]
        : [];
      if (other.length)
        throw new RestrictedError(
          `catalog.profile: the table is or names ${other.join(", ")}, which may show a restricted column's values, so it is not profiled on a source with restricted columns`,
        );
      const hidden = res.columns
        .filter((c) => keyed.isRestricted(c.origin))
        .map((c) => c.name);
      if (hidden.length)
        throw new RestrictedError(
          `catalog.profile: ${hidden.join(", ")} would return a restricted column's values`,
        );
      return res;
    };

    /**
     * What each call that returned rows returned, by its ref, kept on the host so that a load of rows the script
     * holds is traced to its call by the rows themselves, never by what the sandbox says about them. The digest
     * is computed only when a load needs it.
     */
    const returned = new Map<
      string,
      {
        rows: unknown[];
        columns: Column[];
        truncated: boolean;
        digest?: string;
      }
    >();
    /**
     * The refs of sql and named tool calls that set no .opts({ limit }), so that the default limit applies. A load, a
     * catalog.sample and the statements of catalog.profile set their own limits, and catalog calls are not cut by it.
     */
    const defaultCut = new Set<string>();
    const reply = (
      ev: EvidenceEntry,
      res: ExecuteResult,
      cached: boolean,
      elapsedMs: number,
    ) => {
      returned.set(ev.ref, {
        rows: res.rows,
        columns: res.columns,
        truncated: res.truncated,
      });
      // A fresh result, one the journal answered on --resume and one a replay answered all pass here.
      if (res.truncated && defaultCut.has(ev.ref))
        warnings.push(
          `${ev.ref} (${ev.label}) returned ${res.rows.length} rows and was cut at the default limit of ${defaultLimit}, so a result built from it may be incomplete. ` +
            "Aggregate in SQL, set .opts({ limit }), or load the query with local.table, which is not cut.",
        );
      // A column's origin stays on the host: the sandbox gets the column without it.
      return {
        ref: ev.ref,
        label: ev.label,
        columns: res.columns.map(({ origin: _, ...c }) => c),
        rows: res.rows,
        truncated: res.truncated,
        source: ev.source,
        elapsedMs,
        cached,
      };
    };
    /**
     * The call whose result the rows are, unchanged: the call the script names, when its rows are these, and
     * otherwise the first call that returned these rows. An empty array matches only the call the script names.
     */
    const originOf = (rows: unknown[], hint: unknown) => {
      const digest = sha(rows);
      const same = (r: { rows: unknown[]; digest?: string }) => {
        if (r.rows.length !== rows.length) return false;
        r.digest ??= sha(r.rows);
        return r.digest === digest;
      };
      const named = typeof hint === "string" ? returned.get(hint) : undefined;
      if (named && same(named)) return { ref: hint as string, ...named };
      if (!rows.length) return undefined;
      for (const [ref, r] of returned) if (same(r)) return { ref, ...r };
      return undefined;
    };

    /** Open the workspace on its first use and register it like a source, so that the bridge answers local.sql through it. */
    let openingWorkspace: Promise<void> | undefined;
    const openWorkspace = () =>
      (openingWorkspace ??= workspace.open().then((a) => {
        adapters.set(WORKSPACE, a);
        cards.set(WORKSPACE, a.card);
        semaphores.set(WORKSPACE, new Semaphore(concurrency));
      }));

    /**
     * `internal.load`: the statement fills a workspace table, so it has no row limit but the rows budget left.
     * `internal.built`: catalog.profile built the statement from the catalog, and restrictBuilt checks its result.
     */
    const call = (
      c: Record<string, unknown>,
      internal: { load?: boolean; built?: boolean } = {},
    ): Promise<unknown> => costed(() => callUncosted(c, internal));
    const callUncosted = async (
      c: Record<string, unknown>,
      internal: { load?: boolean; built?: boolean },
    ): Promise<unknown> => {
      const options = (
        c.options && typeof c.options === "object" ? c.options : {}
      ) as { phase?: unknown; label?: unknown; limit?: number };
      const kind = String(c.kind);
      /** A named tool runs like a sql call once the toolbox has made its statement. */
      const isSql = kind === "sql" || kind === "tool";
      const sourceName = String(c.source);
      const ref = `q${evidence.length + 1}`;
      // Only a string reaches the evidence: a phase or label of another type is refused below.
      const ev: EvidenceEntry = {
        ref,
        phase: typeof options.phase === "string" ? options.phase : null,
        label: typeof options.label === "string" ? options.label : "",
        kind: KINDS.has(kind) ? kind : "sql",
        source: sourceName,
      };
      evidence.push(ev);
      if (isSql && !internal.load && options.limit == null) defaultCut.add(ref);
      let adapter: Adapter | undefined;
      let r: Rendered | undefined;
      let key = "";
      const t = performance.now();
      try {
        if (
          options.phase !== undefined &&
          options.phase !== null &&
          typeof options.phase !== "string"
        )
          throw new UsageError(
            `.opts({ phase }): the phase is a string, not ${JSON.stringify(options.phase) ?? typeof options.phase}`,
            "BAD_ARGS",
          );
        if (options.label !== undefined && typeof options.label !== "string")
          throw new UsageError(
            `.opts({ label }): the label is a string, not ${JSON.stringify(options.label) ?? typeof options.label}`,
            "BAD_ARGS",
          );
        if (!KINDS.has(kind))
          throw new UsageError(
            `unknown call ${JSON.stringify(kind)}`,
            "SCRIPT_BAD_STATEMENT",
          );
        if (sourceName === WORKSPACE) {
          // The workspace has no writer, and a replay sends nothing, so it never opens there.
          if (kind === "propose" || kind === "apply")
            stop(
              "REFUSED",
              "the workspace has no writer: propose and apply work on a source, not on local",
              NEXT.workspaceWrite,
            );
          if (!opts.replay) await openWorkspace();
        } else if (!cards.has(sourceName))
          throw new UsageError(
            `source ${sourceName} is not configured`,
            "SCRIPT_BAD_STATEMENT",
          );
        if (performance.now() > deadline)
          stop(
            "TIME_EXCEEDED",
            `the time budget of ${limits.seconds} s is spent`,
          );
        // The guard: the mode of the run decides which actions exist at all.
        if (kind === "propose" && mode === "observe")
          stop(
            "REFUSED",
            "this run is in observe mode: propose needs a run started in propose or apply mode",
            "Run the script again with --mode propose to see what the change would do; a proposal writes nothing.",
          );
        if (kind === "apply" && mode !== "apply")
          stop(
            "REFUSED",
            `this run is in ${mode} mode: apply needs a run started in apply mode with the change's token approved`,
            "Stop and tell the person what the message says: only the person decides whether to apply a change, by approving its token.",
          );
        adapter = adapters.get(sourceName);
        if (
          (kind === "propose" || kind === "apply") &&
          !opts.replay &&
          !adapter?.transaction
        )
          stop(
            "REFUSED",
            `source ${sourceName} has no writer identity: propose and apply need one (conformance level 3)`,
            "Stop and tell the person what the message says: the source needs a writer identity in nf.yaml before a change can be proposed on it.",
          );

        let keyParts: unknown[];
        if (kind === "catalog") {
          const name = String(c.name);
          const params = Array.isArray(c.params) ? c.params : [];
          // Search checks its arguments first, so that any bad argument to it is BAD_ARGS, as the bridge schema says.
          if (
            name === "search" &&
            (params.length !== 1 ||
              typeof params[0] !== "string" ||
              !params[0].trim())
          )
            throw new UsageError(
              "catalog.search(text): give the text to look for",
              "BAD_ARGS",
            );
          if (
            !CATALOG_CALLS.has(name) ||
            params.length > 1 ||
            params.some((p) => typeof p !== "string")
          )
            throw new UsageError(
              `catalog.${name}: not a catalog call`,
              "SCRIPT_BAD_STATEMENT",
            );
          if (name === "notes" && params.length !== 1)
            throw new UsageError(
              "catalog.notes(table): name the table",
              "SCRIPT_BAD_STATEMENT",
            );
          ev.statement = `catalog.${name}(${params.map((p) => JSON.stringify(p)).join(", ")})`;
          keyParts = [sourceName, kind, name, params];
        } else if (kind === "apply") {
          ev.token = String(c.token);
          keyParts = [sourceName, kind, ev.token];
        } else if (
          kind === "tool" &&
          attached.get(String(c.tool)) === sourceName
        ) {
          // A Toolbox tool attached to the source: the sidecar runs it as Toolbox does, so nf has no statement to
          // check or show. Its arguments are the call's identity in the journal.
          ev.tool = String(c.tool);
          ev.label ||= `tools.${ev.tool}`;
          ev.params = [c.args ?? {}];
          r = { text: "", canonical: "", params: [] };
          keyParts = [
            sourceName,
            kind,
            ev.tool,
            "attached",
            c.args ?? null,
            options.limit ?? null,
          ];
        } else if (kind === "tool") {
          if (!tools)
            throw new UsageError(
              "this run has no named tools",
              "SCRIPT_BAD_STATEMENT",
            );
          ev.tool = String(c.tool);
          // A replay reads no catalog, so it cannot repeat the check of a template parameter against the catalog. The
          // original run journals the refusal of the tool's arguments under this key, and a replay ends with it too.
          const argsKey = keyOf([
            sourceName,
            "tool arguments",
            ev.tool,
            c.args ?? null,
          ]);
          const refused = opts.replay
            ? (replayed.get(argsKey)?.error as
                | { code: Code; message: string }
                | undefined)
            : undefined;
          if (refused) {
            creditFrom(replayed.get(argsKey));
            throw new UsageError(refused.message, refused.code);
          }
          let prepared: Awaited<ReturnType<typeof tools.prepare>>;
          try {
            prepared = await tools.prepare(
              ev.tool,
              sourceName,
              c.args,
              cards.get(sourceName)!,
              adapter ? catalogReader(adapter, sourceName) : undefined,
            );
          } catch (e) {
            if (e instanceof UsageError && !opts.replay)
              journal({
                key: argsKey,
                ref,
                kind,
                source: sourceName,
                error: { code: e.code, message: e.message },
              });
            throw e;
          }
          r = {
            text: prepared.text,
            canonical: prepared.text,
            params: prepared.params,
          };
          Object.assign(ev, { statement: r.text, params: r.params });
          ev.label ||= `tools.${ev.tool}`;
          keyParts = [
            sourceName,
            kind,
            ev.tool,
            r.text,
            r.params,
            options.limit ?? null,
          ];
        } else {
          r = render(adapter ?? null, c.parts);
          if (adapter) {
            ev.statement = r.text;
            if (r.canonical !== r.text) ev.portable = r.canonical;
          } else ev.portable = r.canonical;
          ev.params = r.params;
          keyParts = [
            sourceName,
            kind,
            r.canonical,
            r.params,
            kind === "sql"
              ? internal.load
                ? "load"
                : (options.limit ?? null)
              : null,
          ];
        }
        ev.label ||=
          kind === "catalog"
            ? ev.statement!
            : kind === "apply"
              ? `apply ${ev.token}`
              : (r?.canonical ?? "").replace(/\s+/g, " ").slice(0, 60);
        key = keyOf(keyParts);
        // Whether a resume of this run answers the call from its journal once it succeeds, as the cache's rules decide.
        const answerable =
          CACHEABLE.has(kind) &&
          sourceName !== WORKSPACE &&
          !(kind === "catalog" && (c.name === "notes" || c.name === "search"));

        // The guard of observe mode: a statement that calls a routine with side effects, or that is a
        // session statement, from the card's lists is refused before it is sent. A replay sends nothing and
        // gets the refusal from the journal, where the original run recorded it.
        // On the workspace the guard runs in every mode, because propose and apply never apply to it.
        if (
          isSql &&
          (mode === "observe" || sourceName === WORKSPACE) &&
          !opts.replay
        ) {
          const refusal = guardRefusal(cards.get(sourceName)!, r!.text);
          if (refusal) throw new GuardError(refusalMessage(refusal));
        }
        // The source's block list: every statement the script sends on the source, in every mode, propose
        // included. It is read with the card's rules for names, so it matches as the guard does.
        const block = opts.sources[sourceName]?.block;
        if (
          r &&
          block &&
          !opts.replay &&
          kind !== "catalog" &&
          kind !== "apply"
        ) {
          const refusal = blockRefusal(cards.get(sourceName)!, block, r.text);
          if (refusal) throw new GuardError(blockMessage(refusal, sourceName));
        }

        // Replay: nothing is sent.
        if (opts.replay) {
          const e = replayed.get(key);
          if (!e)
            stop(
              "REPLAY_MISS",
              `${ref} (${ev.label}) is not in the journal of ${opts.replay}: a replay sends nothing`,
            );
          creditFrom(e, !internal.load);
          Object.assign(ev, {
            statement: e!.statement ?? ev.statement,
            cached: true,
            elapsed_ms: 0,
            ...(e!.ran_at ? { ran_at: e!.ran_at } : {}),
          });
          if (e!.error) {
            const err = e!.error as unknown as EnvelopeError;
            ev.error = err;
            const isStop = err.code in STOP_EXIT;
            const next = causeNext(err.code, err.message, sourceName);
            if (next) siteNext.set(ref, next);
            // A stop halted the original run, so it halts the replay too.
            if (isStop) halt({ ...err, ref }, next);
            return { error: { ...err, ref, stop: isStop } };
          }
          return replayAnswer(e!, ev);
        }

        // describe and explain send a statement too, unless the answer comes from the journal. A cached
        // answer is journaled again under this run's ref, so that this run can itself be resumed or replayed.
        if (kind === "describe") {
          const hit = cache.get(key);
          if (!hit) takeStatements(1);
          creditFrom(hit);
          const columns = hit
            ? (hit.columns as Column[])
            : await adapter!.describe(tagged(adapter!, r!.text, ref));
          Object.assign(ev, {
            columns: columns.length,
            elapsed_ms: hit ? 0 : Math.round(performance.now() - t),
            cached: !!hit,
          });
          journal(
            hit
              ? { ...hit, ref }
              : {
                  key,
                  ref,
                  kind,
                  source: sourceName,
                  statement: r!.text,
                  columns,
                },
          );
          if (answerable) resumable.add(ref);
          return { columns };
        }
        if (kind === "explain") {
          const hit = cache.get(key);
          if (!hit) takeStatements(1);
          creditFrom(hit);
          const explain = hit
            ? (hit.explain as { estimatedRows: number | null; plan: string })
            : await adapter!.explain(tagged(adapter!, r!.text, ref), r!.params);
          Object.assign(ev, {
            estimated_rows: explain.estimatedRows,
            elapsed_ms: hit ? 0 : Math.round(performance.now() - t),
            cached: !!hit,
          });
          journal(
            hit
              ? { ...hit, ref }
              : {
                  key,
                  ref,
                  kind,
                  source: sourceName,
                  statement: r!.text,
                  explain,
                },
          );
          if (answerable) resumable.add(ref);
          return { explain };
        }
        if (kind === "propose") return await propose(adapter!, r!, ev, key, t);
        if (kind === "apply") return await applyChange(adapter!, ev, key, t);

        // sql and catalog: these run on the source and spend the budget
        // A load has no row limit of its own: it may read every row the budget has left, and stops with the
        // budget error when its statement has more, so that a workspace table never holds a cut result.
        // A search returns at most SEARCH_LIMIT rows and is cut there, not stopped; any other catalog call is cut only
        // by the rows budget, which stops the run.
        const search = kind === "catalog" && c.name === "search";
        const limit = isSql
          ? internal.load
            ? Number.MAX_SAFE_INTEGER
            : (options.limit ?? defaultLimit)
          : search
            ? SEARCH_LIMIT
            : Infinity;
        if (isSql && (!Number.isSafeInteger(limit) || limit < 0))
          throw new UsageError(
            ".opts({ limit }): a whole number of rows",
            "SCRIPT_BAD_STATEMENT",
          );
        // Notes are read afresh on a resume, by catalog.notes and catalog.search: a note accepted earlier may since
        // have been rejected or gone stale.
        const cached =
          kind === "catalog" && (c.name === "notes" || search)
            ? undefined
            : cache.get(key);
        // A journaled result passes through the restricted columns again, in case the earlier run had none. A named
        // tool's result is a statement's result too, so it passes through them as a sql call's does.
        // A statement that catalog.profile built is checked by restrictBuilt, here as on a fresh result.
        const journaled = cached as unknown as ExecuteResult & JournalEntry;
        const hit =
          cached && isSql
            ? internal.built
              ? restrictBuilt(sourceName, r!.text, journaled)
              : restrictResult(
                  restricted.get(sourceName),
                  r!.text,
                  journaled,
                  true,
                )
            : cached;
        if (hit) {
          creditFrom(cached, !internal.load);
          Object.assign(ev, {
            rows: (hit.rows as unknown[]).length,
            truncated: hit.truncated,
            elapsed_ms: 0,
            cached: true,
            ran_at: hit.ran_at,
          });
          journal({ ...hit, ref });
          if (answerable) resumable.add(ref);
          return reply(
            ev,
            hit as unknown as ExecuteResult,
            true,
            hit.elapsed_ms ?? 0,
          );
        }
        let reserved = 0;
        try {
          if (spent.rows >= limits.rows)
            stop(
              "BUDGET_EXCEEDED",
              `the row budget of ${limits.rows} is spent`,
              NEXT.rows,
            );
          // A search reads the catalogs here, before it takes the source's slot, because each read takes the slot of
          // the source it reads. Each read the run has not made before spends a statement.
          const found = search
            ? await searchCatalog(
                String((c.params as unknown[])[0]),
                sourceNames.map((name) => ({
                  name,
                  catalog: catalogFor(name),
                })),
                opts.notesDir ?? null,
                warnInvalid,
              )
            : undefined;
          if (
            isSql &&
            !toolOf(ev) &&
            limits.estimatedRows !== undefined &&
            adapter!.card.features.rowEstimate
          ) {
            takeStatements(1);
            const est = (
              await adapter!.explain(tagged(adapter!, r!.text, ref), r!.params)
            ).estimatedRows;
            ev.estimated_rows = est;
            if (est !== null && est > limits.estimatedRows)
              stop(
                "ESTIMATE_EXCEEDED",
                `the optimizer expects ${est} rows; this run allows ${limits.estimatedRows} per statement. The statement was not run`,
              );
          }
          const sem = semaphores.get(sourceName)!;
          await sem.acquire();
          let res: ExecuteResult;
          let maxRows = 0;
          try {
            // A statement may read at most the rows left, less the rows the statements in flight may still
            // read. The check, the reservation and the statement count are one synchronous step, so parallel
            // calls cannot together pass the budget. The step comes after the semaphore, so only the
            // statements actually running hold rows, not every call queued behind them. A call that cannot
            // have every row it may read because statements in flight hold some waits for them to finish and
            // looks again, so that only the rows actually spent can leave it too few.
            let left: number;
            for (;;) {
              if (fatal) stop(fatal.code as Code, fatal.message, fatal.next);
              const free = limits.rows - spent.rows;
              if (free <= 0)
                stop(
                  "BUDGET_EXCEEDED",
                  `the row budget of ${limits.rows} is spent`,
                  NEXT.rows,
                );
              left = free - reservedRows;
              // A catalog call reads its rows whole, so they are counted when they arrive instead, and it
              // needs only one row free to start.
              if (left >= (isSql ? Math.min(limit, free) : 1)) break;
              await new Promise<void>((resolve) => rowWaiters.push(resolve));
            }
            if (isSql)
              reservedRows += maxRows = reserved = Math.min(limit, left);
            takeStatements(1);
            if (kind === "catalog") {
              const rows = found
                ? (found as unknown as Record<string, unknown>[])
                : c.name === "notes"
                  ? await catalogNotes(
                      adapter!,
                      sourceName,
                      String((c.params as unknown[])[0]),
                    )
                  : await (
                      adapter!.catalog as unknown as Record<
                        string,
                        (...a: unknown[]) => Promise<Record<string, unknown>[]>
                      >
                    )[String(c.name)]!(...((c.params as unknown[]) ?? []));
              maxRows = Math.max(
                0,
                Math.min(limit, limits.rows - spent.rows - reservedRows),
              );
              res = {
                rows: rows.slice(0, maxRows),
                columns: found ? SEARCH_COLUMNS : columnsOf(rows),
                truncated: rows.length > maxRows,
              };
            } else {
              // The call's evidence ref is its call id. Past the call's deadline the runtime cancels this
              // call only; a halt of the whole run cancels everything with cancel() instead.
              const timeoutMs = remainingMs();
              const timer = setTimeout(
                () => void adapter!.cancel(ref).catch(() => {}),
                timeoutMs + CALL_CANCEL_GRACE_MS,
              );
              try {
                res = toolOf(ev)
                  ? await (adapter as ToolboxAdapter).callTool(
                      ev.tool!,
                      c.args,
                      { maxRows, timeoutMs, callId: ref },
                    )
                  : await adapter!.execute(
                      tagged(adapter!, r!.text, ref),
                      r!.params,
                      { maxRows, timeoutMs, callId: ref },
                    );
              } finally {
                clearTimeout(timer);
              }
            }
          } finally {
            sem.release();
          }
          // The one point where a statement's rows arrive: restricted values become tokens here, and an exposed
          // statement with a column that has no origin is refused, before the rows reach the meters, the
          // evidence, the journal or the sandbox. A named tool's statement passes here as a sql call's does. The
          // check reads r.text, the statement without the trace comment that only the copy sent to the source carries.
          if (isSql)
            res = internal.built
              ? restrictBuilt(sourceName, r!.text, res)
              : restrictResult(restricted.get(sourceName), r!.text, res);
          spent.rows += res.rows.length;
          costs.getStore()!.rows += res.rows.length;
          const ranAt = new Date().toISOString();
          const ms = Math.round(performance.now() - t);
          Object.assign(ev, {
            rows: res.rows.length,
            truncated: res.truncated,
            elapsed_ms: ms,
            cached: false,
            ran_at: ranAt,
          });
          if (res.truncated && maxRows < limit)
            stop(
              "BUDGET_EXCEEDED",
              `the row budget of ${limits.rows} is spent: ${ref} had more rows than the ${maxRows} left`,
              NEXT.rows,
            );
          journal({
            key,
            ref,
            kind,
            source: sourceName,
            statement: ev.statement,
            params: ev.params,
            columns: res.columns,
            rows: res.rows,
            truncated: res.truncated,
            elapsed_ms: ms,
            ran_at: ranAt,
          });
          if (answerable) resumable.add(ref);
          group(ev.phase);
          progress(
            `  ${ref} · ${sourceName} · ${ev.label} · ${res.rows.length} rows${res.truncated ? " (cut)" : ""} · ${ms} ms`,
          );
          return reply(ev, res, false, ms);
        } finally {
          if (reserved) {
            reservedRows -= reserved;
            for (const wake of rowWaiters.splice(0)) wake();
          }
        }
      } catch (e) {
        return failed(e, ev, adapter, r, t, key);
      }
    };

    /** Record the identity the write path signed on as, for the envelope. */
    const noteWriter = (source: string, user: unknown) => {
      const s = envSources.find((x) => x.name === source);
      if (s && typeof user === "string") s.writer ??= { user };
    };

    const replayAnswer = (e: JournalEntry, ev: EvidenceEntry) => {
      if (e.kind === "describe") return { columns: e.columns };
      if (e.kind === "explain") return { explain: e.explain };
      if (e.kind === "propose") {
        const change = e.change as {
          token: string;
          source: string;
          verb: Verb;
          table: string;
          affected: number;
        };
        Object.assign(ev, {
          affected: change.affected,
          token: change.token,
          committed: false,
        });
        if (!changes.some((x) => x.token === change.token))
          changes.push({
            token: change.token,
            source: change.source,
            verb: change.verb,
            table: change.table,
            affected: change.affected,
            applied: false,
          });
        noteWriter(e.source, e.writer);
        return { change: { ...change, approved: approve.has(change.token) } };
      }
      if (e.kind === "apply") {
        const applied = e.applied as { token: string; affected: number };
        Object.assign(ev, { affected: applied.affected, committed: true });
        const c = changes.find((x) => x.token === applied.token);
        if (c) c.applied = true;
        noteWriter(e.source, e.writer);
        return { applied: e.applied };
      }
      Object.assign(ev, {
        rows: (e.rows as unknown[]).length,
        truncated: e.truncated,
      });
      // The time the original call took, so that the script sees what the original saw.
      return reply(ev, e as unknown as ExecuteResult, true, e.elapsed_ms ?? 0);
    };

    /** A transaction on the write path. The envelope names the writer once it has signed on. */
    const writerTx = async <T>(
      adapter: Adapter,
      source: string,
      fn: (tx: Transaction) => Promise<T>,
      commit: boolean,
    ): Promise<T> => {
      let signedOn = true;
      try {
        return await adapter.transaction!(fn, {
          commit,
          timeoutMs: remainingMs(),
        });
      } catch (e) {
        if ((e as { code?: unknown }).code === "SIGN_ON_FAILED")
          signedOn = false;
        throw e;
      } finally {
        if (signedOn) noteWriter(source, adapter.writerUser);
      }
    };

    /**
     * Run a write inside its transaction and read the rows it touches: as they were (`before`) and as it
     * leaves them (`after`). A DELETE returns its rows as they were. An UPDATE returns them as it leaves
     * them, which does not show what they held before: an UPDATE that sets a constant leaves the same rows
     * whatever someone else changed. So an UPDATE with a primary key runs once to learn the keys of its
     * rows, is rolled back to a savepoint, reads those rows by key (locking them when it is applied), and
     * runs again. Propose pays for the reads and the second run here, once it knows how many keys there
     * are; apply paid for them up front, from the count it was proposed with (`expected`).
     */
    const touch = async (
      tx: Transaction,
      adapter: Adapter,
      w: Write,
      expected?: number,
    ) => {
      // Each set of rows comes with the columns the engine returned it with, whose origins restricted columns read.
      const none: Column[] = [];
      if (w.verb !== "UPDATE" || !w.pk.length) {
        const out = await tx.execute(w.text, w.params);
        const del = w.verb === "DELETE";
        return {
          affected: out.affectedRows ?? out.rows.length,
          before: del ? out.rows : [],
          beforeColumns: del ? out.columns : none,
          after: del ? [] : out.rows,
          afterColumns: del ? none : out.columns,
        };
      }
      await tx.execute("SAVEPOINT nf_before", []);
      const first = await tx.execute(w.text, w.params);
      const affected = first.affectedRows ?? first.rows.length;
      if (
        !first.rows.length ||
        (expected !== undefined && affected !== expected)
      )
        return {
          affected,
          before: [],
          beforeColumns: none,
          after: first.rows,
          afterColumns: first.columns,
        };
      await tx.execute("ROLLBACK TO SAVEPOINT nf_before", []);
      const chunks = Math.ceil(first.rows.length / KEY_CHUNK);
      if (expected === undefined) takeStatements(chunks + 1);
      const before: Record<string, unknown>[] = [];
      let beforeColumns = none;
      for (let i = 0; i < first.rows.length; i += KEY_CHUNK) {
        const q = render(adapter, [
          `SELECT * FROM ${w.table} WHERE `,
          ...keysIn(adapter.card, w.pk, first.rows.slice(i, i + KEY_CHUNK)),
          expected !== undefined ? " FOR UPDATE" : "",
        ]);
        const got = await tx.execute(q.text, q.params);
        before.push(...got.rows);
        beforeColumns = got.columns;
      }
      const out = await tx.execute(w.text, w.params);
      return {
        affected: out.affectedRows ?? out.rows.length,
        before,
        beforeColumns,
        after: out.rows,
        afterColumns: out.columns,
      };
    };

    const propose = async (
      adapter: Adapter,
      r: Rendered,
      ev: EvidenceEntry,
      key: string,
      t: number,
    ) => {
      const m = WRITE.exec(r.text);
      if (!m)
        stop(
          "REFUSED",
          'propose takes one INSERT, UPDATE or DELETE statement that starts with its verb, followed by its table as a plain or double-quoted name, such as orders or public."Orders"',
          NEXT.propose,
        );
      const verb = m![1]!.split(/\s+/)[0]!.toUpperCase() as Verb;
      const table = m![2]!;
      // The name as the catalog knows it, for the change record: the same however the script quoted it.
      const tableName = unquote(table, adapter.card);
      if (!adapter.card.features.returning)
        stop(
          "REFUSED",
          `propose: ${adapter.card.engine} has no RETURNING, so the rows a change touches cannot be reported`,
          "Stop and tell the person what the message says: nf cannot propose a change on this engine.",
        );
      const scan = scanWrite(r.text);
      if (scan.more)
        stop(
          "REFUSED",
          "propose takes one statement: nothing may follow its semicolon",
          NEXT.propose,
        );
      // The token is bound to whole rows, so the runtime chooses what the write returns. A narrower
      // RETURNING of the script's own would leave the token blind to the columns it leaves out.
      if (scan.returning)
        stop(
          "REFUSED",
          "propose adds RETURNING itself, so that the change is bound to whole rows of its table: remove the statement's RETURNING clause",
          NEXT.propose,
        );
      // Only the target table's rows: RETURNING * of an UPDATE ... FROM or a DELETE ... USING would add
      // the joined tables' columns, which the token is not about and whose names may clash with the
      // target's. The target is named by its alias when the statement gives it one, since the table's own
      // name then no longer refers to it.
      const alias = ALIAS.exec(r.text.slice(m![0].length))?.[1];
      const target =
        alias &&
        (alias.startsWith('"') || !ALIAS_FOLLOWERS.has(alias.toUpperCase()))
          ? alias
          : table;
      // On a line of its own, so that a trailing -- comment cannot swallow it.
      const text = `${scan.body}\nRETURNING ${target}.*`;
      takeStatements(1);
      let pk =
        verb === "UPDATE"
          ? ((await adapter.catalog.keys(unquote(table, adapter.card))).find(
              (k) => k.kind === "primary",
            )?.columns ?? [])
          : [];
      // The write runs in a transaction on the writer identity, and the transaction is rolled back.
      const res = await writerTx(
        adapter,
        ev.source,
        (tx) =>
          touch(tx, adapter, {
            source: ev.source,
            text: tagged(adapter, text, ev.ref),
            params: r.params,
            verb,
            table,
            pk,
          }),
        false,
      );
      const affected = res.affected;
      const order = (
        a: Record<string, unknown>,
        b: Record<string, unknown>,
      ) => {
        for (const k of pk) {
          const d = String(a[k]).localeCompare(String(b[k]), undefined, {
            numeric: true,
          });
          if (d) return d;
        }
        return 0;
      };
      if (verb === "UPDATE" && affected) {
        // Read by the keys the UPDATE leaves, the rows are the ones it touched only when it keeps their keys.
        const why = !pk.length
          ? `${table} has no primary key`
          : res.before.length !== affected
            ? `the change alters the primary key of ${table}`
            : null;
        if (why) {
          warnings.push(
            `${ev.ref}: ${why}, so the change is bound only to the rows as it leaves them. Its token cannot detect a change someone else makes to those rows between propose and apply, and the change has no before sample`,
          );
          pk = [];
        }
      }
      // An INSERT is not bound to rows: a sequence gives it new ids each time. A DELETE is bound to the rows
      // it removes, an UPDATE to its rows before and after, so that the token no longer matches once the
      // data has changed, including by applying the change.
      const pre =
        verb === "DELETE" || (verb === "UPDATE" && pk.length)
          ? rowsDigest(res.before)
          : null;
      const post = verb === "UPDATE" ? rowsDigest(res.after) : null;
      // The digests are of raw rows, restricted values included, and the token leaves the host. On a source
      // with restricted columns it is keyed, so that it cannot confirm a guessed value; elsewhere it is plain.
      const binding = [ev.source, r.canonical, r.params, affected, pre, post];
      const keyed = restricted.get(ev.source);
      const token = `chg_${(keyed ? keyed.digest(binding) : sha(binding)).slice(0, 16)}`;
      let before = (
        verb === "UPDATE" && !pk.length ? [] : [...res.before].sort(order)
      ).slice(0, SAMPLE);
      let after = [...res.after].sort(order).slice(0, SAMPLE);
      const limited = restricted
        .get(ev.source)
        ?.samples(
          r.text,
          { rows: before, columns: res.beforeColumns },
          { rows: after, columns: res.afterColumns },
        );
      if (limited) {
        ({ before, after } = limited);
        if (limited.withheldBefore)
          warnings.push(
            `${ev.ref}: the change's before sample is withheld, because a column it returned is not a plain column of a table, such as a column of a view or of a table with rules, and may show a restricted value`,
          );
        if (limited.withheldAfter)
          warnings.push(
            `${ev.ref}: the change's after sample is withheld, because the statement is exposed to a restricted column and may have copied a value into another column`,
          );
      }
      const change = {
        token,
        source: ev.source,
        verb,
        table: tableName,
        statement: r.text,
        params: r.params,
        affected,
        sample: { before, after },
        approved: approve.has(token),
      };
      pendingChanges.set(token, {
        source: ev.source,
        text,
        params: r.params,
        verb,
        table,
        pk,
        affected,
        pre,
        post,
      });
      if (!changes.some((x) => x.token === token))
        changes.push({
          token,
          source: ev.source,
          verb,
          table: tableName,
          affected,
          applied: false,
        });
      const ranAt = new Date().toISOString();
      Object.assign(ev, {
        affected,
        token,
        committed: false,
        elapsed_ms: Math.round(performance.now() - t),
        ran_at: ranAt,
      });
      journal({
        key,
        ref: ev.ref,
        kind: "propose",
        source: ev.source,
        statement: r.text,
        params: r.params,
        change,
        writer: adapter.writerUser,
        ran_at: ranAt,
      });
      group(ev.phase);
      progress(
        `  ${ev.ref} · propose ${verb} ${tableName} · ${affected} rows · rolled back · ${token}`,
      );
      return { change };
    };

    const applyChange = async (
      adapter: Adapter,
      ev: EvidenceEntry,
      key: string,
      t: number,
    ) => {
      const token = ev.token!;
      const p = pendingChanges.get(token);
      if (!p || p.source !== ev.source)
        stop(
          "APPROVAL_REQUIRED",
          `apply: change ${token} was not proposed in this run, so this run cannot commit it`,
        );
      if (!approve.has(token))
        stop(
          "APPROVAL_REQUIRED",
          `change ${token} is not approved: only a run that a person starts in apply mode, with this token approved, commits it`,
        );
      // The token is claimed in the same synchronous step as the check, before the first await, so that
      // two apply() calls started at once cannot both pass it. A claim is never given back: an apply that
      // failed may have failed after its commit, so its token is not tried again in this run.
      if (claimed.has(token))
        stop(
          "APPROVAL_REQUIRED",
          `change ${token} was already applied, or tried, in this run: an approval applies a change once`,
        );
      claimed.add(token);
      // The ledger refuses a token that an earlier run applied, or may have applied. Its check and the
      // "applying" line below are written in one synchronous step, with no await between them.
      if (ledger) {
        let last: FoundLine | undefined;
        try {
          last = ledger.latest(token);
        } catch (e) {
          stop(
            "APPROVAL_REQUIRED",
            `apply: the ledger of applied tokens cannot be read: ${(e as Error).message}. Fix the file before applying`,
          );
        }
        if (last?.state === "applied")
          stop(
            "APPROVAL_REQUIRED",
            `change ${token} was already applied in run ${last.run}`,
          );
        if (last?.state === "applying")
          stop(
            "APPROVAL_REQUIRED",
            `change ${token} was already applied in run ${last.run}, or may have been: that run did not record whether its commit succeeded, so the token stays refused until a person checks the data and removes that line from ${last.file}`,
          );
      }
      // The statement is set before it runs, so that failed() withholds an engine message that an exposed
      // statement's error may quote a restricted value in, and the journal names the statement that failed.
      Object.assign(ev, { statement: p!.text, params: p!.params });
      // The write, and for an UPDATE read by key, the reads and the second write.
      takeStatements(
        p!.verb === "UPDATE" && p!.pk.length && p!.affected
          ? Math.ceil(p!.affected / KEY_CHUNK) + 2
          : 1,
      );
      ledger?.append({
        token,
        run: runId,
        source: ev.source,
        state: "applying",
      });
      /** Set once the transaction's work is done and the adapter is about to commit. */
      let committing = false;
      let affected: number;
      try {
        affected = await writerTx(
          adapter,
          ev.source,
          async (tx) => {
            const out = await touch(
              tx,
              adapter,
              { ...p!, text: tagged(adapter, p!.text, ev.ref) },
              p!.affected,
            );
            if (out.affected !== p!.affected)
              stop(
                "CHANGE_DRIFTED",
                `the change touched ${out.affected} rows and ${p!.affected} were proposed; it was rolled back`,
              );
            if (p!.pre !== null && rowsDigest(out.before) !== p!.pre)
              stop(
                "CHANGE_DRIFTED",
                "the rows the change touches have changed since it was proposed; it was rolled back",
              );
            if (p!.post !== null && rowsDigest(out.after) !== p!.post)
              stop(
                "CHANGE_DRIFTED",
                "the change leaves its rows other than it did when it was proposed; it was rolled back",
              );
            committing = true;
            return out.affected;
          },
          true,
        );
      } catch (e) {
        // Before the commit, a failure rolls the change back, so the token may be tried again. A failure of
        // the commit itself leaves its outcome unknown, so the ledger keeps the token as applying.
        if (!committing)
          ledger?.append({
            token,
            run: runId,
            source: ev.source,
            state: "rolled_back",
          });
        else if (ledger)
          warnings.push(
            `${ev.ref}: the commit of change ${token} failed and may have taken effect, so ${ledger.path} keeps it as applying and refuses it until a person checks the data and removes that line`,
          );
        throw e;
      }
      ledger?.append({
        token,
        run: runId,
        source: ev.source,
        state: "applied",
      });
      const applied = { token, affected, committed: true as const };
      changes.find((x) => x.token === token)!.applied = true;
      const ranAt = new Date().toISOString();
      Object.assign(ev, {
        statement: p!.text,
        params: p!.params,
        affected,
        committed: true,
        elapsed_ms: Math.round(performance.now() - t),
        ran_at: ranAt,
      });
      journal({
        key,
        ref: ev.ref,
        kind: "apply",
        source: ev.source,
        statement: p!.text,
        params: p!.params,
        applied,
        writer: adapter.writerUser,
        ran_at: ranAt,
      });
      group(ev.phase);
      progress(`  ${ev.ref} · apply ${token} · ${affected} rows · committed`);
      return { applied };
    };

    const failed = async (
      e: unknown,
      ev: EvidenceEntry,
      adapter: Adapter | undefined,
      r: Rendered | undefined,
      t: number,
      key: string,
    ) => {
      let err: EnvelopeError;
      let isStop: boolean;
      if (e instanceof DbError) {
        // The engine's message on an exposed statement may quote a restricted value, so only its code and SQLSTATE remain.
        // The check reads the statement without its trace comment, as the evidence keeps it. The adapter's own effects
        // refusal is kept: nf builds it from catalog names before anything is sent, so it quotes no value, and the
        // journal must hold it for a replay to give the same advice as the run.
        const scrub =
          ev.statement && !isOutside(e) ? restricted.get(ev.source) : undefined;
        const message = scrub?.exposure(ev.statement!)
          ? scrub.withheldMessage(e.code, e.sqlstate)
          : e.message;
        err = {
          code: e.code,
          message,
          ...(e.sqlstate ? { sqlstate: e.sqlstate } : {}),
          ...(e.position !== undefined ? { position: e.position } : {}),
          ...(e.candidates ? { candidates: e.candidates } : {}),
        };
        // The engine's message and position may quote the statement as it was sent, trace comment and all.
        const sentText = taggedText.get(ev.ref);
        if (sentText !== undefined)
          err = untagError(err, sentText, runId, ev.ref);
        if (
          (e.code === "UNKNOWN_COLUMN" || e.code === "UNKNOWN_TABLE") &&
          adapter &&
          r
        ) {
          const more = await candidatesFor(adapter, e.code, r.text);
          if (more?.length)
            err.candidates = [...new Set([...(err.candidates ?? []), ...more])];
        }
        // On the workspace, only the tables this script loaded are names it may use; DuckDB also offers its own
        // system tables, such as duckdb_constraints.
        if (
          ev.source === WORKSPACE &&
          e.code === "UNKNOWN_TABLE" &&
          err.candidates
        ) {
          const loaded = err.candidates.filter((c) => workspace.holds(c));
          if (loaded.length) err.candidates = loaded;
          else delete err.candidates;
        }
        isStop = e.code in STOP_EXIT;
      } else if (e instanceof StopError) {
        err = { code: e.code, message: e.message };
        isStop = true;
        // The guard refused the statement and sent nothing, or its result was refused for a restricted column.
        // The refusal is journaled so that a replay ends with it too.
        if (
          (e instanceof GuardError || e instanceof RestrictedError) &&
          key &&
          !opts.replay
        )
          journal({
            key,
            ref: ev.ref,
            kind: ev.kind,
            source: ev.source,
            statement: ev.statement,
            params: ev.params,
            error: err as unknown as Record<string, unknown>,
          });
      } else if (e instanceof UsageError || e instanceof SignOnError) {
        err = { code: e.code, message: e.message };
        isStop = true;
      } else {
        err = { code: "INTERNAL", message: (e as Error)?.message ?? String(e) };
        isStop = true;
      }
      Object.assign(ev, {
        elapsed_ms: Math.round(performance.now() - t),
        error: err,
      });
      // The raise site's own advice stays on the host: the journal and the sandbox get the error without it. The
      // cause is read from the error as it is journaled, so that a replay finds the same advice.
      const next =
        (e instanceof StopError ||
        e instanceof UsageError ||
        e instanceof SignOnError
          ? e.next
          : undefined) ?? causeNext(err.code, err.message, ev.source);
      if (next) siteNext.set(ev.ref, next);
      // A failed call is journaled under its key, so that a replay gives the same failure. A resume runs it again.
      if (key && e instanceof DbError && !opts.replay)
        journal({
          key,
          ref: ev.ref,
          kind: ev.kind,
          source: ev.source,
          statement: ev.statement,
          params: ev.params,
          error: err as unknown as Record<string, unknown>,
        });
      group(ev.phase);
      progress(
        `  ${ev.ref} · ${ev.label} · ${isStop ? "refused" : "failed"} ${err.code}`,
      );
      if (isStop) halt({ ...err, ref: ev.ref }, next);
      else
        warnings.push(
          `${ev.ref} (${ev.label}) failed: ${err.code}. ${hintOf(err.code, next).next}`,
        );
      return { error: { ...err, ref: ev.ref, stop: isStop } };
    };

    const save = (payload: { name: string; rows: unknown[] }) => {
      const { name, rows } = payload;
      try {
        if (!folder)
          stop(
            "REFUSED",
            "save: this run keeps no run folder (--no-journal)",
            "Run the script again without --no-journal, or return the rows instead of saving them.",
          );
        const { path, bytes } = folder!.saveArtifact(name, rows, (bytes) => {
          if (spent.artifactBytes + bytes > limits.artifactBytes)
            stop(
              "BUDGET_EXCEEDED",
              `save: ${name} is ${bytes} bytes, and ${limits.artifactBytes - spent.artifactBytes} of the artifact budget of ${limits.artifactBytes} bytes are left`,
              NEXT.artifact,
            );
        });
        spent.artifactBytes += bytes;
        const a = {
          artifact: name,
          path,
          rows: rows.length,
          columns: Object.keys((rows[0] as object) ?? {}),
        };
        artifacts.push(a);
        progress(`  save ${name} · ${rows.length} rows · ${bytes} bytes`);
        return a;
      } catch (e) {
        // A refused save ends the run like any other refusal, even when the script catches it.
        const err = {
          code:
            e instanceof StopError || e instanceof UsageError
              ? e.code
              : "INTERNAL",
          message: (e as Error).message,
        };
        halt(
          err,
          e instanceof StopError || e instanceof UsageError
            ? e.next
            : undefined,
        );
        return { error: { ...err, stop: true } };
      }
    };
    /** Warn once about each note file that is not a valid note. */
    const warnInvalid = (invalid: { path: string; problem: string }[]) => {
      for (const i of invalid) {
        const w = `field note ${i.path} is not served: ${i.problem}`;
        if (!warnings.includes(w)) warnings.push(w);
      }
    };
    /** catalog.notes(table): the accepted, non-stale notes about a table and its columns. */
    const catalogNotes = async (
      adapter: Adapter,
      source: string,
      table: string,
    ) => {
      if (!opts.notesDir) return [];
      const { rows, invalid } = await notesAbout(
        opts.notesDir,
        source,
        table,
        adapter.catalog,
      );
      warnInvalid(invalid);
      return rows as unknown as Record<string, unknown>[];
    };
    /**
     * notes.propose, notes.update and notes.delete: check the request, and keep the change until the run returns.
     * A change is not evidence, so it has no ref. Proposing and updating read the subject's columns, which spends one
     * statement, so that the statement budget bounds both the reads and the notes a run can write; deleting reads
     * nothing. A note that a person accepted or rejected is refused with REFUSED. A replay sends nothing, so it takes
     * the answer from the journal and spends nothing. A refusal ends the run, like a refused save.
     */
    const noteCall = (req: NoteRequest) => costed(() => noteCallUncosted(req));
    const noteCallUncosted = async (req: NoteRequest) => {
      let key = "";
      let source = "";
      const call: NoteCall =
        req.action === "update"
          ? "notes.update"
          : req.action === "delete"
            ? "notes.delete"
            : "notes.propose";
      try {
        if (req.action !== undefined && call === "notes.propose")
          throw new UsageError(
            `notes: ${JSON.stringify(req.action)} is not a notes call; the calls are propose, update and delete`,
            "BAD_ARGS",
          );
        // A note outlives the run, so it is about a configured source. The workspace's tables last only for the run.
        if (req.source === WORKSPACE || !sourceNames.includes(req.source))
          throw new UsageError(
            `${call}: ${req.source} is not a configured source, and a note is about a table of one; the workspace's tables last only for the run`,
            "BAD_ARGS",
          );
        source = req.source;
        const p =
          call === "notes.propose"
            ? checkProposal(req, evidence)
            : call === "notes.update"
              ? checkUpdate(req, evidence)
              : { source, id: checkId(req.id, call) };
        // A proposal keeps the key it has always had, so that the journal of an earlier run still replays.
        key = keyOf(
          call === "notes.propose" ? ["note", p] : ["note", req.action, p],
        );
        if (opts.replay) {
          const e = replayed.get(key);
          if (!e)
            stop(
              "REPLAY_MISS",
              `${call} (${"table" in p ? p.table : (p as { id: string }).id}) is not in the journal of ${opts.replay}: a replay sends nothing`,
            );
          creditFrom(e);
          // A request the original run refused ends the replay with the same refusal.
          if (e!.error) {
            const err = e!.error as { code: string; message: string };
            halt(err, causeNext(err.code, err.message, source));
            return { error: { ...err, stop: true } };
          }
          const id = (e!.note as Note).id;
          // The original run listed the notes it wrote or kept, so a note it deleted later is not listed either.
          if (call === "notes.delete") replayedNoteIds.delete(id);
          else replayedNoteIds.add(id);
          return { id };
        }
        if (!opts.notesDir)
          stop(
            "REFUSED",
            `${call}: this run has no notes folder`,
            NEXT.noNotes,
          );
        const dir = opts.notesDir!;
        const accept = opts.sources[source]?.notesAccept ?? "auto";
        const pending = (id: string) => noteChanges.get(`${source}/${id}`);
        const onFile = (id: string) =>
          readNotes(dir, source).notes.find((f) => f.note.id === id)?.note;
        /**
         * The note an update or a delete names: as this run left it, or else as it is on file. A note on file that a
         * person decided about is refused even when this run proposed the same text first.
         */
        const current = (id: string): Note => {
          const change = pending(id);
          if (change?.op === "delete")
            throw new UsageError(
              `${call}: this run deleted note ${id} already`,
              "BAD_ARGS",
            );
          const file = onFile(id);
          const note = change?.note ?? file;
          if (!note)
            throw new UsageError(
              `${call}: source ${source} has no note ${id}. catalog.notes(table) lists the notes of a table with their ids`,
              "BAD_ARGS",
            );
          const held = (file && heldByPerson(file)) || heldByPerson(note);
          if (held)
            stop(
              "REFUSED",
              `${call}: ${held}, because a person decided about it`,
              NEXT.heldNote,
            );
          return note;
        };
        let note: Note;
        if (call === "notes.delete") {
          note = current((p as { id: string }).id);
          const change = pending(note.id);
          // A note that this run proposed and that is not on file is simply not written.
          if (change?.op === "propose" && !onFile(note.id))
            noteChanges.delete(`${source}/${note.id}`);
          else
            noteChanges.set(`${source}/${note.id}`, {
              op: "delete",
              source,
              id: note.id,
            });
        } else if (call === "notes.update") {
          const u = p as ReturnType<typeof checkUpdate>;
          const before = current(u.id);
          takeStatements(1);
          note = await rebuildNote(
            before,
            u,
            runId,
            adapters.get(source)!.catalog,
          );
          // An update of a note on file is written over it, even when this run proposed the note first. A note this
          // run proposed that is not on file is still a proposal.
          noteChanges.set(`${source}/${note.id}`, {
            op: onFile(note.id) ? "update" : "propose",
            note,
            accept,
          });
        } else {
          takeStatements(1);
          note = await buildNote(
            p as ReturnType<typeof checkProposal>,
            runId,
            adapters.get(source)!.catalog,
          );
          // The proposal is placed among the notes as this run sees them: a note the run changed shadows its file,
          // and a note it deleted is gone. Under auto, proposing a note again confirms it.
          const changed = [...noteChanges.values()].filter((c) =>
            c.op === "delete" ? c.source === source : c.note.source === source,
          );
          const ids = new Set(
            changed.map((c) => (c.op === "delete" ? c.id : c.note.id)),
          );
          note = placeProposal(
            note,
            [
              ...changed.flatMap((c) => (c.op === "delete" ? [] : [c.note])),
              ...readNotes(dir, source)
                .notes.map((f) => f.note)
                .filter((n) => !ids.has(n.id)),
            ],
            accept,
          );
          // A proposal that lands on a note on file that this run already updated or deleted is written over the
          // file, so the run's last word on the note stands. Any other proposal is checked against the file as it is.
          const before = pending(note.id);
          noteChanges.set(`${source}/${note.id}`, {
            op:
              before && before.op !== "propose" && onFile(note.id)
                ? "update"
                : "propose",
            note,
            accept,
          });
        }
        journal({
          key,
          ref: "",
          kind: "note",
          source,
          note: note as unknown as Record<string, unknown>,
        });
        const verb =
          call === "notes.delete"
            ? "deleted"
            : call === "notes.update"
              ? "updated"
              : "proposed";
        progress(
          `  note ${note.id} · ${note.subject.table}${note.subject.column ? `.${note.subject.column}` : ""} · ${verb}`,
        );
        return { id: note.id };
      } catch (e) {
        const err = {
          code:
            e instanceof StopError ||
            e instanceof UsageError ||
            e instanceof DbError
              ? e.code
              : "INTERNAL",
          message: (e as Error).message,
        };
        // A refusal of the request itself is journaled under its key, so that a replay ends with it too. A spent
        // budget is not: a replay spends nothing, so it never stops on one.
        if (
          key &&
          !opts.replay &&
          (e instanceof UsageError ||
            e instanceof DbError ||
            (e instanceof StopError && e.code === "REFUSED"))
        )
          journal({ key, ref: "", kind: "note", source, error: err });
        halt(
          err,
          e instanceof StopError || e instanceof UsageError
            ? e.next
            : undefined,
        );
        return { error: { ...err, stop: true } };
      }
    };
    /**
     * Charge rows copied into the workspace to the rows meter, once the rows that calls in flight hold leave room
     * for them. A replay charges nothing, as for any call.
     */
    const charge = async (name: string, n: number) => {
      // A replay spends nothing, but the script's rows meter counts the rows as the original run did.
      if (opts.replay) {
        credit.rows += n;
        return;
      }
      for (;;) {
        if (fatal) stop(fatal.code as Code, fatal.message, fatal.next);
        const free = limits.rows - spent.rows;
        if (n > free)
          stop(
            "BUDGET_EXCEEDED",
            `the row budget of ${limits.rows} is spent: local.table ${name} has ${n} rows and ${Math.max(0, free)} are left`,
            NEXT.load,
          );
        if (free - reservedRows >= n) break;
        await new Promise<void>((resolve) => rowWaiters.push(resolve));
      }
      spent.rows += n;
    };
    /**
     * local.table(name, from): fill a workspace table. With a query the script has not awaited, the query runs on
     * its own source through the sql path above, with its guard, budgets, journal and evidence, and its rows stay
     * here: the script gets only the table's name, row count and columns. With rows the script holds, those rows
     * are loaded and charged to the rows meter. Either way a second evidence entry, of kind load, names the table
     * and, when the host can tell, the ref whose rows filled it.
     */
    const load = async (c: Record<string, unknown>): Promise<unknown> => {
      const options = (
        c.options && typeof c.options === "object" ? c.options : {}
      ) as { phase?: unknown; label?: unknown };
      const t = performance.now();
      let ev: EvidenceEntry | undefined;
      let name: string | undefined;
      const entry = () => {
        const e: EvidenceEntry = {
          ref: `q${evidence.length + 1}`,
          phase: typeof options.phase === "string" ? options.phase : null,
          label: typeof options.label === "string" ? options.label : "",
          kind: "load",
          source: WORKSPACE,
        };
        evidence.push(e);
        return e;
      };
      try {
        if (
          options.phase !== undefined &&
          options.phase !== null &&
          typeof options.phase !== "string"
        )
          throw new UsageError(
            `.opts({ phase }): the phase is a string, not ${JSON.stringify(options.phase) ?? typeof options.phase}`,
            "BAD_ARGS",
          );
        if (options.label !== undefined && typeof options.label !== "string")
          throw new UsageError(
            `.opts({ label }): the label is a string, not ${JSON.stringify(options.label) ?? typeof options.label}`,
            "BAD_ARGS",
          );
        if (performance.now() > deadline)
          stop(
            "TIME_EXCEEDED",
            `the time budget of ${limits.seconds} s is spent`,
          );
        // Claimed before the first await, so that two loads started at once cannot both take the name.
        name = workspace.claim(c.name);
        let rows: Record<string, unknown>[];
        let columns: Column[] | undefined;
        let from: string | undefined;
        if (Array.isArray(c.parts)) {
          const answer = (await call(
            {
              kind: "sql",
              source: c.source,
              parts: c.parts,
              options: c.options ?? {},
            },
            { load: true },
          )) as
            | { error: unknown }
            | {
                ref: string;
                rows: Record<string, unknown>[];
                columns: Column[];
                truncated: boolean;
                cached: boolean;
              };
          if ("error" in answer) {
            workspace.release(name);
            return answer;
          }
          if (answer.truncated)
            stop(
              "BUDGET_EXCEEDED",
              `the row budget of ${limits.rows} is spent: ${answer.ref} had more rows than were left, and a workspace table never holds a cut result`,
              NEXT.load,
            );
          ({ rows, ref: from } = answer);
          // The answer's columns lost their origins on the way to the sandbox; the host's record of the call keeps them.
          columns = returned.get(answer.ref)?.columns ?? answer.columns;
          // These rows never enter the sandbox, so no script can hold them: the host need not keep them.
          returned.delete(answer.ref);
          // The rows of a query the journal answered on --resume were not charged by the call, so the load charges them.
          if (answer.cached) await charge(name, rows.length);
        } else {
          if (!Array.isArray(c.rows))
            throw new UsageError(
              "local.table: pass a query that has not been awaited, such as sql`SELECT ...`, or an array of rows",
              "BAD_ARGS",
            );
          if (
            c.rows.some(
              (r) => r === null || typeof r !== "object" || Array.isArray(r),
            )
          )
            throw new UsageError(
              "local.table: every row must be an object",
              "BAD_ARGS",
            );
          rows = c.rows as Record<string, unknown>[];
          // The host decides where the rows came from by comparing them with what each call returned. Rows the
          // script changed, or built itself, have no origin: their types are read off their values.
          const origin = originOf(rows, c.ref);
          if (origin?.truncated)
            throw new UsageError(
              `local.table: these are the rows of ${origin.ref}, which were cut at the call's limit, and a workspace table never holds a cut result. Pass the query itself, without awaiting it, so that every row is loaded`,
              "BAD_ARGS",
            );
          columns = origin?.columns;
          from = origin?.ref;
          await charge(name, rows.length);
        }
        ev = entry();
        ev.table = name;
        if (from) ev.from = from;
        ev.label ||= `local.table ${name}`;
        // Restricted columns: the one place loaded rows pass before insertion. Rows that a statement or a named tool
        // returned pass through restrictResult for that call's source and statement, as the call wrote it, without a
        // trace comment. The call already turned its restricted values into tokens before its journal and evidence
        // saw them, so this pass keeps the tokens as they are (journaled), and it fails closed if they were not.
        // A restricted column's type is text, which the workspace stores as VARCHAR. Rows the script built itself
        // have no origin and hold only what the script could see.
        const producer = from
          ? evidence.find((e) => e.ref === from)
          : undefined;
        if (
          producer &&
          (producer.kind === "sql" || producer.kind === "tool") &&
          columns
        )
          ({ rows, columns } = restrictResult(
            restricted.get(producer.source),
            producer.statement ?? "",
            { rows, columns },
            true,
          ));
        const planned = workspace.plan(columns, rows);
        // Opened through the bridge, like local.sql, so that the run cancels and closes it with the sources.
        if (!opts.replay) {
          await openWorkspace();
          await workspace.fill(name, planned);
        }
        Object.assign(ev, {
          rows: rows.length,
          columns: planned.columns.length,
          elapsed_ms: Math.round(performance.now() - t),
        });
        group(ev.phase);
        progress(
          `  ${ev.ref} · local.table ${name}${from ? ` from ${from}` : ""} · ${rows.length} rows`,
        );
        return {
          table: name,
          rows: rows.length,
          columns: planned.columns,
          ref: ev.ref,
        };
      } catch (e) {
        if (name !== undefined) workspace.release(name);
        return failed(e, ev ?? entry(), undefined, undefined, t, "");
      }
    };

    /**
     * The table that catalog.sample or catalog.profile names, read through the run's cached catalog as catalog.columns
     * takes it: its columns, as the catalog stores their names, and which of them are restricted. A table the catalog
     * does not know is BAD_ARGS. The answer is journaled, so that a replay, which neither reads a catalog nor knows the
     * restricted columns, builds the same statements.
     */
    const resolveTable = (source: string, table: unknown, what: string) =>
      costed(() => resolveTableUncosted(source, table, what));
    const resolveTableUncosted = async (
      source: string,
      table: unknown,
      what: string,
    ): Promise<{ columns: CatalogColumn[]; restricted: string[] }> => {
      if (typeof table !== "string" || !table)
        throw new UsageError(
          `${what}: name a table, as catalog.columns takes it`,
          "BAD_ARGS",
        );
      const key = keyOf(["table", source, table]);
      const unknown = `${what}: source ${source} has no table ${table}`;
      if (opts.replay) {
        const e = replayed.get(key);
        if (!e)
          stop(
            "REPLAY_MISS",
            `${what} (${table}) is not in the journal of ${opts.replay}: a replay sends nothing`,
          );
        creditFrom(e);
        if (e!.error)
          throw new UsageError(unknown, "BAD_ARGS", NEXT.unknownTable);
        return {
          columns: e!.columns as CatalogColumn[],
          restricted: (e!.restricted as string[] | undefined) ?? [],
        };
      }
      // The lookup costs one statement when the run reads it, and nothing when an earlier call already did.
      const columns = await catalogFor(source).columns(table, () =>
        takeStatements(1),
      );
      if (!columns.length) {
        journal({
          key,
          ref: "",
          kind: "table",
          source,
          error: { code: "BAD_ARGS", message: unknown },
        });
        throw new UsageError(unknown, "BAD_ARGS", NEXT.unknownTable);
      }
      const keyed = restricted.get(source);
      const hidden = columns
        .filter((c) =>
          keyed?.isRestricted({
            schema: c.schema,
            table: c.table,
            column: c.name,
          }),
        )
        .map((c) => c.name);
      journal({
        key,
        ref: "",
        kind: "table",
        source,
        columns,
        restricted: hidden,
      });
      return { columns, restricted: hidden };
    };
    /** Check that a sample or a profile names a configured source, which the workspace is not. */
    const contentSource = (source: string, what: string) => {
      if (source === WORKSPACE || !cards.has(source))
        throw new UsageError(
          `${what}: source ${source} is not configured; the workspace has no ${what}`,
          "SCRIPT_BAD_STATEMENT",
        );
    };
    const optionsOf = (c: Record<string, unknown>) =>
      (c.options && typeof c.options === "object" ? c.options : {}) as {
        phase?: unknown;
        label?: unknown;
      };

    /**
     * catalog.sample(table, n): SELECT * from the table with the card's limit form for n rows, sent through call() as a
     * sql call, so that the guard, the budgets, the journal, trace tags and restricted columns apply as to any
     * statement. Its one evidence entry is of kind sql, labelled with the call. A sample that cannot be built, such as
     * one of a table the catalog does not know, gets an entry of its own that records the failure.
     */
    const sample = async (c: Record<string, unknown>): Promise<unknown> => {
      const t = performance.now();
      const source = String(c.source);
      const options = optionsOf(c);
      const params = Array.isArray(c.params) ? c.params : [];
      const label =
        typeof options.label === "string" && options.label
          ? options.label
          : `catalog.sample(${params.map((p) => JSON.stringify(p)).join(", ")})`;
      try {
        contentSource(source, "catalog.sample");
        const n = params.length > 1 ? params[1] : SAMPLE_DEFAULT;
        if (
          params.length > 2 ||
          typeof n !== "number" ||
          !Number.isSafeInteger(n) ||
          n < 1 ||
          n > SAMPLE_MAX
        )
          throw new UsageError(
            `catalog.sample(table, n): n is a whole number of rows from 1 to ${SAMPLE_MAX}`,
            "BAD_ARGS",
          );
        const { columns } = await resolveTable(
          source,
          params[0],
          "catalog.sample",
        );
        const parts = sampleParts(
          cards.get(source)!,
          columns[0]!.schema,
          columns[0]!.table,
          n,
        );
        return await call({
          kind: "sql",
          source,
          parts,
          options: { ...options, label, limit: n },
        });
      } catch (e) {
        const ev: EvidenceEntry = {
          ref: `q${evidence.length + 1}`,
          phase: typeof options.phase === "string" ? options.phase : null,
          label,
          kind: "sql",
          source,
        };
        evidence.push(ev);
        return failed(e, ev, undefined, undefined, t, "");
      }
    };

    /**
     * catalog.profile(table): one statement per column, which profileParts builds from the catalog, each sent through
     * call() as a sql call marked as built, so that each is an evidence entry and its rows count. The profile itself is
     * an entry of kind catalog whose rows are the column profiles; they count nothing more, because the statements'
     * rows already did. A profile is kept for the rest of the run, so asking again sends nothing and adds no entry.
     */
    const profiles = new Map<string, Promise<unknown>>();
    const profile = (c: Record<string, unknown>): Promise<unknown> => {
      const params = Array.isArray(c.params) ? c.params : [];
      const key = JSON.stringify([String(c.source), params]);
      let p = profiles.get(key);
      if (!p) {
        p = measure(c, params);
        profiles.set(key, p);
        // Only a profile that succeeded is kept.
        void p.then(
          (a) => (a as { error?: unknown }).error && profiles.delete(key),
        );
      }
      return p;
    };
    const measure = async (
      c: Record<string, unknown>,
      params: unknown[],
    ): Promise<unknown> => {
      const t = performance.now();
      const source = String(c.source);
      const options = optionsOf(c);
      const statement = `catalog.profile(${params.map((p) => JSON.stringify(p)).join(", ")})`;
      const ev: EvidenceEntry = {
        ref: `q${evidence.length + 1}`,
        phase: typeof options.phase === "string" ? options.phase : null,
        label:
          typeof options.label === "string" && options.label
            ? options.label
            : statement,
        kind: "catalog",
        source,
        statement,
      };
      evidence.push(ev);
      try {
        contentSource(source, "catalog.profile");
        if (params.length !== 1)
          throw new UsageError(
            "catalog.profile(table): name one table",
            "BAD_ARGS",
          );
        const { columns, restricted: hidden } = await resolveTable(
          source,
          params[0],
          "catalog.profile",
        );
        const card = cards.get(source)!;
        const plans = columns.map((col) => {
          const isRestricted = hidden.includes(col.name);
          return { col, isRestricted, measures: measuresOf(col, isRestricted) };
        });
        const answers = (await Promise.all(
          plans.map(({ col, measures }) =>
            call(
              {
                kind: "sql",
                source,
                parts: profileParts(
                  card,
                  col.schema,
                  col.table,
                  col.name,
                  measures,
                ),
                options: {
                  phase: ev.phase,
                  label: `catalog.profile ${col.table}.${col.name}`,
                  limit: PROFILE_TOP,
                },
              },
              { built: true },
            ),
          ),
        )) as {
          ref?: string;
          rows?: Record<string, unknown>[];
          cached?: boolean;
          error?: {
            code: string;
            message: string;
            ref?: string;
            stop?: boolean;
          };
        }[];
        const stopped = answers.find((a) => a.error?.stop);
        if (stopped) {
          ev.error = {
            code: stopped.error!.code,
            message: stopped.error!.message,
          };
          return stopped;
        }
        const rows = plans.map(({ col, isRestricted, measures }, i) =>
          profileRow(
            col,
            measures,
            isRestricted,
            answers[i]!.ref ?? answers[i]!.error?.ref ?? "",
            answers[i]!,
          ),
        );
        const ms = Math.round(performance.now() - t);
        const cached = answers.every((a) => a.cached);
        // The script gets the time the profile took. When the journal answered every statement, that is the time the
        // run that journaled the profile recorded, as for any call the journal answers, so a replay or a resume shows
        // the script what the original showed it.
        const key = keyOf(["profile", source, params[0]]);
        const journaled = cached
          ? (opts.replay
              ? replayed.get(key)
              : earlier?.entries.find(
                  (e) => e.key === key && e.kind === "profile",
                )
            )?.elapsed_ms
          : undefined;
        const elapsedMs = typeof journaled === "number" ? journaled : ms;
        if (!opts.replay)
          journal({
            key,
            ref: ev.ref,
            kind: "profile",
            source,
            elapsed_ms: elapsedMs,
          });
        Object.assign(ev, {
          rows: rows.length,
          truncated: false,
          elapsed_ms: ms,
          cached,
          ran_at: new Date().toISOString(),
        });
        group(ev.phase);
        progress(
          `  ${ev.ref} · ${source} · ${ev.label} · ${rows.length} columns`,
        );
        return {
          ref: ev.ref,
          label: ev.label,
          columns: PROFILE_COLUMNS,
          rows,
          truncated: false,
          source,
          elapsedMs,
          cached,
        };
      } catch (e) {
        return failed(e, ev, undefined, undefined, t, "");
      }
    };

    const hostCall = async (op: string, payload: unknown): Promise<unknown> => {
      const kind = (payload as { kind?: unknown } | null)?.kind;
      const name = (payload as { name?: unknown } | null)?.name;
      if (op === "call" && kind === "catalog" && name === "sample")
        return sample(payload as Record<string, unknown>);
      if (op === "call" && kind === "catalog" && name === "profile")
        return profile(payload as Record<string, unknown>);
      if (
        op === "call" &&
        (payload as { kind?: unknown } | null)?.kind === "load"
      )
        return load(payload as Record<string, unknown>);
      if (op === "call") return call(payload as Record<string, unknown>);
      if (op === "save")
        return save(payload as { name: string; rows: unknown[] });
      if (op === "note") return noteCall(payload as NoteRequest);
      return {
        error: {
          code: "INTERNAL",
          message: `unknown host call ${op}`,
          stop: true,
        },
      };
    };

    const host: Host = {
      info: {
        defaultSource,
        sources: sourceNames.map((name) => ({ name, card: cards.get(name) })),
        args: opts.args ?? {},
        ...(tools || attached.size
          ? { tools: [...(tools?.visible ?? []), ...attachedList] }
          : {}),
      },
      call: (op, payload) => {
        // Once the script has settled, a call it did not await sends nothing new.
        if (closed)
          return Promise.resolve({
            error: {
              code: "REFUSED",
              message:
                "the script has finished: a call it did not await is not sent",
              stop: true,
            },
          });
        // Once the run is halted, the script still runs until the current batch of jobs ends. Every host
        // call it makes meanwhile, save included, is refused here, before it has any effect or evidence.
        if (fatal)
          return Promise.resolve({
            error: { code: fatal.code, message: fatal.message, stop: true },
          });
        const answer = hostCall(op, payload);
        inflight.add(answer);
        const done = () => inflight.delete(answer);
        answer.then(done, done);
        return answer;
      },
      budget: scriptMeters,
      phase: (title) => group(title),
      log: (m) => progress(`  ${m}`),
    };

    // ---------------------------------------------------------------- the script
    sandbox = await createSandbox(strip(opts.script), host);
    try {
      sandbox.load();
    } catch (e) {
      // The module loads again here, now with the run's args, which readMeta did not give it. A throw while it
      // loads is still a bad script, as it is in readMeta.
      if (e instanceof UsageError && e.code === "SCRIPT_ERROR")
        throw new UsageError(e.message, "BAD_SCRIPT");
      throw e;
    }
    let timer: NodeJS.Timeout | undefined;
    const timeUp = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, deadline - performance.now()));
    }).then(async () => {
      fatal ??= {
        code: "TIME_EXCEEDED",
        message: `the time budget of ${limits.seconds} s is spent`,
      };
      await Promise.all(
        [...adapters.values()].map((a) => a.cancel().catch(() => {})),
      );
      sandbox!.abort({
        name: "StopError",
        message: fatal.message,
        details: { code: fatal.code },
      });
    });
    void timeUp;
    const outcome = await sandbox.call(opts.args ?? {});
    // Calls the script did not await may still be running, an apply among them. Nothing new is sent from
    // here on, and every call in flight finishes before the envelope is built and the sources are closed,
    // so that result.json and the returned envelope describe the same, final state.
    closed = true;
    await Promise.allSettled([...inflight]);
    clearTimeout(timer);

    if (fatal) {
      const f = fatal as {
        code: Code;
        message: string;
        ref?: string;
        next?: string;
      };
      const ev = f.ref ? evidence.find((x) => x.ref === f.ref) : undefined;
      return failWith(f.code, f.message, {
        ...(f.ref ? { ref: f.ref } : {}),
        ...(f.next ? { next: f.next } : {}),
        ...(ev?.error?.sqlstate ? { sqlstate: ev.error.sqlstate } : {}),
        ...(!outcome.ok && outcome.failure.line
          ? { at: { line: outcome.failure.line } }
          : {}),
      });
    }
    if (!outcome.ok) return scriptFailure(outcome.failure);

    const result = outcome.value === undefined ? null : outcome.value;
    const resultErrors = schemaErrors(meta.returns, result);
    if (resultErrors.length)
      return failWith(
        "RESULT_INVALID",
        `the return value does not match meta.returns: ${resultErrors.join("; ")}`,
      );
    spent.resultBytes = Buffer.byteLength(JSON.stringify(result));
    if (spent.resultBytes > limits.resultBytes)
      return failWith(
        "BUDGET_EXCEEDED",
        `the result is ${spent.resultBytes} bytes and this run allows ${limits.resultBytes}. Return totals, or save() the rows`,
        {
          next: "Return totals instead of rows, or save() the rows as an artifact and return what the answer needs from them.",
        },
      );
    // Field notes change only when a run returns. A replay changes none: the run it replays did.
    noteIds.push(...replayedNoteIds);
    if (noteChanges.size && opts.notesDir) {
      // Each change is written on its own: the envelope lists every note written or kept, and warns about each that is not.
      const { written, existing, skipped, failed } = writeNotes(opts.notesDir, [
        ...noteChanges.values(),
      ]);
      noteIds.push(...written, ...existing.map((n) => n.id));
      for (const s of skipped)
        warnings.push(`field note ${s.id} was left as it is: ${s.reason}`);
      for (const n of existing)
        warnings.push(
          `field note ${n.id} already exists with status ${n.status}; it was left as it is`,
        );
      for (const f of failed)
        warnings.push(`field note ${f.id} was not written: ${f.problem}`);
    }
    // A token that no propose() of this run gave applies nothing, so a run with a mistyped or stale token would
    // otherwise exit 0 with no word of it.
    if (mode === "apply")
      for (const token of approve)
        if (!changes.some((c) => c.token === token))
          warnings.push(
            `approved token ${token} was not proposed in this run, so nothing was applied for it; the person who approved it should check it against the token that the propose run gave`,
          );
    return finish({ result }, EXIT.ok);
  } catch (e) {
    // Before the script starts: usage, or sign-on. A database error here can only come from signing on.
    if (e instanceof SignOnError || e instanceof UsageError)
      return failWith(e.code, e.message, e.next ? { next: e.next } : {});
    // A token of the run's identity that failed verification (AUTH_REQUIRED).
    if (e instanceof StopError)
      return failWith(e.code, e.message, e.next ? { next: e.next } : {});
    if (e instanceof DbError)
      return failWith(
        "SIGN_ON_FAILED",
        e.message,
        e.sqlstate ? { sqlstate: e.sqlstate } : {},
      );
    return failWith("INTERNAL", (e as Error)?.stack ?? String(e));
  } finally {
    closed = true;
    await Promise.allSettled([...inflight]);
    sandbox?.dispose();
    await Promise.all(
      [...adapters.values()].map((a) => a.close().catch(() => {})),
    );
  }

  function scriptFailure(f: ScriptFailure): RunOutcome {
    const at = f.line ? { at: { line: f.line } } : {};
    const d = f.details as Partial<EnvelopeError> & { stop?: boolean };
    // A script can make an error with any name and fields, so the name proves nothing. A CallError is
    // reported as a failed call only when the evidence holds a failure of that ref with that code, and its
    // fields come from that record. A real stop always halts the run and is reported from `fatal` above,
    // so a StopError that reaches this point is one the script made itself.
    const failure =
      f.name === "CallError"
        ? evidence.find((x) => x.ref === d.ref && x.error?.code === d.code)
            ?.error
        : undefined;
    if (failure) {
      return failWith(failure.code as Code, failure.message, {
        ...at,
        ref: d.ref!,
        ...(failure.sqlstate ? { sqlstate: failure.sqlstate } : {}),
        ...(failure.position !== undefined
          ? { position: failure.position }
          : {}),
        ...(failure.candidates ? { candidates: failure.candidates } : {}),
        ...(siteNext.has(d.ref!) ? { next: siteNext.get(d.ref!) } : {}),
      });
    }
    if (f.name === "ColumnError")
      return failWith("SCRIPT_UNKNOWN_COLUMN", f.message, at);
    // Before the message tests below: a ResultError's message quotes the inner error, such as a stack overflow.
    if (f.name === "ResultError")
      return failWith("RESULT_INVALID", f.message, at);
    if (f.name === "InternalError" && /interrupted/.test(f.message))
      return failWith(
        "SCRIPT_CPU_LIMIT",
        "the script ran 2 s without awaiting a call",
        at,
      );
    if (/out of memory/i.test(f.message))
      return failWith(
        "SCRIPT_MEMORY_LIMIT",
        "the script used more than 64 MB",
        at,
      );
    if (/stack overflow/i.test(f.message))
      return failWith("SCRIPT_STACK_LIMIT", f.message, at);
    // A name the script uses that no global and no binding of its own has, such as a misspelled global.
    if (f.name === "ReferenceError" && /is not defined/.test(f.message))
      return failWith("SCRIPT_ERROR", `${f.name}: ${f.message}`, {
        ...at,
        next: `Use a name the script defines or one of the globals: ${SCRIPT_GLOBALS.join(", ")}.`,
      });
    // tools[name] for a tool of the configuration whose source the run lacks: the prelude names the tool in the
    // error's own field. Only a tool of the run's toolset is named, so the script learns of no other tool.
    const tool = (f.details as { tool?: unknown }).tool;
    const elsewhere =
      f.name === "RangeError" && typeof tool === "string" && opts.toolbox
        ? toolsetTools(opts.toolbox, opts.toolset).find(
            (t) => t.name === tool && !Object.hasOwn(opts.sources, t.source),
          )
        : undefined;
    if (elsewhere)
      return failWith(
        "SCRIPT_ERROR",
        `${f.name}: tool ${elsewhere.name} runs on source ${elsewhere.source}, which this run does not have`,
        {
          ...at,
          next: `A run has a named tool only when it has the tool's source. ${(opts.missingSourceNext ?? cliSourceNext)(elsewhere.source, Object.keys(opts.sources))}`,
        },
      );
    // source(name) for a source the run lacks: the prelude names it in the error's own field.
    const missing = f.details as { source?: unknown };
    if (
      f.name === "RangeError" &&
      typeof missing.source === "string" &&
      missing.source !== WORKSPACE &&
      !Object.hasOwn(opts.sources, missing.source)
    )
      return failWith("SCRIPT_ERROR", `${f.name}: ${f.message}`, {
        ...at,
        next: (opts.missingSourceNext ?? cliSourceNext)(
          missing.source,
          Object.keys(opts.sources),
        ),
      });
    return failWith("SCRIPT_ERROR", `${f.name}: ${f.message}`, at);
  }
}

/** The advice for a source the run lacks, on the command line: name every source with --source. */
function cliSourceNext(name: string, sources: string[]): string {
  return `A run has only the sources that --source names, or the first source in nf.yaml without it, so pass every source the script uses, the default first, such as --source ${[...sources, name].join(",")}, and set meta.sources to "many". nf sources lists the sources nf.yaml configures.`;
}

/**
 * The advice of nf run for a source the run lacks, given the sources nf.yaml configures: --source for one that
 * nf.yaml has, and the configured names for one it does not, such as a misspelled name.
 */
export function configuredSourceNext(
  configured: string[],
): (name: string, sources: string[]) => string {
  return (name, sources) =>
    configured.includes(name)
      ? cliSourceNext(name, sources)
      : `nf.yaml has no source ${name}. Its sources: ${configured.join(", ")}.`;
}

/**
 * A tuple IN list over the primary key, as statement parts. The key's names come from the catalog as
 * stored, so they are quoted exactly as they are, with no folding.
 */
function keysIn(
  card: DialectCard,
  pk: string[],
  rows: Record<string, unknown>[],
): unknown[] {
  const end = card.identifiers.quote === "[" ? "]" : card.identifiers.quote;
  const name = (k: string) =>
    card.identifiers.quote + k.replaceAll(end, end + end) + end;
  const parts: unknown[] = [
    pk.length === 1 ? name(pk[0]!) : `(${pk.map(name).join(", ")})`,
    " IN (",
  ];
  rows.forEach((row, i) => {
    if (i) parts.push(", ");
    if (pk.length === 1) parts.push({ p: row[pk[0]!] });
    else {
      parts.push("(");
      pk.forEach((k, j) => {
        if (j) parts.push(", ");
        parts.push({ p: row[k] });
      });
      parts.push(")");
    }
  });
  parts.push(")");
  return parts;
}

/** Columns of rows the runtime built itself (the catalog calls). */
function columnsOf(rows: Record<string, unknown>[]): Column[] {
  const first = rows[0] ?? {};
  return Object.keys(first).map((name) => {
    const v = rows.find((r) => r[name] !== null && r[name] !== undefined)?.[
      name
    ];
    const type =
      typeof v === "number"
        ? Number.isInteger(v)
          ? "integer"
          : "float"
        : typeof v === "boolean"
          ? "boolean"
          : typeof v === "string"
            ? "text"
            : v === undefined
              ? "unknown"
              : "json";
    return { name, type, nativeType: null, inferred: true };
  });
}
