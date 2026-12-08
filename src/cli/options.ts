// The one source for nf's commands and options. main.ts builds its option parsing, the options nf mcp takes, the
// budget keys, the top-level help and each command's help from these records, and scripts/gen-surface.ts writes
// the reference's commands and options tables from them. Text here is Markdown, as the reference shows it; help
// prints it with the links and backticks taken out.
//
// This module imports nothing, so that the generator can load it under Node's type stripping.

/** One form of a command, such as run, adapter test or notes accept. */
export interface CommandDoc {
  /** The form: the command, and its subcommand when it has one. */
  name: string;
  /** The synopsis, as help prints it. */
  usage: string;
  /** What the command does. The first sentence is the one-line summary that nf --help prints. */
  summary: string;
  /** What the command prints on stdout. */
  prints: string;
  /** A command line that works on the example configuration. */
  example: string;
}

/** One option. */
export interface OptionDoc {
  /** The long name, without the dashes. */
  name: string;
  type: "string" | "boolean";
  /** The placeholder of the value, such as <file>, shown in help and the reference. */
  arg?: string;
  /** The option may be given more than once. */
  multiple?: boolean;
  /** The one-letter form, without the dash. */
  short?: string;
  /** The command forms that take the option. */
  commands: readonly string[];
  /** The default, in words. */
  default?: string;
  /** The environment variable that gives the value when the option is left out. */
  env?: string;
  /** What the option does. The first sentence is what a command's help prints. */
  meaning: string;
  /**
   * The default or meaning that one command's help prints in place of the shared one, for an option that works
   * differently there, such as --config under mcp. The reference's options table keeps the shared text.
   */
  helpFor?: Readonly<Record<string, { default?: string; meaning?: string }>>;
}

export const VERSION = "0.1.0";

