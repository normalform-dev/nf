import type { Code } from "./errors.js";

/**
 * Who fixes an error: `script` (the agent changes its script or its arguments), `operator` (a person changes
 * nf.yaml, roles or the network), `approval` (a person decides) or `nf` (a fault in nf itself).
 */
export type Owner = "script" | "operator" | "approval" | "nf";

/** What an error code means, who fixes it, and what to do next when the raise site gives no advice of its own. */
export interface CodeDoc {
  meaning: string;
  owner: Owner;
  next: string;
}

/** Operator and approval codes tell the agent to stop: nothing a script does can fix them. */
const STOP = "Stop and tell the person what the message says:";

/**
 * The last sentence of the advice for a spent budget. A script cannot raise a limit that nf.yaml or --budget sets,
 * and the design forbids the agent to ask for one, so the advice is to restructure first, then to raise the
 * script's own meta.budget when that is what set the limit, and otherwise to ask the person.
 */
export const MORE_BUDGET =
  "If the question still needs more, and the script's own meta.budget set this limit, raise meta.budget; otherwise stop and tell the person which limit is too small and how much the question needs.";

/**
 * The documentation of every error code. It is declared against `Code`, so a code added to `CODES` in errors.ts
 * without an entry here fails the typecheck. No `next` coaches a script to rephrase a statement past the guard.
 */