export const COMMANDS: CommandDoc[] = [
  {
    name: "run",
    usage: "nf run <script.ts | -> [options]\nnf run --script <name> [options]",
    summary:
      "Runs a script and prints its envelope. Use `-` to read the script from stdin. With `--script <name>` it runs the [saved script](#saved-scripts) `<name>.ts` in the [saved scripts folder](#where-nf-keeps-its-data) instead, with its arguments checked against its `@param` lines as well as `meta.args`",
    prints: "The [envelope](#the-envelope)",
    example: "nf run - --args '{\"year\": 2025}' <<'EOF'",
  },
  {
    name: "check",
    usage: "nf check <script.ts | -> [--args <json | @file>]",
    summary:
      "Reads the script's `meta`, and checks `--args` against `meta.args`. It connects to nothing. It reads no `nf.yaml`, so a script that reads a named tool at module scope needs that tool's file passed with `--tools-file`",
    prints: '`{"ok": true, "script": <path>, "meta": {...}}`',
    example: "nf check examples/scripts/revenue.ts --args '{\"year\": 2025}'",
  },
  {
    name: "catalog",
    usage: "nf catalog [table] [--source s] [--schema s]",
    summary:
      "Signs on to one source and reads its catalog. With a table, it reads the columns and keys of that table instead. Write the table as `schema.table` to name a schema; `--schema` does not apply then. A table the catalog does not list stops the command with `UNKNOWN_TABLE` (exit 3), whose message lists the tables of that schema, and a `--schema` the catalog does not list stops it with `USAGE`",
    prints:
      "`source`, `card`, `identity`, `schemas`, and the `tables` of one schema; with a table, `source`, `columns` and `keys`",
    example: "nf catalog public.orders",
  },
  {
    name: "types",
    usage: "nf types [--source s] [--schema s] [--out dir] [--scripts dir]",
    summary:
      "Writes `script.d.ts`, `tables.d.ts` and `tsconfig.json` to the `--out` folder. The `tsconfig.json` checks the scripts in the `--scripts` folder. Each field of a table's interface is named as the key the column has in a row, which on Db2 for i is `order_date` for the column `ORDER_DATE`. The comments give each table's kind, row estimate, keys and accepted field notes, and each column's native type, how its value arrives, whether it may be null and its accepted notes, or `restricted: arrives as a keyed token` for a column the source lists under `restricted`. A `--schema` the catalog does not list stops the command with `USAGE` before it writes anything",
    prints: '`{"ok": true, "wrote": [<three paths>]}`',
    example: "nf types --out .nf/types",
  },
  {
    name: "adapter test",
    usage: "nf adapter test [source]",
    summary:
      "Runs the [conformance suite](#the-conformance-suite) against one source, which must hold the seeded shop, and keeps its report in `.nf/conformance/<source>.json` beside `nf.yaml`. The source is the argument, or `--source`, or the first source in the file",
    prints: "The [report](#the-conformance-suite)",
    example: "nf adapter test shop",
  },
  {
    name: "sources",
    usage: "nf sources [--check]",
    summary:
      "Lists the sources of `nf.yaml` and of its [MCP Toolbox files](#mcp-toolbox-files) with their type, engine and conformance level, read from the [conformance report](#the-conformance-suite) beside `nf.yaml`. It connects to nothing and fills in no environment variable, so it prints no connection field and needs no password set. With `--check` it also signs on to each source in turn and makes the identity check that a run makes before its script starts; one source that fails does not stop the others, and it exits 0 when every source passes and otherwise with the exit code of the first failure's error code, such as 5 for `SIGN_ON_FAILED`. See [Listing sources](#listing-sources)",
    prints:
      '`{"sources": [{name, from, type, engine, level, conformance}, ...]}`, with a `check` on each source under `--check`',
    example: "nf sources --check",
  },
  {
    name: "runs",
    usage: "nf runs",
    summary:
      "Lists the runs in the runs folder, newest first. It needs no `nf.yaml` when `--runs-dir` or `NF_RUNS_DIR` names the folder, or when there is no `nf.yaml` to read, in which case the folder is `~/.nf/runs`. See [Listing runs](#listing-runs)",
    prints:
      '`{"runsDir": <path>, "runs": [{id, time, mode, exit, firstLine}, ...]}`',
    example: "nf runs",
  },
  {
    name: "runs show",
    usage: "nf runs show <run id>",
    summary: "Prints the envelope a run kept in its `result.json`",
    prints:
      "The run's [envelope](#the-envelope). `nf` itself exits 0, whatever the run's own exit code was",
    example: "nf runs show run_4f1c9a2b7d3e",
  },
  {
    name: "scripts",
    usage: "nf scripts",
    summary:
      "Lists the [saved scripts](#saved-scripts) in the [saved scripts folder](#where-nf-keeps-its-data), each with its description, parameters and the JSON Schema of its arguments. A script that cannot be read is listed with its `error`, which holds `code`, `message`, `next` and `see`, instead of stopping the list. A failure that is not one of nf's own errors, such as a file that cannot be opened, has the code `INTERNAL`",
    prints:
      '`{"dir": <path>, "scripts": [{name, path, description, params, inputSchema}, ...]}`',
    example: "nf scripts",
  },
  {
    name: "scripts save",
    usage: "nf scripts save <name> --from-run <run id>",
    summary:
      "Saves the script of an earlier run as `<name>.ts` in the [saved scripts folder](#where-nf-keeps-its-data), with a header written from its `meta` unless the script already starts with one. It never replaces a file that exists",
    prints: '`{"ok": true, "name": <name>, "path": <path>}`',
    example: "nf scripts save revenue-by-region --from-run run_4f1c9a2b7d3e",
  },
  {
    name: "notes list",
    usage: "nf notes list [--status s]",
    summary:
      "Lists the [field notes](#field-notes), after it has checked whether each one is stale. `--status` keeps only the notes with that status",
    prints:
      "`notes`, the notes as their files hold them, each with `accepted_by`: the person who accepted it, or `auto:<run id>` for a note accepted automatically; `invalid`, the files that are not valid notes; and `unchecked`, the sources whose notes it could not check",
    example: "nf notes list --status proposed",
  },
  {
    name: "notes accept",
    usage: "nf notes accept <id> --by <name>",
    summary:
      "Accepts a note on behalf of a person and records who and when, so that later runs see it and no run changes or deletes it. It refuses a stale note, and a name that starts with `auto:`",
    prints: '`{"ok": true, "note": {...}}`',
    example: "nf notes accept n_2b7d3e4f1c9a --by adam",
  },
  {
    name: "notes reject",
    usage: "nf notes reject <id>",
    summary:
      "Rejects a note, so that no run sees it, changes it or writes it again. It connects to nothing",
    prints: '`{"ok": true, "note": {...}}`',
    example: "nf notes reject n_2b7d3e4f1c9a",
  },
  {
    name: "notes check",
    usage: "nf notes check",
    summary:
      "Checks every note's staleness and writes the status `stale` to each note it finds stale. It exits 1 when a file in the notes folder is not a valid note",
    prints:
      "`ok`, `checked`, `stale` (the ids it marked), `invalid` and `unchecked`",
    example: "nf notes check",
  },
  {
    name: "mcp",
    usage: "nf mcp [--mode observe|propose] [options]",
    summary:
      "Serves the sources to an MCP client over stdin and stdout until the client closes stdin, with the tools `search`, `describe`, `run` and `guide`, and one tool for each named tool and saved script. Each tool call is one run with its own run folder. It refuses with `USAGE` an option that the options table does not list for `mcp`, such as `--source`, because the server offers every source, or `--auth`, because it reads tokens from `NF_AUTH_<SERVICE>`. Without `--config` or `NF_CONFIG` it reads `nf.yaml` only in the folder it starts in, not its parents, so register it with `--config` and an absolute path. [Use nf from an MCP client](mcp.md) shows how to add it to a client, and [The MCP server](#the-mcp-server) describes the tools",
    prints:
      "Only MCP protocol messages. Progress lines and errors go to stderr, and a failure at start exits with the exit code of its error code, such as 5 for `AUTH_REQUIRED`",
    example: "nf mcp --config /path/to/nf.yaml",
  },
  {
    name: "guide",
    usage:
      "nf guide [topic] [--all] [--offline] [--source a,b] [--config file]",
    summary:
      "Prints, as Markdown, how to run a script, each source with the SQL its portable fragments become there, what this configuration allows, the named tools and saved scripts, every script global, the error codes and the topics. It signs on to each source as `nf sources --check` does, and lists a source that fails with its code and what to do next. A topic, such as `script`, `local`, `BUDGET_EXCEEDED` or `run`, prints that part in full, and `--all` prints every topic. See [nf guide](#nf-guide)",
    prints:
      "Markdown, not JSON. It exits 0 even when a source fails to sign on",
    example: "nf guide catalog.profile",
  },
  {
    name: "help",
    usage: "nf help [command]\nnf --help\nnf <command> --help",
    summary:
      "Prints the usage of `nf`, or of one command, and exits 0. `nf <command> -h` and `nf help <command>` print the same text as `nf <command> --help`",
    prints: "Text, not JSON",
    example: "nf run --help",
  },
  {
    name: "--version",
    usage: "nf --version",
    summary: "Prints the version. `nf -V` and `nf -v` do the same",
    prints:
      '`{"version": "0.1.0"}`, indented over three lines, or on one line with `--compact`',
    example: "nf --version",
  },
];