export const CODE_DOCS = {
  UNKNOWN_COLUMN: {
    meaning:
      "The statement names a column that does not exist. candidates lists real names.",
    owner: "script",
    next: "Pick the right name from candidates, or look it up with catalog.columns(table) or catalog.search(text), and fix the statement.",
  },
  UNKNOWN_TABLE: {
    meaning:
      "The statement names a table that does not exist. candidates lists real names.",
    owner: "script",
    next: "Pick the right name from candidates, or look it up with catalog.tables() or catalog.search(text), and fix the statement.",
  },
  SYNTAX: {
    meaning:
      "The database found a syntax error in the statement. When the engine says where, position gives the place, counted from 1 in Unicode code points.",
    owner: "script",
    next: "Fix the statement at the place position gives, in the dialect of the source's engine.",
  },
  TYPE: {
    meaning:
      "The database found a type error in the statement, such as a comparison of a number with a string.",
    owner: "script",
    next: "Cast the value or the column so that the types match, or pass a parameter of the right type.",
  },
  TIMEOUT: {
    meaning: "The statement reached its own deadline and was cancelled.",
    owner: "script",
    next: "Make the statement cheaper, for example by filtering on an indexed column or aggregating in SQL, and check its plan with .explain() before you run it again.",
  },
  OTHER: {
    meaning:
      "Another database error, including a result with two columns of the same name.",
    owner: "script",
    next: "Read the message and the sqlstate, fix the statement, and run it again.",
  },
  REPLAY_MISS: {
    meaning: "A replay met a call that its journal does not have.",
    owner: "script",
    next: "A replay answers only the calls the earlier run made, so replay the script unchanged, or use --resume instead of --replay so that the new calls are sent.",
  },
  REFUSED: {
    meaning:
      "The run mode does not allow the call, or the run cannot do it: the source has no writer, the workspace was given a write, save() ran without a journal, a notes call ran without a notes folder, notes.update or notes.delete named a note a person accepted or rejected, or the script made a call after it had returned.",
    owner: "script",
    next: "Read the message for the cause, and do not send the call again in another form: a write goes through propose() in a run started with --mode propose.",
  },
  READ_ONLY: {
    meaning:
      "The engine refused a write on the read path, the guard of observe mode refused a routine with side effects or a session statement before sending it, a source's block list refused a statement in any mode, the PostgreSQL adapter refused, in every mode, a statement that names a view or calls a function whose effect can outlive the transaction, or the workspace refused a statement that is not a single SELECT.",
    owner: "script",
    next: "A write goes through propose() in a run started with --mode propose, which shows the change and writes nothing. Never rewrite the statement to get it past the guard.",
  },
  DENIED: {
    meaning:
      "The identity lacks the privilege, or the workspace refused to read a file.",
    owner: "operator",
    next: `${STOP} the reading identity lacks a privilege, which only a person can grant.`,
  },
  RESTRICTED: {
    meaning:
      "A statement exposed to a restricted column returned a column that is not a plain reference to a table's column, or catalog.profile named a relation that exposes one, so nf passed none of its rows on.",
    owner: "script",
    next: "Return the restricted column's tokens as they are, or load the table with local.table and count or join on the tokens there. Never filter on the restricted column to learn its values.",
  },
  SIGN_ON_FAILED: {
    meaning:
      "A source or its writer could not sign on, its url cannot be parsed, or a connector's connect threw.",
    owner: "operator",
    next: `${STOP} the source's url, credentials or network need fixing in nf.yaml or its environment, which a script cannot do.`,
  },
  IDENTITY_UNSAFE: {
    meaning:
      "The reading identity can bypass read-only mode, such as a superuser, and the source does not set allowSpecialAuthorities.",
    owner: "operator",
    next: `${STOP} the source needs a reading identity without those authorities.`,
  },
  IDENTITY_MAY_WRITE: {
    meaning:
      "The reading identity holds a write privilege, and the source does not set allowWritableReader.",
    owner: "operator",
    next: `${STOP} the source needs a reading identity that cannot write.`,
  },
  AUTH_REQUIRED: {
    meaning:
      "A named tool needs a verified token that the run does not have, or a token of the run's identity failed verification.",
    owner: "operator",
    next: `${STOP} the run needs a valid token for the auth service the message names, which nf run takes with --auth and nf mcp from NF_AUTH_<SERVICE>.`,
  },
  BUDGET_EXCEEDED: {
    meaning:
      "A budget of the run is spent: its statements, rows, result bytes or artifact bytes.",
    owner: "script",
    next: `Spend less: aggregate in SQL, merge statements, and return totals or save() the rows. ${MORE_BUDGET}`,
  },
  ESTIMATE_EXCEEDED: {
    meaning:
      "The optimizer expects a statement to return more rows than the run allows per statement, so it was not run.",
    owner: "script",
    next: "Narrow the statement with a filter, or aggregate it in SQL, so that the optimizer expects fewer rows.",
  },
  TIME_EXCEEDED: {
    meaning: "The run's time budget is spent.",
    owner: "script",
    next: `Make the statements fewer or cheaper. ${MORE_BUDGET}`,
  },
  APPROVAL_REQUIRED: {
    meaning:
      "The change was not proposed in this run, its token is not approved, an apply() of the token already started in this run, or the ledger shows that an earlier run applied it or may have.",
    owner: "approval",
    next: `${STOP} only the person approves a change's token, and nf applies each token at most once.`,
  },
  CHANGE_DRIFTED: {
    meaning:
      "At apply, the change touched a different number of rows, or the rows held other values than when it was proposed, so it was rolled back.",
    owner: "approval",
    next: `${STOP} the data changed after the proposal, so the change needs a new proposal and a new approval.`,
  },
  SCRIPT_BAD_STATEMENT: {
    meaning:
      "The script made a call that the bridge cannot send, such as one with .opts({ limit: -1 }), sql.id() with no name, or a named tool on a source other than its own.",
    owner: "script",
    next: "Fix the call as the message says.",
  },
  BAD_ARTIFACT_NAME: {
    meaning:
      "save() was given a name that is not a plain file name of letters, digits, _ and -.",
    owner: "script",
    next: "Name the artifact with letters, digits, _ and - only, with no path and no extension.",
  },
  SCRIPT_ERROR: {
    meaning:
      "The script threw an exception it did not catch. The message reads <name>: <message>.",
    owner: "script",
    next: "Fix the script at the line that at.line gives, using the exception's name and message.",
  },
  SCRIPT_UNKNOWN_COLUMN: {
    meaning: "The script read a column that the row does not have.",
    owner: "script",
    next: "Read a column that the message lists, or alias the column in the SQL to the name the script reads.",
  },
  SCRIPT_CPU_LIMIT: {
    meaning:
      "The script ran 2 s without awaiting a call, while it ran or while its module loaded.",
    owner: "script",
    next: "Move the heavy work into SQL, or into local.sql over a table loaded with local.table, instead of looping over rows in the script.",
  },
  SCRIPT_MEMORY_LIMIT: {
    meaning: "The script used more than 64 MB.",
    owner: "script",
    next: "Hold fewer rows in the script: aggregate in SQL, or load a large result with local.table and query it with local.sql.",
  },
  SCRIPT_STACK_LIMIT: {
    meaning:
      "The script's call stack grew too deep, usually through unbounded recursion.",
    owner: "script",
    next: "Replace the deep recursion with a loop.",
  },
  RESULT_INVALID: {
    meaning:
      "The return value has no JSON form, or does not match meta.returns.",
    owner: "script",
    next: "Return a value that matches meta.returns, or change meta.returns to describe what the script returns.",
  },
  INTERNAL: {
    meaning: "A fault in nf itself.",
    owner: "nf",
    next: "This is a fault in nf, not in the script, so tell the person and give them the run id and the message.",
  },
  USAGE: {
    meaning:
      "The command line is wrong: no command or an unknown one, an unknown option or one without its value, a bad value, or options that cannot be used together.",
    owner: "script",
    next: "Fix the command; nf <command> --help and nf guide commands list the commands and their options.",
  },
  BAD_SCRIPT: {
    meaning:
      "The script is not a module with a default function, or it threw or awaited while it loaded.",
    owner: "script",
    next: "Export meta and a default async function, and make no call at the top level of the module.",
  },
  SCRIPT_SYNTAX: {
    meaning:
      "The script is not valid TypeScript, or uses TypeScript syntax that cannot simply be erased.",
    owner: "script",
    next: "Fix the syntax at the place the message gives, and use only TypeScript that can be erased, such as type annotations, not enums or namespaces.",
  },
  BAD_META: {
    meaning: "The script's meta is missing or invalid.",
    owner: "script",
    next: "Export a meta object with plain values, shaped as the message says.",
  },
  BAD_ARGS: {
    meaning:
      "The arguments do not match meta.args or a saved script's @param lines, or a call's options or parameters are not ones it takes.",
    owner: "script",
    next: "Pass arguments that match meta.args, or fix the call's options or parameters as the message says.",
  },
  BAD_CONFIG: {
    meaning:
      "nf.yaml or a file it names is invalid, or a variable it reads is unset or empty and has no default.",
    owner: "operator",
    next: `${STOP} nf.yaml, a file it names or an environment variable it reads needs fixing, which a script cannot do.`,
  },
  NO_CONFIG: {
    meaning: "nf cannot find nf.yaml.",
    owner: "operator",
    next: `${STOP} nf reads the file that --config or NF_CONFIG names, or else the nearest nf.yaml or nf.yml from the current folder up to the repository root. The search for the root stops below the home folder, so outside a repository, and under the home folder outside a repository of its own, nf reads only the current folder, and it reads the home folder only when it starts there. nf mcp reads nf.yaml or nf.yml only in the folder it starts in.`,
  },
  NO_SOURCE: {
    meaning: "nf.yaml does not have the source asked for.",
    owner: "script",
    next: "Name a source that nf.yaml configures; nf sources lists them.",
  },
  TOO_MANY_SOURCES: {
    meaning: "The script reads one source, and the run configures several.",
    owner: "script",
    next: 'Pick one source with --source, or set meta.sources to "many" if the script reads several.',
  },
  BAD_RUN_ID: {
    meaning:
      "The run id given to --resume, --replay, nf runs show or nf scripts save --from-run is malformed.",
    owner: "script",
    next: "Give a run id as nf runs lists it, such as run_3f2a9c1b04d7.",
  },
  NO_SUCH_RUN: {
    meaning:
      "The run is not in the runs folder, or nf runs show found it without an envelope.",
    owner: "script",
    next: "Give a run id that nf runs lists, and check that --runs-dir names the same runs folder as the run that made it.",
  },
  ADAPTER_CONTRACT: {
    meaning:
      "A source's adapter states no contract version, states one that is not MAJOR.MINOR, or implements a major version other than 1.",
    owner: "operator",
    next: `${STOP} the source's connector must implement version 1 of the adapter contract.`,
  },
  NOT_SEEDED: {
    meaning:
      "nf adapter test found that the source's database does not hold the seeded shop, so it sent nothing that could write.",
    owner: "operator",
    next: `${STOP} nf adapter test needs a database that holds the seeded shop.`,
  },
} as const satisfies Record<Code, CodeDoc>;

/** The globals a script sees, as the prelude defines them. A test checks the list against the prelude. */
export const SCRIPT_GLOBALS = [
  "sql",
  "catalog",
  "notes",
  "sources",
  "local",
  "tools",
  "source",
  "propose",
  "apply",
  "parallel",
  "pipeline",
  "phase",
  "log",
  "budget",
  "args",
  "save",
] as const;

/**
 * The advice for an error: the raise site's own `next` when it gave one, or else the code's entry, and the command
 * that explains the code in full. A code outside the table is a fault in nf and takes INTERNAL's entry.
 */
export function hintOf(
  code: string,
  next?: string,
): { next: string; see: string } {
  const doc: CodeDoc = Object.hasOwn(CODE_DOCS, code)
    ? CODE_DOCS[code as Code]
    : CODE_DOCS.INTERNAL;
  return { next: next || doc.next, see: `nf guide ${code}` };
}