/** Every form, for an option that every command takes. */
const ALL = COMMANDS.map((c) => c.name).filter(
  (n) => n !== "help" && n !== "--version",
);
const NOTES = ["notes list", "notes accept", "notes reject", "notes check"];

export const OPTIONS = [
  {
    name: "config",
    type: "string",
    short: "c",
    arg: "<file>",
    commands: [
      "run",
      "catalog",
      "types",
      "adapter test",
      "sources",
      "runs",
      "runs show",
      "scripts",
      "scripts save",
      ...NOTES,
      "mcp",
      "guide",
    ],
    default:
      "`$NF_CONFIG`, then the nearest `nf.yaml` or `nf.yml` from the current folder up to the repository root",
    env: "NF_CONFIG",
    meaning:
      "The configuration file. `--config` wins over `NF_CONFIG`, and both turn off the search that [Where nf finds nf.yaml](#where-nf-finds-nfyaml) describes. When `--config` or a non-empty `NF_CONFIG` names a file, `nf` uses only that file: if it does not exist, the command stops with `NO_CONFIG` instead of falling back to a file it finds. `nf mcp` reads `nf.yaml` only in the folder it starts in, not its parents",
    helpFor: {
      mcp: {
        default:
          "`$NF_CONFIG`, then `nf.yaml` or `nf.yml` in the folder `nf mcp` starts in, not its parents",
      },
    },
  },
  {
    name: "source",
    type: "string",
    short: "s",
    arg: "<a,b>",
    commands: ["run", "catalog", "types", "adapter test", "guide"],
    default:
      "The first source in the file; for `guide`, every source of the configuration",
    meaning:
      "The sources the run may use. The first is the one `sql` and `catalog` use. `catalog`, `types` and `adapter test` take exactly one, and `adapter test` takes it either here or as its argument, not both. `guide` describes only these sources",
    helpFor: {
      run: { default: "The first source in the file" },
      catalog: {
        default: "The first source in the file",
        meaning: "The one source whose catalog this command reads",
      },
      types: {
        default: "The first source in the file",
        meaning: "The one source whose tables this command writes types for",
      },
      adapter: {
        default: "The argument, else the first source in the file",
        meaning:
          "The one source the suite runs against, given here or as the argument, not both",
      },
      guide: {
        default: "Every source of the configuration",
        meaning: "Describe only these sources",
      },
    },
  },
  {
    name: "args",
    type: "string",
    short: "a",
    arg: "<json | @file>",
    commands: ["run", "check"],
    default: "`{}`",
    meaning:
      "The script's arguments as JSON, or `@` and a file that holds them. They are checked against `meta.args` before anything is sent",
  },
  {
    name: "mode",
    type: "string",
    short: "m",
    arg: "<mode>",
    commands: ["run", "mcp"],
    default: "`observe`",
    meaning:
      "For `run`, `observe`, `propose` or `apply`. For `mcp`, the highest mode the `run` tool allows, `observe` or `propose`; `apply` stops `nf mcp` with `USAGE`, because the server never applies a change",
    helpFor: {
      run: {
        meaning: "The mode the run starts in: `observe`, `propose` or `apply`",
      },
      mcp: {
        meaning:
          "The highest mode the `run` tool allows, `observe` or `propose`; `apply` stops `nf mcp` with `USAGE`, because the server never applies a change",
      },
    },
  },
  {
    name: "approve",
    type: "string",
    arg: "<t1,t2>",
    commands: ["run"],
    meaning: "Change tokens that may be applied. Only `apply` mode uses them",
  },
  {
    name: "budget",
    type: "string",
    short: "b",
    arg: "<k=v,...>",
    commands: ["run", "mcp"],
    default: "See [Budgets](#budgets)",
    meaning:
      "Sets limits, which can only be lower than `nf.yaml` sets. Each item is `key=value` with a key from the budget table. Values are whole numbers of 0 or more, except `seconds`, which may have a fractional part such as `0.5`. For `mcp`, the limits apply to every tool call except `describe` without a statement, as [The MCP server](#the-mcp-server) explains",
  },
  {
    name: "resume",
    type: "string",
    arg: "<run id>",
    commands: ["run"],
    meaning:
      "Answers each `sql`, named tool, `describe`, `explain` and `catalog` call that succeeded in the earlier run from its journal, and sends the rest. `propose` and `apply` always run again, and so do `catalog.notes` and `catalog.search`, because a note may have been accepted, rejected or gone stale since. A named tool call is answered from the journal only when the values a token's claims fill are the same",
  },
  {
    name: "replay",
    type: "string",
    arg: "<run id>",
    commands: ["run"],
    meaning:
      "Connects to no database and sends nothing. It answers every call from the earlier run's journal and stops with `REPLAY_MISS` on a call the journal does not have. It uses the earlier run's sources and default source, so it needs no `--source`. A run with `--auth` still verifies its tokens, which reads the authorization server's keys, because the values a token fills are part of each named tool call",
  },
  {
    name: "runs-dir",
    type: "string",
    arg: "<dir>",
    commands: ["run", "runs", "runs show", "scripts save", "mcp", "guide"],
    default:
      "`$NF_RUNS_DIR`, then `runsDir` in `nf.yaml`, then `.nf/runs` beside `nf.yaml`, or `~/.nf/runs` when there is no `nf.yaml`",
    env: "NF_RUNS_DIR",
    meaning:
      "Where run folders and the ledger of applied tokens are kept. `--runs-dir` wins over all three. A value given here or in `NF_RUNS_DIR` is relative to the current folder",
  },
  {
    name: "notes-dir",
    type: "string",
    arg: "<dir>",
    commands: ["run", "types", ...NOTES, "mcp", "guide"],
    default:
      "`$NF_NOTES_DIR`, then `notes` in `nf.yaml`, then `.nf/notes` beside `nf.yaml`",
    env: "NF_NOTES_DIR",
    meaning:
      "The [field notes](#field-notes) folder. `--notes-dir` wins over all three. A value given here or in `NF_NOTES_DIR` is relative to the current folder",
  },
  {
    name: "scripts-dir",
    type: "string",
    arg: "<dir>",
    commands: ["run", "scripts", "scripts save", "mcp", "guide"],
    default:
      "`$NF_SCRIPTS_DIR`, then `scriptsDir` in `nf.yaml`, then `.nf/scripts` beside `nf.yaml`",
    env: "NF_SCRIPTS_DIR",
    meaning:
      "The [saved scripts](#saved-scripts) folder. `--scripts-dir` wins over all three. A value given here or in `NF_SCRIPTS_DIR` is relative to the current folder",
  },
  {
    name: "no-store-result",
    type: "boolean",
    commands: ["run", "mcp"],
    default: "Off, unless `storeResult: false` is set in `nf.yaml`",
    meaning:
      "Omits the script's returned `result` from the stored `result.json`. The caller receives the full envelope. The journal keeps query rows for resume and replay",
  },
  {
    name: "no-journal",
    type: "boolean",
    commands: ["run", "mcp"],
    default: "Off",
    meaning:
      "Keeps no run folder, so the run cannot be resumed or replayed and `save()` is refused",
  },
  {
    name: "quiet",
    type: "boolean",
    short: "q",
    commands: ["run", "mcp"],
    default: "Off",
    meaning: "Prints no progress lines",
  },
  {
    name: "script",
    type: "string",
    arg: "<name>",
    commands: ["run"],
    meaning:
      "Runs the [saved script](#saved-scripts) `<name>.ts` in the saved scripts folder in place of a script file. Giving both a script file and `--script` stops with `USAGE`, and so does a name that is not a saved script",
  },
  {
    name: "sql-commenter",
    type: "boolean",
    commands: ["run", "mcp"],
    default: "Off, unless `traceTags: true` is set in `nf.yaml`",
    meaning: "Adds a [trace tag](#trace-tags) to each statement the run sends",
  },
  {
    name: "check",
    type: "boolean",
    commands: ["sources"],
    default: "Off",
    meaning: "Signs on to each source and makes a run's identity check",
  },
  {
    name: "from-run",
    type: "string",
    arg: "<run id>",
    commands: ["scripts save"],
    meaning: "The run whose script `nf scripts save` saves. It is required",
  },
  {
    name: "compact",
    type: "boolean",
    commands: ALL,
    default: "Off",
    meaning:
      "Prints the JSON document on one line. It applies to every document `nf` prints: the envelope, the output of `check`, `catalog`, `types` and `--version`, and the failure document, including a failure in the options themselves",
  },
  {
    name: "schema",
    type: "string",
    arg: "<s>",
    commands: ["catalog", "types"],
    default: "The source's default schema",
    meaning: "The schema whose tables `nf catalog` lists and `nf types` writes",
  },
  {
    name: "out",
    type: "string",
    short: "o",
    arg: "<dir>",
    commands: ["types"],
    default: "`.nf/types` in the folder that holds `nf.yaml`",
    meaning:
      "Where `nf types` writes its three files. A value you give is relative to the current folder",
  },
  {
    name: "scripts",
    type: "string",
    arg: "<dir>",
    commands: ["types"],
    default:
      "The saved scripts folder that `nf scripts` reads: `$NF_SCRIPTS_DIR`, then `scriptsDir` in `nf.yaml`, then `.nf/scripts` beside `nf.yaml`",
    meaning:
      "The folder of scripts that the generated `tsconfig.json` checks. A value you give is relative to the current folder",
  },
  {
    name: "tools-file",
    type: "string",
    short: "t",
    arg: "<file>",
    multiple: true,
    commands: [
      "run",
      "check",
      "catalog",
      "types",
      "adapter test",
      "sources",
      "scripts",
      "scripts save",
      ...NOTES,
      "mcp",
      "guide",
    ],
    meaning:
      "An [MCP Toolbox file](#mcp-toolbox-files) whose sources and named tools the command may use; when neither `--config` nor `NF_CONFIG` names a file and no `nf.yaml` or `nf.yml` is found, the Toolbox files are the whole configuration. Repeat it for several files. Without an `nf.yaml`, the default source is the Toolbox files' first source. `nf check` uses only the files' tools, so that it reads `meta` with the tools a run would offer",
  },
  {
    name: "toolset",
    type: "string",
    arg: "<name>",
    commands: ["run", "check", "mcp"],
    default: "All tools",
    meaning:
      "Offers the script only the named tools of this Toolbox toolset or group, and makes `nf mcp` list only those as tools of their own. An unknown toolset stops the run, or `nf mcp` at start, with `USAGE`",
  },
  {
    name: "auth",
    type: "string",
    arg: "<service>=<file>",
    multiple: true,
    commands: ["run"],
    meaning:
      "A token for the Toolbox `authService` named `<service>`, read from the file with white space trimmed. Repeat it for several services. `nf` verifies each token before the script starts",
  },
  {
    name: "status",
    type: "string",
    arg: "<s>",
    commands: ["notes list"],
    default: "All",
    meaning:
      "Lists only the notes with this status: `proposed`, `accepted`, `rejected` or `stale`",
  },
  {
    name: "by",
    type: "string",
    arg: "<name>",
    commands: ["notes accept"],
    default: "None, and required",
    meaning: "The person who accepts the note, kept in its `accepted_by`",
  },
  {
    name: "all",
    type: "boolean",
    commands: ["guide"],
    default: "Off",
    meaning: "Prints every topic of the guide in one document",
  },
  {
    name: "offline",
    type: "boolean",
    commands: ["guide"],
    default: "Off",
    meaning:
      "Signs on to nothing, and takes each source's level from its [conformance report](#the-conformance-suite)",
  },
  {
    name: "help",
    type: "boolean",
    short: "h",
    commands: ALL,
    default: "Off",
    meaning:
      "Prints the command's help on stdout and exits 0, whatever else the command line holds",
  },
  {
    name: "version",
    type: "boolean",
    short: "V",
    commands: ["--version"],
    default: "Off",
    meaning:
      "Prints the version. It takes the place of a command, as `nf --version`, rather than following one",
  },
] as const satisfies readonly OptionDoc[];

/** The one-letter form of an option, without the dash. */
export const shortOf = (name: string): string | undefined =>
  (OPTIONS as readonly OptionDoc[]).find((o) => o.name === name)?.short;

/** The values parseArgs gives for the options, typed from the table. */
export type OptionValues = {
  [O in (typeof OPTIONS)[number] as O["name"]]?: O["type"] extends "boolean"
    ? boolean
    : O extends { multiple: true }
      ? string[]
      : string;
};

/** The keys of --budget, meta.budget and nf.yaml's budget: the keys of Limits. */
export const BUDGET_KEYS = [
  "statements",
  "rows",
  "seconds",
  "estimatedRows",
  "resultBytes",
  "artifactBytes",
] as const;

/** The commands nf dispatches on: the first word of each form, without help and --version. */
export const TOP_COMMANDS = [...new Set(ALL.map((n) => n.split(" ")[0]!))];

/** The forms of a top-level command, such as notes list, notes accept, notes reject and notes check for notes. */
export const formsOf = (cmd: string): CommandDoc[] =>
  COMMANDS.filter((c) => c.name === cmd || c.name.startsWith(`${cmd} `));

/** The options any form of a top-level command takes, in the table's order. */
export const optionsOf = (cmd: string): readonly OptionDoc[] => {
  const forms = new Set(formsOf(cmd).map((c) => c.name));
  return (OPTIONS as readonly OptionDoc[]).filter((o) =>
    o.commands.some((c) => forms.has(c)),
  );
};

/**
 * The form a command line names: the command and its first argument when they make a form, such as notes accept or
 * runs show, and otherwise the command itself when it is a form. undefined when neither is, as for a bare nf notes.
 */
export function formOf(
  cmd: string,
  positionals: readonly string[],
): string | undefined {
  const forms = formsOf(cmd).map((c) => c.name);
  const named =
    positionals[0] !== undefined ? `${cmd} ${positionals[0]}` : undefined;
  if (named && forms.includes(named)) return named;
  return forms.includes(cmd) ? cmd : undefined;
}

/** The options one form takes, in the table's order. */
export const formOptions = (form: string): readonly OptionDoc[] =>
  (OPTIONS as readonly OptionDoc[]).filter((o) => o.commands.includes(form));

/** The options nf mcp takes. It refuses the others, such as --source and --auth, rather than ignore them. */
export const MCP_OPTIONS = new Set(optionsOf("mcp").map((o) => o.name));

/** The parseArgs options of a top-level command. */
export function parseOptionsOf(
  cmd: string,
): Record<
  string,
  { type: "string" | "boolean"; multiple?: boolean; short?: string }
> {
  return Object.fromEntries(
    optionsOf(cmd).map((o) => [
      o.name,
      {
        type: o.type,
        ...(o.multiple ? { multiple: true } : {}),
        ...(o.short ? { short: o.short } : {}),
      },
    ]),
  );
}

/** Markdown as plain text: links keep their text, and backticks go. */
export const plain = (md: string) =>
  md.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/`/g, "");
/** The first sentence of a text. */
export const firstSentence = (text: string) => {
  const m = /^(.+?[.!?])(\s|$)/s.exec(text.trim());
  return (m ? m[1]! : text.trim()).replace(/[.!?]$/, "");
};

const wrap = (text: string, width: number, indent: string): string => {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = "";
  for (const w of words) {
    if (line && line.length + 1 + w.length > width) {
      lines.push(line);
      line = w;
    } else line = line ? `${line} ${w}` : w;
  }
  if (line) lines.push(line);
  return lines.map((l, i) => (i ? indent + l : l)).join("\n");
};

// -c, --config <file>; an option with no short form is indented by the width of "-c, ", so the long names line up.
const optionLine = (o: OptionDoc) =>
  `${o.short ? `-${o.short}, ` : "    "}--${o.name}${o.arg ? ` ${o.arg}` : ""}`;

/** The text of nf --help. Its first line sends a reader to nf guide. */
export function topHelp(): string {
  const width = Math.max(
    ...COMMANDS.map((c) => c.usage.split("\n")[0]!.length),
  );
  const lines = [
    "Start here: nf guide prints your sources and everything a script can use.",
    "",
    `nf ${VERSION}: one script per question, one evidence envelope per run. Every command but help, guide and mcp`,
    "prints one JSON document on stdout; progress goes to stderr. Without --config or NF_CONFIG, nf reads the nearest",
    "nf.yaml or nf.yml from the current folder up to the repository root, and nf mcp reads only the folder it starts in.",
    "",
    "Commands:",
    ...COMMANDS.map(
      (c) =>
        `  ${c.usage.split("\n")[0]!.padEnd(width)}  ${plain(firstSentence(c.summary))}`,
    ),
    "",
    "Run nf <command> --help for a command's options.",
    `Short forms: ${(OPTIONS as readonly OptionDoc[])
      .filter((o) => o.short)
      .map((o) => `-${o.short} --${o.name}`)
      .join(", ")}.`,
    "Exit codes: 0 returned, 1 script failed, 2 usage, 3 query failed, 4 refused, 5 sign-on, 6 budget spent, 7 approval.",
  ];
  return lines.join("\n");
}

/** The text of nf <command> --help: each form's usage and what it does, then the options any form takes. */
export function commandHelp(cmd: string): string {
  const forms = formsOf(cmd);
  const out: string[] = [];
  for (const f of forms) {
    out.push(...f.usage.split("\n").map((u) => `Usage: ${u}`));
    out.push(
      "",
      `  ${wrap(plain(f.summary), 100, "  ")}`,
      "",
      `  Prints: ${wrap(plain(f.prints), 92, "  ")}`,
      `  Example: ${f.example}`,
      "",
    );
  }
  const opts = cmd === "help" || cmd === "--version" ? [] : optionsOf(cmd);
  if (opts.length) {
    const width = Math.max(...opts.map((o) => optionLine(o).length));
    out.push("Options:");
    for (const o of opts) {
      const { default: dflt, meaning } = {
        default: o.default,
        meaning: o.meaning,
        ...o.helpFor?.[cmd],
      };
      const extra = [
        dflt ? `default: ${plain(dflt)}` : "",
        o.env ? `env ${o.env}` : "",
      ]
        .filter(Boolean)
        .join("; ");
      const text = `${plain(firstSentence(meaning))}.${extra ? ` (${extra})` : ""}`;
      out.push(
        `  ${optionLine(o).padEnd(width)}  ${wrap(text, 96 - width, " ".repeat(width + 4))}`,
      );
    }
  }
  return out.join("\n").trimEnd();
}
