# Reference

This page lists every command, option, setting, limit and code of `nf` 0.1.0. For a first run, start with the [README](../README.md).

## Commands

<!-- nf:gen commands -->
| Command | What it does | What it prints on stdout |
|---|---|---|
| `nf run <script.ts \| -> [options]`, `nf run --script <name> [options]` | Runs a script and prints its envelope. Use `-` to read the script from stdin. With `--script <name>` it runs the [saved script](#saved-scripts) `<name>.ts` in the [saved scripts folder](#where-nf-keeps-its-data) instead, with its arguments checked against its `@param` lines as well as `meta.args` | The [envelope](#the-envelope) |
| `nf check <script.ts \| -> [--args <json \| @file>]` | Reads the script's `meta`, and checks `--args` against `meta.args`. It connects to nothing. It reads no `nf.yaml`, so a script that reads a named tool at module scope needs that tool's file passed with `--tools-file` | `{"ok": true, "script": <path>, "meta": {...}}` |
| `nf catalog [table] [--source s] [--schema s]` | Signs on to one source and reads its catalog. With a table, it reads the columns and keys of that table instead. Write the table as `schema.table` to name a schema; `--schema` does not apply then. A table the catalog does not list stops the command with `UNKNOWN_TABLE` (exit 3), whose message lists the tables of that schema, and a `--schema` the catalog does not list stops it with `USAGE` | `source`, `card`, `identity`, `schemas`, and the `tables` of one schema; with a table, `source`, `columns` and `keys` |
| `nf types [--source s] [--schema s] [--out dir] [--scripts dir]` | Writes `script.d.ts`, `tables.d.ts` and `tsconfig.json` to the `--out` folder. The `tsconfig.json` checks the scripts in the `--scripts` folder. Each field of a table's interface is named as the key the column has in a row, which on Db2 for i is `order_date` for the column `ORDER_DATE`. The comments give each table's kind, row estimate, keys and accepted field notes, and each column's native type, how its value arrives, whether it may be null and its accepted notes, or `restricted: arrives as a keyed token` for a column the source lists under `restricted`. A `--schema` the catalog does not list stops the command with `USAGE` before it writes anything | `{"ok": true, "wrote": [<three paths>]}` |
| `nf adapter test [source]` | Runs the [conformance suite](#the-conformance-suite) against one source, which must hold the seeded shop, and keeps its report in `.nf/conformance/<source>.json` beside `nf.yaml`. The source is the argument, or `--source`, or the first source in the file | The [report](#the-conformance-suite) |
| `nf sources [--check]` | Lists the sources of `nf.yaml` and of its [MCP Toolbox files](#mcp-toolbox-files) with their type, engine and conformance level, read from the [conformance report](#the-conformance-suite) beside `nf.yaml`. It connects to nothing and fills in no environment variable, so it prints no connection field and needs no password set. With `--check` it also signs on to each source in turn and makes the identity check that a run makes before its script starts; one source that fails does not stop the others, and it exits 0 when every source passes and otherwise with the exit code of the first failure's error code, such as 5 for `SIGN_ON_FAILED`. See [Listing sources](#listing-sources) | `{"sources": [{name, from, type, engine, level, conformance}, ...]}`, with a `check` on each source under `--check` |
| `nf runs` | Lists the runs in the runs folder, newest first. It needs no `nf.yaml` when `--runs-dir` or `NF_RUNS_DIR` names the folder, or when there is no `nf.yaml` to read, in which case the folder is `~/.nf/runs`. See [Listing runs](#listing-runs) | `{"runsDir": <path>, "runs": [{id, time, mode, exit, firstLine}, ...]}` |
| `nf runs show <run id>` | Prints the envelope a run kept in its `result.json` | The run's [envelope](#the-envelope). `nf` itself exits 0, whatever the run's own exit code was |
| `nf scripts` | Lists the [saved scripts](#saved-scripts) in the [saved scripts folder](#where-nf-keeps-its-data), each with its description, parameters and the JSON Schema of its arguments. A script that cannot be read is listed with its `error`, which holds `code`, `message`, `next` and `see`, instead of stopping the list. A failure that is not one of nf's own errors, such as a file that cannot be opened, has the code `INTERNAL` | `{"dir": <path>, "scripts": [{name, path, description, params, inputSchema}, ...]}` |
| `nf scripts save <name> --from-run <run id>` | Saves the script of an earlier run as `<name>.ts` in the [saved scripts folder](#where-nf-keeps-its-data), with a header written from its `meta` unless the script already starts with one. It never replaces a file that exists | `{"ok": true, "name": <name>, "path": <path>}` |
| `nf notes list [--status s]` | Lists the [field notes](#field-notes), after it has checked whether each one is stale. `--status` keeps only the notes with that status | `notes`, the notes as their files hold them, each with `accepted_by`: the person who accepted it, or `auto:<run id>` for a note accepted automatically; `invalid`, the files that are not valid notes; and `unchecked`, the sources whose notes it could not check |
| `nf notes accept <id> --by <name>` | Accepts a note on behalf of a person and records who and when, so that later runs see it and no run changes or deletes it. It refuses a stale note, and a name that starts with `auto:` | `{"ok": true, "note": {...}}` |
| `nf notes reject <id>` | Rejects a note, so that no run sees it, changes it or writes it again. It connects to nothing | `{"ok": true, "note": {...}}` |
| `nf notes check` | Checks every note's staleness and writes the status `stale` to each note it finds stale. It exits 1 when a file in the notes folder is not a valid note | `ok`, `checked`, `stale` (the ids it marked), `invalid` and `unchecked` |
| `nf mcp [--mode observe\|propose] [options]` | Serves the sources to an MCP client over stdin and stdout until the client closes stdin, with the tools `search`, `describe`, `run` and `guide`, and one tool for each named tool and saved script. Each tool call is one run with its own run folder. It refuses with `USAGE` an option that the options table does not list for `mcp`, such as `--source`, because the server offers every source, or `--auth`, because it reads tokens from `NF_AUTH_<SERVICE>`. Without `--config` or `NF_CONFIG` it reads `nf.yaml` only in the folder it starts in, not its parents, so register it with `--config` and an absolute path. [Use nf from an MCP client](mcp.md) shows how to add it to a client, and [The MCP server](#the-mcp-server) describes the tools | Only MCP protocol messages. Progress lines and errors go to stderr, and a failure at start exits with the exit code of its error code, such as 5 for `AUTH_REQUIRED` |
| `nf guide [topic] [--all] [--offline] [--source a,b] [--config file]` | Prints, as Markdown, how to run a script, each source with the SQL its portable fragments become there, what this configuration allows, the named tools and saved scripts, every script global, the error codes and the topics. It signs on to each source as `nf sources --check` does, and lists a source that fails with its code and what to do next. A topic, such as `script`, `local`, `BUDGET_EXCEEDED` or `run`, prints that part in full, and `--all` prints every topic. See [nf guide](#nf-guide) | Markdown, not JSON. It exits 0 even when a source fails to sign on |
| `nf help [command]`, `nf --help`, `nf <command> --help` | Prints the usage of `nf`, or of one command, and exits 0. `nf <command> -h` and `nf help <command>` print the same text as `nf <command> --help` | Text, not JSON |
| `nf --version` | Prints the version. `nf -V` and `nf -v` do the same | `{"version": "0.1.0"}`, indented over three lines, or on one line with `--compact` |
<!-- /nf:gen -->

Every command prints exactly one JSON document on stdout, and progress lines go to stderr, with three exceptions. Help and `nf guide` print text for agents and people on stdout and exit 0, because an agent's shell tool may keep only stdout and every quote in a script would be escaped inside JSON. `nf mcp` prints only MCP protocol messages. Help is `nf --help`, `nf -h`, `nf help`, `nf help <command>`, `nf <command> --help` and `nf <command> -h`; the first line of `nf --help` sends the reader to `nf guide`, and `--help` anywhere after the command prints that command's help even when the rest of the line would not parse. Running `nf` with no command prints the usage to stderr and a `USAGE` failure document on stdout, whose `next` says to run `nf guide`, and exits 2. The command must come first: `nf` stops with `USAGE` and exit 2 on an unknown command, or on an option placed before the command, and it does so before it looks for a configuration file. The message lists the commands.

When `check`, `catalog`, `types`, `adapter test`, `sources`, `runs`, `scripts` or `notes` fails, or `run` fails before it reads the script's `meta` (an unknown command, a bad option, the configuration file, a script file that cannot be read, a `--script` name with no saved script, a saved script whose comment has a malformed `@param` line, `--args` that are not JSON, or a runs folder that cannot be created), stdout carries a failure document of this shape:

```json
{ "ok": false, "error": { "code": "USAGE", "message": "... Run nf run --help.", "next": "...", "see": "nf guide USAGE" } }
```

Its `error` has the shape of the envelope's `error`, but the document has no other envelope fields. `next` says what to do, in one or two sentences, and `see` is the command that explains the code in full. The message of every `USAGE` failure ends by naming the help to read, `Run nf <command> --help.`, or `Run nf --help.` when there is no command. When no file was named and `nf` finds no `nf.yaml`, the `NO_CONFIG` failure's message is `no nf.yaml or nf.yml in this folder or its parents up to the repository root: pass --config, or set NF_CONFIG`, or for `nf mcp`, which reads only the folder it starts in, `no nf.yaml or nf.yml in this folder: pass --config, or set NF_CONFIG`. Its `next` says where `nf` looks, as [Where nf finds nf.yaml](#where-nf-finds-nfyaml) describes, and then gives a minimal `nf.yaml` for one PostgreSQL source whose password is `${NF_READER_PASSWORD}`, so that the person can write the file. A file that `--config` or `NF_CONFIG` names and that does not exist fails with `config <file> not found` and the code's own `next`. From reading `meta` onward, `run` prints a full envelope even when it fails before the script starts, for example with `BAD_META`, `TOO_MANY_SOURCES`, `NO_SUCH_RUN` or a sign-on error.

## Options

<!-- nf:gen options -->
| Option | Commands | Default | Meaning |
|---|---|---|---|
| `-c`, `--config <file>` | `run`, `catalog`, `types`, `adapter test`, `sources`, `runs`, `runs show`, `scripts`, `scripts save`, `notes list`, `notes accept`, `notes reject`, `notes check`, `mcp`, `guide` | `$NF_CONFIG`, then the nearest `nf.yaml` or `nf.yml` from the current folder up to the repository root | The configuration file. `--config` wins over `NF_CONFIG`, and both turn off the search that [Where nf finds nf.yaml](#where-nf-finds-nfyaml) describes. When `--config` or a non-empty `NF_CONFIG` names a file, `nf` uses only that file: if it does not exist, the command stops with `NO_CONFIG` instead of falling back to a file it finds. `nf mcp` reads `nf.yaml` only in the folder it starts in, not its parents |
| `-s`, `--source <a,b>` | `run`, `catalog`, `types`, `adapter test`, `guide` | The first source in the file; for `guide`, every source of the configuration | The sources the run may use. The first is the one `sql` and `catalog` use. `catalog`, `types` and `adapter test` take exactly one, and `adapter test` takes it either here or as its argument, not both. `guide` describes only these sources |
| `-a`, `--args <json \| @file>` | `run`, `check` | `{}` | The script's arguments as JSON, or `@` and a file that holds them. They are checked against `meta.args` before anything is sent |
| `-m`, `--mode <mode>` | `run`, `mcp` | `observe` | For `run`, `observe`, `propose` or `apply`. For `mcp`, the highest mode the `run` tool allows, `observe` or `propose`; `apply` stops `nf mcp` with `USAGE`, because the server never applies a change |
| `--approve <t1,t2>` | `run` | None | Change tokens that may be applied. Only `apply` mode uses them |
| `-b`, `--budget <k=v,...>` | `run`, `mcp` | See [Budgets](#budgets) | Sets limits, which can only be lower than `nf.yaml` sets. Each item is `key=value` with a key from the budget table. Values are whole numbers of 0 or more, except `seconds`, which may have a fractional part such as `0.5`. For `mcp`, the limits apply to every tool call except `describe` without a statement, as [The MCP server](#the-mcp-server) explains |
| `--resume <run id>` | `run` | None | Answers each `sql`, named tool, `describe`, `explain` and `catalog` call that succeeded in the earlier run from its journal, and sends the rest. `propose` and `apply` always run again, and so do `catalog.notes` and `catalog.search`, because a note may have been accepted, rejected or gone stale since. A named tool call is answered from the journal only when the values a token's claims fill are the same |
| `--replay <run id>` | `run` | None | Connects to no database and sends nothing. It answers every call from the earlier run's journal and stops with `REPLAY_MISS` on a call the journal does not have. It uses the earlier run's sources and default source, so it needs no `--source`. A run with `--auth` still verifies its tokens, which reads the authorization server's keys, because the values a token fills are part of each named tool call |
| `--runs-dir <dir>` | `run`, `runs`, `runs show`, `scripts save`, `mcp`, `guide` | `$NF_RUNS_DIR`, then `runsDir` in `nf.yaml`, then `.nf/runs` beside `nf.yaml`, or `~/.nf/runs` when there is no `nf.yaml` | Where run folders and the ledger of applied tokens are kept. `--runs-dir` wins over all three. A value given here or in `NF_RUNS_DIR` is relative to the current folder |
| `--notes-dir <dir>` | `run`, `types`, `notes list`, `notes accept`, `notes reject`, `notes check`, `mcp`, `guide` | `$NF_NOTES_DIR`, then `notes` in `nf.yaml`, then `.nf/notes` beside `nf.yaml` | The [field notes](#field-notes) folder. `--notes-dir` wins over all three. A value given here or in `NF_NOTES_DIR` is relative to the current folder |
| `--scripts-dir <dir>` | `run`, `scripts`, `scripts save`, `mcp`, `guide` | `$NF_SCRIPTS_DIR`, then `scriptsDir` in `nf.yaml`, then `.nf/scripts` beside `nf.yaml` | The [saved scripts](#saved-scripts) folder. `--scripts-dir` wins over all three. A value given here or in `NF_SCRIPTS_DIR` is relative to the current folder |
| `--no-store-result` | `run`, `mcp` | Off, unless `storeResult: false` is set in `nf.yaml` | Omits the script's returned `result` from the stored `result.json`. The caller receives the full envelope. The journal keeps query rows for resume and replay |
| `--no-journal` | `run`, `mcp` | Off | Keeps no run folder, so the run cannot be resumed or replayed and `save()` is refused |
| `-q`, `--quiet` | `run`, `mcp` | Off | Prints no progress lines |
| `--script <name>` | `run` | None | Runs the [saved script](#saved-scripts) `<name>.ts` in the saved scripts folder in place of a script file. Giving both a script file and `--script` stops with `USAGE`, and so does a name that is not a saved script |
| `--sql-commenter` | `run`, `mcp` | Off, unless `traceTags: true` is set in `nf.yaml` | Adds a [trace tag](#trace-tags) to each statement the run sends |
| `--check` | `sources` | Off | Signs on to each source and makes a run's identity check |
| `--from-run <run id>` | `scripts save` | None | The run whose script `nf scripts save` saves. It is required |
| `--compact` | All | Off | Prints the JSON document on one line. It applies to every document `nf` prints: the envelope, the output of `check`, `catalog`, `types` and `--version`, and the failure document, including a failure in the options themselves |
| `--schema <s>` | `catalog`, `types` | The source's default schema | The schema whose tables `nf catalog` lists and `nf types` writes |
| `-o`, `--out <dir>` | `types` | `.nf/types` in the folder that holds `nf.yaml` | Where `nf types` writes its three files. A value you give is relative to the current folder |
| `--scripts <dir>` | `types` | The saved scripts folder that `nf scripts` reads: `$NF_SCRIPTS_DIR`, then `scriptsDir` in `nf.yaml`, then `.nf/scripts` beside `nf.yaml` | The folder of scripts that the generated `tsconfig.json` checks. A value you give is relative to the current folder |
| `-t`, `--tools-file <file>` | `run`, `check`, `catalog`, `types`, `adapter test`, `sources`, `scripts`, `scripts save`, `notes list`, `notes accept`, `notes reject`, `notes check`, `mcp`, `guide` | None | An [MCP Toolbox file](#mcp-toolbox-files) whose sources and named tools the command may use; when neither `--config` nor `NF_CONFIG` names a file and no `nf.yaml` or `nf.yml` is found, the Toolbox files are the whole configuration. Repeat it for several files. Without an `nf.yaml`, the default source is the Toolbox files' first source. `nf check` uses only the files' tools, so that it reads `meta` with the tools a run would offer |
| `--toolset <name>` | `run`, `check`, `mcp` | All tools | Offers the script only the named tools of this Toolbox toolset or group, and makes `nf mcp` list only those as tools of their own. An unknown toolset stops the run, or `nf mcp` at start, with `USAGE` |
| `--auth <service>=<file>` | `run` | None | A token for the Toolbox `authService` named `<service>`, read from the file with white space trimmed. Repeat it for several services. `nf` verifies each token before the script starts |
| `--status <s>` | `notes list` | All | Lists only the notes with this status: `proposed`, `accepted`, `rejected` or `stale` |
| `--by <name>` | `notes accept` | None, and required | The person who accepts the note, kept in its `accepted_by` |
| `--all` | `guide` | Off | Prints every topic of the guide in one document |
| `--offline` | `guide` | Off | Signs on to nothing, and takes each source's level from its [conformance report](#the-conformance-suite) |
| `-h`, `--help` | All | Off | Prints the command's help on stdout and exits 0, whatever else the command line holds |
| `-V`, `--version` | `--version` | Off | Prints the version. It takes the place of a command, as `nf --version`, rather than following one |
<!-- /nf:gen -->

The most used options also have a one-letter short form, listed beside the long name in this table and in each command's help, such as `-c` for `--config`; a letter means the same option in every command, and a short form takes its value as its long form does, as `-c nf.yaml` or `-c=nf.yaml`, but short forms cannot be combined into one word such as `-qc`. Each command takes only the options this table lists for it, and stops with `USAGE` on any other, with a message that lists the options it takes. In the same way, a command stops with `USAGE` on more arguments than its usage line shows, so `nf run a.ts b.ts` runs neither script and `nf types orders` writes nothing. A command with several forms, such as `nf notes` or `nf scripts`, checks the options against the form its first argument names, so `nf notes reject <id> --by adam` stops with `USAGE`, because only `nf notes accept` takes `--by`. It does so before it looks for a configuration file. `nf <command> --help` prints the options of every form of the command.

`--resume` and `--replay` cannot be used together, and neither works with `--no-journal`. `--toolset` and `--auth` need a Toolbox file, from `--tools-file` or from `toolbox:` in `nf.yaml`, and stop the run with `USAGE` without one. `nf run` checks `--mode`, `--args` and `--budget` before it creates the runs folder, so a mistyped option leaves no folder behind.

## nf.yaml

### Where nf finds nf.yaml

When neither `--config` nor `NF_CONFIG` names a file, `nf` looks for `nf.yaml`, then `nf.yml`, in the current folder and then in each parent folder, and uses the first file it finds, so the nearest file wins and files are never merged. The search stops after the nearest folder that holds `.git`, which is a folder in a repository and a file in a worktree or submodule, so a file above the repository is never used. Outside a git repository, `nf` reads only the current folder. The search also skips your home folder unless it starts there, so that an `nf.yaml` in your home folder never acts as a user-level file. A `.git` in your home folder, such as a dotfiles repository makes, does not count as a repository root, so a folder under your home folder that is not in a repository of its own is read alone, as it would be outside your home folder. `nf mcp` does not search parent folders at all: without `--config` or `NF_CONFIG`, it reads `nf.yaml` or `nf.yml` only in the folder it starts in, because the MCP client chooses that folder, and [The MCP server](#the-mcp-server) says to register it with `--config`. When nothing is found, the command stops with `NO_CONFIG`. Every location `nf` derives from the configuration, such as the `.nf/` folder, the folders that [Where nf keeps its data](#where-nf-keeps-its-data) lists and the paths that sources name, is relative to the folder that holds the file it found, wherever the command runs.

### Where nf keeps its data

`nf` keeps everything it writes for a project in the `.nf/` folder beside `nf.yaml`, so the project's own folders stay as they were:

| What | Default | Option | Variable | `nf.yaml` field | Committed |
|---|---|---|---|---|---|
| Run folders and the ledger of applied tokens | `.nf/runs/` | `--runs-dir` | `NF_RUNS_DIR` | `runsDir` | No |
| [Field notes](#field-notes) | `.nf/notes/<source>/` | `--notes-dir` | `NF_NOTES_DIR` | `notes` | Yes |
| [Saved scripts](#saved-scripts) | `.nf/scripts/` | `--scripts-dir` | `NF_SCRIPTS_DIR` | `scriptsDir` | Yes |
| Generated types | `.nf/types/` | `nf types --out` | | | No |
| [Conformance reports](#the-conformance-suite) | `.nf/conformance/<source>.json` | | | | No |
| The [token key](#restricted-columns) | `.nf/token.key` | | | | No |

For the first three, the option wins over the variable, the variable over the field, and the field over the default. A path given in an option or a variable is relative to the current folder, and a path in `nf.yaml` is relative to the folder that holds the file. The [options table](#options) lists the commands that take each option. `nf guide` prints the runs folder and the notes folder that are in effect, and the saved scripts folder when there are no saved scripts or when it lists each one in full; the short list of saved scripts that keeps the default guide within its size gives names only, and `nf scripts` prints the folder as its `dir`.

When there is no `nf.yaml`, as for `nf runs` in a folder with nothing to read or for a configuration made only of [MCP Toolbox files](#mcp-toolbox-files) passed with `--tools-file`, run folders go to `~/.nf/runs` unless an option or variable names another folder. A Toolbox-only configuration has no notes folder unless `--notes-dir` or `NF_NOTES_DIR` names one, so its runs refuse `notes.propose` and `nf notes` stops with `USAGE`, and its saved scripts are in `.nf/scripts/` beside the first Toolbox file.

Commit `nf.yaml`, the Toolbox files it lists, and the `.nf/` folder as `nf` leaves it. Whenever `nf` writes into `.nf/` and it holds no `.gitignore`, `nf` writes this one:

```gitignore
# Created by nf. Git ignores everything here, such as run folders and the ledger of applied tokens,
# generated types, conformance reports and the token key, except this file, field notes (notes/) and
# saved scripts (scripts/), which are committed with the project.
/*
!/.gitignore
!/notes/
!/scripts/
```

Git therefore ignores the run folders, whose journals hold rows read from your databases, the types and reports that `nf` can generate again, and the token key, which is a secret, even when your own `.gitignore` does not mention `.nf/`. Because the file ignores everything except what it names, a runs folder that you set inside `.nf/` under another name, such as `runsDir: .nf/journal`, is ignored too, and so is anything a later version of `nf` writes there. Field notes and saved scripts belong to the project, so they are committed with it, every checkout sees them, and a person can review what runs wrote. Only the top-level `notes/` and `scripts/` are kept, so a notes folder that you set elsewhere inside `.nf/` is ignored, and a runs folder or notes folder outside `.nf/`, including `~/.nf/runs`, is yours to keep out of git or to commit. A team that wants nothing of `.nf/` in git adds `.nf/` to its own `.gitignore`.

`nf` never changes an existing `.nf/.gitignore`. A project that `nf` set up before this version has one that contains `*`, which ignores the whole folder, notes and saved scripts included. To switch to the file above, delete `.nf/.gitignore` and let `nf` write the new one the next time it writes into `.nf/`, or replace its `*` with the lines above yourself.

Before this version, notes and saved scripts defaulted to `notes/` and `scripts/` beside `nf.yaml`, and runs to `~/.nf/runs`. `nf` moves and deletes nothing:

- When none of the option, the variable and the field is set and `notes/` or `scripts/` beside `nf.yaml` holds what `nf` wrote there, which for `notes/` is a field note file such as `notes/shop/note_0123456789abcdef.json` and for `scripts/` is a `.ts` file that exports `meta`, `nf` keeps using that folder and warns once per command that the default has moved, naming the move (`notes/` to `.nf/notes/`, `scripts/` to `.nf/scripts/`) and the `nf.yaml` field that keeps the old folder, such as `notes: notes` or `scriptsDir: scripts`. When both the old and the new folder exist, `nf` uses the old one and the warning says that both exist. A `notes/` or `scripts/` folder that holds neither, such as a project's own build or shell scripts, belongs to the project, so `nf` uses `.nf/notes/` or `.nf/scripts/` and gives no warning. The warning goes to stderr, except that `nf run` puts it in the envelope's `warnings`. `nf mcp` writes it to stderr once, when it starts.
- A project whose `nf.yaml` sets no `runsDir` now keeps its runs and its [ledger](#the-ledger-of-applied-tokens) in `.nf/runs/`, and its earlier runs and ledger stay in `~/.nf/runs`. While no option, variable or field names the runs folder, `apply()` also reads `~/.nf/runs/ledger.jsonl` when it exists, so a token that a run applied before this version is still refused; `nf` appends only to `.nf/runs/ledger.jsonl` and never changes the old file. A runs folder that you name yourself reads only its own ledger, so to pin the runs folder of a project that applied changes before, copy the old ledger's lines into the new folder's `ledger.jsonl` first. When `--resume`, `--replay`, `nf runs show` or `nf scripts save --from-run` names a run that is not in `.nf/runs/` and `~/.nf/runs` exists, the `next` of `NO_SUCH_RUN` says to pass `--runs-dir ~/.nf/runs`, and `nf runs` says the same on stderr when it finds no runs.

### Fields

| Field | Default | Interpolated | Meaning |
|---|---|---|---|
| `sources.<name>` | None | | One source. The name may hold letters, digits, `_` and `-`, and starts with a letter or `_`. It may not be `local`, which is the run's [workspace](#workspace) |
| `sources.<name>.type` | None | No | `postgres` for the PostgreSQL adapter, `mapepire` for a database reached through a JDBC driver and the Mapepire server, `jdbc` (experimental) for any database through a JDBC driver jar you supply, `toolbox` (experimental) for a source of an MCP Toolbox file that `nf`'s Toolbox sidecar opens, or `module` for a custom connector. The fields from `url` to `connectTimeoutMs` below belong to `postgres`, and the `mapepire` fields follow them |
| `sources.<name>.url` | None | Yes | A PostgreSQL connection URL. After its variables are filled in, it must start with `postgres://` or `postgresql://` in any letter case, or the command stops with `BAD_CONFIG` before it signs on. An empty value, such as one that `${URL:-}` gives, counts as no URL, and a socket path is not accepted. The separate fields below win over the matching parts of the URL, and the parts they leave out come from the URL. A URL with the right scheme that cannot be parsed stops the command with `SIGN_ON_FAILED` |
| `sources.<name>.host`, `port`, `database` | None | Yes | Where the database is |
| `sources.<name>.user`, `password` | None | Yes | The reading identity. The user and password in `url` belong to this identity only |
| `sources.<name>.ssl` | Off | Yes | `true`, `false`, or a map of the TLS options node-postgres takes. A string, such as a value from a variable, must be `true` or `false`, which `nf` turns into the boolean, and any other string stops the command with `BAD_CONFIG`. `nf` passes a map to node-postgres as written |
| `sources.<name>.writer.user`, `writer.password` | None | Yes | The identity for `propose` and `apply`. It signs on the first time a run proposes or applies a change, never in a run that only reads. Without it the source is read-only (conformance level 2) |
| `sources.<name>.statementTimeoutMs` | 30000 | Yes | The longest one statement may run. The run's `seconds` budget can make it shorter |
| `sources.<name>.poolSize` | 4 | Yes | Connections on the read path |
| `sources.<name>.connectTimeoutMs` | 10000 | Yes | How long to wait for a connection |
| `sources.<name>.engine` | None | No | For `type: mapepire`, the engine: `db2i` for Db2 for i through jt400, or `postgresql` (experimental) for PostgreSQL through pgjdbc. Any other value stops the command with `BAD_CONFIG`. See [Db2 for i](dbs/db2i.md) and [JDBC through Mapepire](dbs/jdbc.md) |
| `sources.<name>.host`, `port` (mapepire) | None | Yes | Where the database is. A `postgresql` source also needs `database`. `host` may be left out when `url` is given |
| `sources.<name>.url` (mapepire) | None | Yes | A JDBC URL instead of `host`, `port` and `database`. It must start with `jdbc:as400:` for `db2i` or `jdbc:postgresql:` for `postgresql`, and must not hold a password, or the command stops with `BAD_CONFIG` |
| `sources.<name>.user`, `password` (mapepire) | None | Yes | The reading identity. On `db2i`, a user profile and its password |
| `sources.<name>.library` | None | Yes | For `engine: db2i`, the library that unqualified table names refer to, which `nf catalog` shows as the default schema. A name of at most 10 characters, or the command stops with `BAD_CONFIG` |
| `sources.<name>.writer.user`, `writer.password` (mapepire) | None | Yes | For `engine: postgresql`, the identity for `propose` and `apply`, as for `type: postgres`. A `db2i` source with a writer stops with `BAD_CONFIG`, because Db2 for i has no `RETURNING` clause on `UPDATE` and `DELETE`, which `propose` needs, so a `db2i` source stays at level 2 |
| `sources.<name>.jar` | `mapepire-server.jar` in `$NF_MAPEPIRE_DIR`, else in `.nf/mapepire` in the folder that holds `nf` itself, which is where `scripts/build-mapepire.sh` writes it | Yes | The Mapepire server jar that `scripts/build-mapepire.sh` builds, as a path relative to the folder that holds `nf.yaml`. A file that does not exist stops the command with `BAD_CONFIG` |
| `sources.<name>.driver` | `jt400.jar` or `postgresql.jar`, in the same folder as `jar`'s default | Yes | The JDBC driver jar for the engine, as a path relative to the folder that holds `nf.yaml` |
| `sources.<name>.server.port` | 8076 | Yes | For `engine: db2i`, a Mapepire server already running on the IBM i at `host`, which `nf` reaches with mapepire-js instead of starting its own server. Giving `server`, even as an empty map, chooses that server. A source with `server` that also sets `jar`, `driver`, `java`, `url` or `port` stops the command with `BAD_CONFIG`. See [Db2 for i](dbs/db2i.md#add-the-source) |
| `sources.<name>.server.ca` | None | Yes | A PEM certificate to trust besides the system's certificate authorities, for a Mapepire server whose certificate a public authority did not sign, as a path relative to the folder that holds `nf.yaml`. A file that cannot be read stops the command with `BAD_CONFIG` |
| `sources.<name>.java` | `java` on the `PATH` | Yes | The Java executable that runs the server. A value with a `/` is a path relative to the folder that holds `nf.yaml` |
| `sources.<name>.statementTimeoutMs` (mapepire) | 30000 | Yes | The longest one statement may run. The run's `seconds` budget can make it shorter |
| `sources.<name>.url` (jdbc) | None | Yes | For `type: jdbc`, the driver's JDBC URL, which must start with `jdbc:` and must not hold a password. See [Any database through its JDBC driver](dbs/jdbc-driver.md) |
| `sources.<name>.driver` (jdbc) | None | Yes | For `type: jdbc`, the driver's jar, or a list of jars, as paths relative to the folder that holds `nf.yaml`. A file that does not exist stops the command with `BAD_CONFIG` |
| `sources.<name>.driverClass` | None | Yes | For `type: jdbc`, the driver class to load, only for an old driver that does not register itself with `DriverManager` |
| `sources.<name>.user`, `password`, `jar`, `java`, `statementTimeoutMs` (jdbc) | As for `mapepire` | Yes | For `type: jdbc`, the reading identity, the bridge jar, the Java executable and the statement timeout, as for a `mapepire` source. A `jdbc` source takes no other field: it has no `writer`, `host` or `port` |
| `sources.<name>.file` | None | Yes | For `type: toolbox`, the MCP Toolbox file that defines the source, in Toolbox's flat format, as a path relative to the folder that holds `nf.yaml`. Toolbox fills in the file's own `${NAME:default}` variables. The source's `kind: tool` documents become its attached tools. See [MCP Toolbox sources](dbs/toolbox.md) |
| `sources.<name>.source` | The file's only source | Yes | For `type: toolbox`, the source's `name` in the file. A file with more than one source needs it |
| `sources.<name>.module` | None | Yes | For `type: module`, the connector. A value that starts with `./`, `../` or `/` is a file path, relative to the folder that holds `nf.yaml`. Any other value is a package name, which `nf` resolves from that folder as Node resolves an `import` in a file there, using the `import` condition of the package's `exports`, or its `main`. A module that cannot be found or loaded, or that has no default export, stops the command with `BAD_CONFIG`. See [Write a connector](connectors.md) |
| `sources.<name>.readOnlyAccount` | `false` | No | For `type: module` and `type: jdbc`, the literal `true` states that the source's account may only read. A connector whose card states level 1 cannot make the engine refuse a write, so without this field `nf` refuses it with `BAD_CONFIG` before the script starts. A `jdbc` source is always level 1 and always needs it |
| `sources.<name>.<other>` | None | Yes | For `type: module`, every other field goes to the connector's `connect(options)`, together with `name`, the source name, and `configDir`, the folder that holds `nf.yaml`. The connector documents the fields it reads |
| `sources.<name>.allowWritableReader` | `false` | No | The literal `true` lets the reading identity hold write privileges. A `db2i` source needs it, because `nf` reports every Db2 for i profile as one that may write. See [security](security.md#allowwritablereader) |
| `sources.<name>.allowSpecialAuthorities` | `false` | No | For `type: mapepire` with `engine: db2i`, the literal `true` lets the reading profile hold `*ALLOBJ`, `*SECADM` or `*SERVICE`, which `nf` otherwise refuses with `IDENTITY_UNSAFE`. The envelope's `warnings` then names the authorities. Any other source with this field stops the command with `BAD_CONFIG`. See [security](security.md#db2-for-i) |
| `sources.<name>.restricted` | None | No | A list of [restricted columns](#restricted-columns), each written as `schema.table.column` with the names as the catalog stores them, such as `public.customers.email`. An entry that is not three parts separated by dots stops the command with `BAD_CONFIG` when `nf.yaml` loads. At sign-on, a column that the catalog does not have, or a source whose adapter's card does not state `features.columnOrigin`, stops the run with `BAD_CONFIG` before the script starts |
| `sources.<name>.block` | None | No | The source's [block list](#block-lists): `statements`, a list of leading keywords such as `CALL` or `UPDATE`, and `routines`, a list of routine names such as `qsys2.qcmdexc` or `dblink`, matched by the routine's own name in any schema. `nf` refuses a statement on the source that begins with a listed statement or calls a listed routine, in every mode, on top of the card's guard. `block` takes no other field, and an entry that is not a keyword or a name stops the command with `BAD_CONFIG` |
| `sources.<name>.notes.accept` | `auto` | No | How the source's [field notes](#field-notes) are accepted: `auto`, where `nf` accepts each note a run writes on the run's behalf, or `manual`, where every note waits for `nf notes accept`. `notes` takes no other field, and any other value stops the command with `BAD_CONFIG`. A source from an MCP Toolbox file takes the default |
| `toolbox` | None | No | A path, or a list of paths, to [MCP Toolbox files](#mcp-toolbox-files), relative to the file. Their sources join `sources`, and their tools become named tools. With `toolbox`, the file needs no `sources` |
| `runsDir` | `.nf/runs` beside the file | No | Where run folders and the ledger are kept, relative to the file. See [Where nf keeps its data](#where-nf-keeps-its-data) |
| `storeResult` | `true` | No | Set to `false` to omit the script’s returned `result` from stored runs for both `nf run` and `nf mcp`. Query rows remain in the replay journal |
| `notes` | `.nf/notes` beside the file | No | The [field notes](#field-notes) folder, relative to the file |
| `scriptsDir` | `.nf/scripts` beside the file | No | The [saved scripts](#saved-scripts) folder, relative to the file |
| `budget` | None | No | Limits with the keys of the [budget table](#budgets). They replace the defaults |
| `traceTags` | `false` | No | The literal `true` makes every `nf run` add a [trace tag](#trace-tags) to each statement it sends, as `--sql-commenter` does. Any value other than `true` or `false` stops the command with `BAD_CONFIG` |

`nf.yaml` takes only the fields in this table. A `type: toolbox` source takes `type`, `file`, `source`, `allowWritableReader`, `restricted`, `notes` and `block`, because its connection lives in the Toolbox file. A top-level field it does not list, or a field of a `postgres`, `mapepire` or `toolbox` source or of its `writer` that the table does not give for that type, stops every command that reads the file with `BAD_CONFIG`, and the message names the field and lists the ones that are accepted, so that a mistyped field such as `budgets` or `pasword` never leaves a default in force without a word. A `type: module` source passes its other fields to its connector, as `sources.<name>.<other>` says.

A value under `sources.<name>` other than `type`, `engine`, `allowWritableReader`, `allowSpecialAuthorities`, `readOnlyAccount`, `restricted`, `notes` and `block` can name an environment variable as `${NAME}`, or as `${NAME:-default}` with a default. A value that comes from a variable is a string. `nf` converts `port` and `server.port` to numbers and turns the strings `true` and `false` in `ssl` into booleans, but it converts no other field, so write the other numeric fields as literal numbers. `nf` fills in only the sources the command uses, so another source's variables need not be set. A variable that is unset or empty and has no default stops the command with `BAD_CONFIG`. Before it reads `nf.yaml`, `nf` loads the nearest `.env` file, as python-dotenv's `load_dotenv()` does. It looks in the current folder and then in each parent, within the same bounds as [Where nf finds nf.yaml](#where-nf-finds-nfyaml) (up to the repository root, skipping your home folder, and only the current folder for `nf mcp`), and reads the first `.env` it finds. It sets only the variables the environment does not already set, so a variable set in the shell, even to an empty value, wins over the file. Keep `.env` out of the repository. `runsDir`, `notes`, `scriptsDir` and `budget` are used exactly as written.

## Script meta

<!-- nf:gen script-meta -->
| Field | Required | Type | Meaning |
|---|---|---|---|
| `name` | Yes | `string` | The script's name, in kebab-case: lower-case words joined by hyphens, such as revenue-by-region. |
| `description` | Yes | `string` | One sentence saying what the script answers. nf scripts and the MCP tool of a saved script show it. |
| `whenToUse` | No | `string` | When to pick this script over another, for a saved script that an agent chooses from a list. |
| `phases` | No | `readonly { title: string; detail?: string }[]` | The steps of the script, in order. phase(title) marks where each starts, and the evidence records it per call. |
| `args` | No | `JsonSchema` | A JSON Schema the run's args are checked against before the script starts. A mismatch is BAD_ARGS. |
| `returns` | No | `JsonSchema` | A JSON Schema the return value is checked against. A mismatch is RESULT_INVALID. |
| `sources` | No | `"one" \| "many"` | "many" lets the run configure several sources. Default "one", and a run of several sources is then TOO_MANY_SOURCES. |
| `budget` | No | `{ statements?: number; rows?: number; seconds?: number; estimatedRows?: number; resultBytes?: number; artifactBytes?: number }` | Lowers the run's limits. It can never raise them. A spent limit ends the run with BUDGET_EXCEEDED. |
<!-- /nf:gen -->

`nf` reads `meta` as JSON. A `meta` that has no JSON form, such as a function, counts as missing.

### The global args

A script can read its arguments from the global `args` as well as from its default function's parameter, because both hold the same value: the arguments of the run, after `nf` has checked them against `meta.args` and, for a saved script, against its `@param` lines. A run without arguments has `args` set to `{}`. Read `args` inside the default function. The global exists while the module loads, but `nf run`, `nf check`, `nf scripts` and `nf scripts save` all read `meta` with `args` set to `{}`, so a `meta` cannot depend on the arguments it checks. Code at the top of the module that uses an argument fails while `meta` is read, and `nf scripts` lists such a script with an error. A saved script reads its values here, as [Saved scripts](#saved-scripts) describes.

## Script globals

Every global a script sees, and each member of its type, as [spec/script.d.ts](../spec/script.d.ts) declares them. `nf guide <global>`, such as `nf guide catalog.profile`, prints one of them in full, with its examples.

<!-- nf:gen script-globals -->
| Global | Signature | What it does |
|---|---|---|
| `sql` | `sql: SqlTag` | The sql tag of the run's default source: write a statement as sql`SELECT ...`, and await it to run it. |
| `sql.id` | `sql.id(...names: string[]): Fragment` | A name, always quoted, so that a keyword such as user or order stays a name. |
| `sql.limit` | `sql.limit(n: number): Fragment` | The engine's row-limit clause, such as LIMIT 5 or FETCH FIRST 5 ROWS ONLY, at the end of a statement. |
| `sql.bucket` | `sql.bucket(unit: "year" \| "month" \| "day", expr: Fragment \| Query<any>): Fragment` | A date as text: 'YYYY', 'YYYY-MM' or 'YYYY-MM-DD'. |
| `sql.decimal` | `sql.decimal(expr: Fragment \| Query<any>, scale: number): Fragment` | An exact decimal that arrives as a fixed-scale string on every engine. |
| `catalog` | `catalog: Catalog` | The catalog of the run's default source: its schemas, tables, columns, keys and accepted field notes, and search, sample and profile to find and look at tables. |
| `catalog.schemas` | `catalog.schemas(): Query<CatalogSchema>` | The schemas the reading identity can see; `default` marks the one an unqualified name resolves in. |
| `catalog.tables` | `catalog.tables(schema?: string): Query<CatalogTable>` | The tables and views of a schema (the default schema when left out), with the optimizer's row estimate. |
| `catalog.columns` | `catalog.columns(table: string): Query<CatalogColumn>` | The columns of a table, named "table" or "schema.table", with their types, nullability and primary key. |
| `catalog.keys` | `catalog.keys(table: string): Query<CatalogKey>` | The primary, foreign and unique keys of a table; a foreign key names the columns it references. |
| `catalog.notes` | `catalog.notes(table: string): Query<CatalogNote>` | The accepted field notes about a table and its columns, the table's own first. |
| `catalog.search` | `catalog.search(text: string): Query<CatalogSearchRow>` | Table names, column names and accepted field notes that contain `text`, compared without regard to case, on every source of the run, whichever source's catalog is asked. |
| `catalog.sample` | `catalog.sample<R = Row>(table: string, n?: number): Query<R>` | `SELECT *` from the table, n rows (10 when n is left out, at most 100), sent as a sql call with its own evidence entry, so the guard, the budgets and restricted columns apply to it. |
| `catalog.profile` | `catalog.profile(table: string): Query<ProfileRow>` | One row per column of the table, each measured by one statement that the runtime builds: its rows, its share of nulls, its distinct values, its smallest and largest values and its five most common values. |
| `notes` | `notes: Notes` | The run's field notes: guidance to check, never the answer. |
| `notes.propose` | `notes.propose(note: NoteProposal): Promise<{ id: string }>` | Write a note, or confirm one that says the same. |
| `notes.update` | `notes.update(id: string, note: { text: string; evidence: string[] }): Promise<{ id: string }>` | Rewrite a note that a run found wrong, keeping its id. |
| `notes.delete` | `notes.delete(id: string): Promise<{ id: string }>` | Delete a note that no longer holds. |
| `source` | `source(name: string): Source` | A configured source by its name in nf.yaml, with its own sql tag, catalog and notes. |
| `sources` | `sources: readonly Source[]` | Every source of the run, the default first. |
| `local` | `local: Workspace` | The run's workspace, an in-memory SQL engine. |
| `local.sql` | `local.sql: SqlTag` | The same tag, fragments, budgets and evidence as any source's. |
| `local.table` | `local.table(name: string, from: Query<any> \| readonly object[]): Promise<LoadedTable>` | Fill a new table. |
| `propose` | `propose(statement: Query<any>): Promise<Change>` | One INSERT, UPDATE or DELETE that starts with its verb, with no RETURNING clause: the runtime adds RETURNING <table>.* itself, naming the table by its alias when the statement gives it one, so that the change reports only the target table's rows, even for an UPDATE ... |
| `apply` | `apply(change: Change): Promise<Applied>` | Commit a proposed change in a run that holds its approved token. |
| `parallel` | `parallel<T extends readonly (() => unknown)[] \| []>(thunks: T): Promise<{ -readonly [K in keyof T]: T[K] extends () => infer R ? Awaited<R> \| null : never }>` | Run independent calls at once and wait for all of them. |
| `pipeline` | `pipeline<I, A>(items: readonly I[], s1: Stage<I, I, A>): Promise<(A \| null)[]>`<br>`pipeline<I, A, B>(items: readonly I[], s1: Stage<I, I, A>, s2: Stage<A, I, B>): Promise<(B \| null)[]>`<br>`pipeline<I, A, B, C>(items: readonly I[], s1: Stage<I, I, A>, s2: Stage<A, I, B>, s3: Stage<B, I, C>): Promise<(C \| null)[]>` | Send each item through up to three stages, each stage getting the previous stage's result and the item. |
| `phase` | `phase(title: string): void` | Start a phase: the calls that follow carry its title in the evidence and in progress, until the next phase. |
| `log` | `log(message: string): void` | Write a line to the progress a person sees on stderr. |
| `budget` | `budget: { /** Statements sent to sources and the workspace. */ readonly statements: Meter; /** Rows read by calls and loaded into the workspace. */ readonly rows: Meter; /** The seconds the run may take; only the total can be read. */ readonly seconds: SecondsMeter; }` | The run's limits and what is left of them: statements sent, rows read, and the seconds the run may take. |
| `budget.statements` | `budget.statements: Meter` | Statements sent to sources and the workspace. |
| `budget.rows` | `budget.rows: Meter` | Rows read by calls and loaded into the workspace. |
| `budget.seconds` | `budget.seconds: SecondsMeter` | The seconds the run may take; only the total can be read. |
| `tools` | `tools: { readonly [name: string]: (args?: Record<string, Bindable \| readonly boolean[]>) => ToolCall }` | The named tools of the run, by the names their Toolbox file gives them: tools.my_tool({ ... |
| `save` | `save(name: string, rows: readonly object[]): Promise<Artifact>` | Write rows to a file in the run folder in place of returning them. |
| `args` | `args: { readonly [name: string]: any }` | The run's arguments, after they were checked against meta.args and, for a saved script, against its @param lines. |
<!-- /nf:gen -->

## Saved scripts

A saved script is a file `<name>.ts` in the saved scripts folder, which is `.nf/scripts/` beside `nf.yaml` unless [Where nf keeps its data](#where-nf-keeps-its-data) names another. Its name may hold letters, digits, `_` and `-`, and starts with a letter, so that it is also a valid MCP tool name. The file is an ordinary script, with `meta` and a default function, whose text starts with a block comment. The comment's first line that does not start with `@` is the script's description, and each `@param` line declares one argument:

```ts
/**
 * Revenue by region and month for one year
 * @param year integer The year to report
 * @param region? string Only this region
 */
export const meta = { name: "revenue-by-region", description: "Revenue by region and month" };
export default async function () {
  const year = args.year;
  // ...
}
```

A `@param` line is `@param <name> <type> <description>`, where the description may be left out and a `?` after the name marks an argument the caller may leave out. The type is one of `string`, `integer`, `float`, `boolean`, `array` and `object`. A line with another type, a malformed `@param` line, or a name given twice makes the script fail with `BAD_SCRIPT`. `nf run --script` reads the comment before the run starts, so it prints that `BAD_SCRIPT` as a failure document rather than an envelope, as it does for a name with no saved script, which is `USAGE`.

When a run starts a saved script, `nf` checks its arguments against `meta.args` and then against the `@param` lines, which accept no argument they do not list. A mismatch ends the run with `BAD_ARGS` in its envelope before anything is sent. A saved script without `@param` lines is checked against `meta.args` alone, and `nf scripts` then gives `meta.args` as its `inputSchema`, and `meta.description` when the comment has no description.

`nf scripts save <name> --from-run <run id>` copies the `script.ts` of a run in the runs folder to `<name>.ts` in the saved scripts folder. When the script already starts with a block comment, such as the script of a run of a saved script, `nf` keeps that comment as the header and copies the script unchanged, because a second comment in front of it would hide its `@param` lines. Otherwise it writes the comment from the script's `meta`: `meta.description`, and one `@param` line for each property of `meta.args`, marked optional unless `meta.args.required` lists it. A property whose JSON Schema type is not one of `string`, `integer`, `number` (written as `float`), `boolean`, `array` and `object` cannot be written as a `@param` line, so the command stops with `USAGE` and saves nothing.

The functions behind these commands are in `src/scripts/`: `listSavedScripts(dir)` lists the scripts in the saved scripts folder `dir` with each one's `inputSchema`, a JSON Schema of its arguments, and `runSavedScript(dir, name, options)` runs one with the options `run()` takes. A name with no saved script, or a comment with a malformed `@param` line, makes `runSavedScript` reject with that error before the run starts, rather than resolve to an envelope.

## Trace tags

With `--sql-commenter`, or `traceTags: true` in `nf.yaml`, a run adds a comment in the [sqlcommenter](https://google.github.io/sqlcommenter/) format to each statement it sends to a source, so that a database administrator can tie a statement in the server's views and logs, such as PostgreSQL's `pg_stat_activity`, to the run and the evidence entry behind it:

```sql
SELECT region, SUM(amount) FROM orders GROUP BY region
/*nf_run='run_4f1c9a2b7d3e',nf_ref='q1'*/
```

`nf_run` is the run id and `nf_ref` is the call's evidence ref. Each value is URL-encoded and written in single quotes, with `'` and `*` encoded as well, so that a value can close neither its quotes nor the comment. The comment goes on a line of its own after the statement, so that a trailing `--` comment cannot swallow it, and before a trailing semicolon when the statement ends with one. `nf` adds it after the [guard of observe mode](#the-guard-of-observe-mode) has read the statement, to every `sql` call, `describe()` and `explain()`, to the `EXPLAIN` that `estimatedRows` runs, and to the write of `propose` and `apply`. The statements `nf` sends for its own work, such as savepoints and the read of an `UPDATE`'s rows by key, carry no tag. The evidence, the journal and the change token keep the statement as the script wrote it, so they are the same with tags on and off, and a change proposed without tags can be applied with them. When the engine rejects a tagged statement, `nf` takes the comment out of its error message and moves the error's `position` back to where it would be without the comment, so a failed call's evidence is the same too. A statement that ends inside a string, a quoted name or a `/*` comment that it never closes is sent without the tag, because the engine would read the tag as part of that text and report an error about text the script never wrote. Tags are off by default.

The keys come in the order the design gives, `nf_run` before `nf_ref`. The sqlcommenter specification sorts keys by name, which would put `nf_ref` first, but a sqlcommenter parser reads the pairs in any order.

## Budgets

| Key | Default | What it counts |
|---|---|---|
| `statements` | 200 | Every statement sent to a source: each `sql` and `catalog` call, each `describe()` and `explain()`, and the `EXPLAIN` that runs before each `sql` call when `estimatedRows` is set, so such a call costs 2. A named tool call costs 1 like a `sql` call, and the catalog reads that check its [template parameters](#mcp-toolbox-files) cost 1 each, once per run. `catalog.search` costs 1, however many tables it reads. `catalog.sample` costs 1, and `catalog.profile` 1 per column, plus 1 when the run looks the table up for the first time and no earlier search has read it. `propose` costs 1, except for an `UPDATE` that touches rows of a table with a primary key, which costs 2 + ⌈affected rows / 1000⌉ because it writes, reads the rows by key and writes again. `apply` costs the same as its `propose`, except when the `propose` warned that the `UPDATE` alters the primary key: `apply` then costs 1, because it does not read the rows by key. A call answered from the journal costs nothing |
| `rows` | 100000 | Rows read across the run by `sql` and `catalog` calls, `catalog.sample` and the statements of `catalog.profile` included, and rows that `local.table` copies into the [workspace](#workspace). A `sql` call holds the most rows it may return (its limit, or the rows left if fewer) while it runs, so calls running in parallel cannot read past the budget together. When the rows that other calls hold leave a call less than that, it waits for those calls to finish and checks again. A call stops with `BUDGET_EXCEEDED` only when the rows already read leave none, or when its statement has more rows than were left. Rows that `propose` and `apply` touch are not counted |
| `seconds` | 120 | Wall-clock time of the run. Reaching it cancels the statements in flight on the server. Each statement is given the time left as its deadline, and the source cancels a statement that reaches it. If a statement is still running a second after its deadline, `nf` asks the source to cancel that statement alone, by its evidence ref |
| `estimatedRows` | None | Refuses a `sql` call whose optimizer estimate is larger, before it runs |
| `resultBytes` | 1000000 | The size of the returned value as JSON |
| `artifactBytes` | 100000000 | Bytes that `save()` writes across the run. A save that would pass the budget writes nothing and ends the run |

The limits come from three places. `budget` in `nf.yaml` replaces the defaults. `--budget` sets a limit too, but where `nf.yaml` sets the same key the lower value applies. `meta.budget` can then only lower a limit.

A script reads three of the meters through the global `budget`. For `budget.statements` and `budget.rows`, the property `total` gives the limit, and the functions `spent()` and `remaining()` give what the run has spent so far and what is left. A call that the journal answers on `--resume` or `--replay` costs nothing, but these two functions count it at what it cost the run that journaled it, so that a script that reads its budget where no other call is in flight, such as after an awaited call or an awaited `parallel([...])`, sees what the original run saw and makes the same calls. A reading taken inside a `pipeline` stage or a function passed to `parallel` while other calls are still pending can differ, because the journal answers all of those calls at once, while in the original run each call counted only when its rows arrived. The envelope's `budget` and the checks against each limit count only what the run itself spent. `budget.seconds` gives only its `total`, because the time spent would be a clock: `budget.seconds.spent()` and `budget.seconds.remaining()` throw an error, as `Date.now()` does. A script cannot read the `estimatedRows`, `resultBytes` and `artifactBytes` limits. The envelope's `budget` reports every limit, the seconds spent included.

Each `sql` call returns at most 1000 rows unless it sets `.opts({ limit })`. A result cut by that limit has `truncated` set to `true`, and when the call or named tool call set no limit of its own, the envelope's `warnings` names it, says that a result built from it may be incomplete, and suggests aggregating in SQL, setting `.opts({ limit })` or loading the query with `local.table`, which is not cut. A result cut by the `rows` budget ends the run instead.

When a budget is spent, the error's `next` tells the agent to spend less, for example by aggregating in SQL or merging statements. It never tells the agent to raise a limit with `--budget`. If the question still needs more, it says to raise `meta.budget` when the script's own `meta.budget` set the limit, and otherwise to stop and tell the person which limit is too small and how much the question needs.

## The sandbox

| Limit | Value | When it is reached |
|---|---|---|
| Memory | 64 MB | `SCRIPT_MEMORY_LIMIT` |
| CPU | 2 seconds of script code between two awaited calls. This includes code that `nf` runs while it reads the script's values, such as getters, `toJSON` and `Proxy` traps, and code that runs while the module loads or while `nf` reads `meta` | `SCRIPT_CPU_LIMIT` |
| Stack | 64 KB, which allows roughly 340 nested calls of a simple function. A script that walks a deep tree or hierarchy by recursion can reach it, so such a walk should use a loop | `SCRIPT_STACK_LIMIT` |
| Clock and randomness | None. `Date.now()`, `Date()`, `new Date()` with no argument, `Math.random()`, `budget.seconds.spent()` and `budget.seconds.remaining()` throw. `new Date(value)` works | The call throws an `Error`, which ends the run with `SCRIPT_ERROR` unless the script catches it |
| Network, files, imports | None | |

A script's return value must have a JSON form. Inside objects and arrays, `nf` follows JSON's rules: a function or `undefined` is dropped from an object and becomes `null` in an array, and a date becomes an ISO string. A return value that has no JSON form at all, such as a cyclic object, a `BigInt`, a `toJSON` that throws, or a function, ends the run with `RESULT_INVALID` and exit 1. When `JSON.stringify` throws on the value, the message starts with `the return value has no JSON form:` and quotes the error. When it returns nothing, as it does for a function, the message names the kind of value, as in `the return value is a function, which has no JSON form`. Returning `undefined` gives a `result` of `null`.

## Values in rows

| Portable type | How a value arrives in a script |
|---|---|
| `integer` | A number up to 2^53 − 1, and a decimal string above that |
| `decimal` | A string with the column's scale, such as `"10.10"`, never a float |
| `float` | A number. `NaN`, `Infinity` and `-Infinity` arrive as the strings `"NaN"`, `"Infinity"` and `"-Infinity"` |
| `text` | A string |
| `boolean` | `true` or `false` |
| `date` | `"YYYY-MM-DD"`. A PostgreSQL `infinity`, `-infinity` or BC date arrives as PostgreSQL's own text |
| `timestamp` | An ISO 8601 string, with `Z` for `timestamptz`. A PostgreSQL `infinity`, `-infinity` or BC timestamp arrives as PostgreSQL's own text |
| `json` | The parsed value |
| `bytes` | A base64 string |
| `unknown` | Any other type. A PostgreSQL array arrives as a JSON array, nested for more dimensions, whose elements follow the rules above. An array of `box`, or of any other type whose array delimiter is not a comma, arrives instead as PostgreSQL's own array text, such as `"{(1,1),(0,0);(3,3),(2,2)}"` |

A connector built with the adapter kit gives a column the type its driver reports. When the driver reports none, the kit reads the type off the column's first value that is not `NULL`, and the column's `inferred` is `true`. A whole number read that way is an `integer` even in a float column, and a number the driver returns as a string is `text`, so a connector should report types whenever its driver can.

`NULL` arrives as `null`. A statement whose result has two columns with the same name, such as `SELECT 1, 2` or `SELECT a.id, b.id`, fails with `OTHER` and a message that asks for distinct aliases. Reading a column that a row does not have throws an error, which ends the run with `SCRIPT_UNKNOWN_COLUMN` unless the script catches it. Every `catalog.columns()` row has every key, and `scale` is `null` for a column with no declared scale.

### The comments nf types writes

`nf types` writes one interface per table or view of the schema into `tables.d.ts`, and the MCP server's `describe` tool returns the same text. Each interface's doc comment starts with the table's qualified name, its kind (`table` or `view`) and the optimizer's row estimate (`about 20000 rows`, or `row count unknown` when the catalog has none), then a line for the primary key and one for each foreign key, such as `Foreign key: customer_id -> public.customers.id`, and then each accepted field note about the whole table as `Note: <text>`. Each field's comment gives the column's native type, an arrow and how its value arrives in a script, as [Values in rows](#values-in-rows) lists it (`numeric(12,2) -> a decimal string such as "10.10"`), then `may be null` or `not null`, and `primary key` when it is one, followed by each accepted note about the column. A column that the source lists under `restricted` reads `restricted: arrives as a keyed token` in place of how its value arrives, and its field has the type `string`, because `nf` replaces its values with [tokens](#restricted-columns). For example:

```ts
/**
 * public.orders, table, about 20000 rows
 * Primary key: id
 * Foreign key: customer_id -> public.customers.id
 */
interface OrdersRow {
  /** integer -> a number, not null, primary key */
  id: number;
  /** numeric(12,2) -> a decimal string such as "10.10", may be null */
  total: string | null;
  /** character varying(80) -> restricted: arrives as a keyed token, not null */
  email: string;
}
```

Only accepted notes that are not stale appear, read from the notes folder of `nf.yaml`, and `nf` writes `*/` in a note as `*\/` so that the text cannot end the comment. A run configured by MCP Toolbox files alone has no notes folder, so its types carry no notes.

## SQL fragments

| Fragment | On PostgreSQL | On Db2 for i | In the canonical form |
|---|---|---|---|
| `sql.id("o", "order_date")` | `"o"."order_date"` | `"O"."ORDER_DATE"` | `{id ["o","order_date"]}` |
| `sql.limit(5)` | `LIMIT 5` | `FETCH FIRST 5 ROWS ONLY` | `{limit 5}` |
| `sql.bucket("month", expr)` | `to_char(expr, 'YYYY-MM')` | `VARCHAR_FORMAT(expr, 'YYYY-MM')` | `{bucket month expr}` |
| `sql.decimal(expr, 2)` | `CAST(expr AS DECIMAL(38, 2))` | `CAST(expr AS DECIMAL(38, 2))` | `{decimal expr 2}` |

`sql.id` quotes every name it is given. It first folds a plain name (letters, digits and `_`, not starting with a digit) the way the engine folds an unquoted name, which on PostgreSQL means lower case and on Db2 for i upper case, so `sql.id("Order")` writes `"order"` on PostgreSQL and `"ORDER"` on Db2 for i and keywords such as `user` and `order` are read as names. A name that is not plain is quoted exactly as given, so `sql.id("t.v")` is one name that contains a dot, and `sql.id("t", "v")` is a table and a column.

The canonical form is the statement with each fragment written as above and each parameter as `?`. It is the same on every engine, and the envelope shows it as `portable` when it differs from the statement sent. In its text, `nf` puts a backslash before each `\`, `{`, `}` and `?`, so a `jsonb` `?` operator appears as `\?`. Journal keys and change tokens are computed from the canonical form.

## Workspace

Every run has a workspace of its own, `local`, which is an in-memory DuckDB database. A script loads rows into it from one or more sources, joins them there with SQL, and returns only the result, so the rows never pass through the script or the model. The run opens the workspace on the first `local` call and deletes it when the run ends, so a run that never uses it never loads DuckDB.

In this script, customers come from a PostgreSQL source and revenue from a SQLite source. Neither query is awaited, so the rows go from each source straight to the workspace:

```ts
export const meta = { name: "revenue-by-region", description: "Revenue by region across two databases", sources: "many" } satisfies ScriptMeta;

export default async function () {
  const pg = source("pg"), lite = source("lite");

  const customers = pg.sql`
    SELECT c.id, c.name, r.name AS region
    FROM customers c JOIN regions r ON r.id = c.region_id`;
  const revenue = lite.sql`
    SELECT o.customer_id, ${lite.sql.decimal(lite.sql`SUM(l.amount)`, 2)} AS revenue
    FROM order_lines l JOIN orders o ON o.id = l.order_id
    GROUP BY 1`;

  // Neither query is awaited. The rows go from each source to the workspace.
  await parallel([
    () => local.table("customers", customers),
    () => local.table("revenue", revenue),
  ]);

  return local.sql`
    SELECT c.region, SUM(CAST(v.revenue AS DECIMAL(18, 2))) AS revenue
    FROM revenue v JOIN customers c ON c.id = v.customer_id
    GROUP BY 1 ORDER BY 1`;
}
```

| Call | What happens |
|---|---|
| `local.table(name, query)` with a query that was not awaited | `nf` runs the query on its own source and copies the rows into a new workspace table on the host side. The rows never enter the sandbox. The call returns `{ table, rows, columns, ref }`: the table's name, its row count, its columns with their portable and workspace types, and the ref of the load's evidence entry |
| `local.table(name, rows)` | `nf` loads an array of objects that the script already holds. When the rows are, unchanged, the result of a call, that call's columns give the workspace types; otherwise a column whose values are all whole numbers becomes `BIGINT`, and any other column `VARCHAR` |
| `local.table(name, local.sql\`...\`)` | `nf` makes a derived table from a workspace query. This is a load like any other |
| `local.sql` | The same tag as a source's `sql`, with the same fragments, budgets and evidence. Its evidence entries name the source `local` |

`local.table` takes a table name of letters, digits and `_` that starts with a letter or `_`, at most 63 characters long. It refuses a name the workspace already has, compared without regard to case, and rows that are, unchanged, the result of a call that was cut at its row limit, with `BAD_ARGS`, which ends the run. `nf` recognises such rows by comparing them with what each call returned, so a copy of a cut result is refused too, but rows the script took from a cut result and changed, or a part of it, are loaded as rows the script built. Two loads started at once with the same name are refused the same way. A load of a query has no row limit of its own: it may read every row the `rows` budget has left, and it stops with `BUDGET_EXCEEDED` instead of loading a cut result, so a workspace table always holds every row its query returned. Because each such load holds the rest of the budget while it runs, loads of queries that a script starts in parallel run one after another. A `.opts({ limit })` on a query passed to `local.table` does not apply to the load.

Each column gets its workspace type from the portable type of the column it came from:

| Portable type | Workspace type |
|---|---|
| `decimal` with a scale | `DECIMAL(38, scale)` |
| `integer` | `BIGINT` |
| `date` | `DATE` |
| `timestamp` | `TIMESTAMP`, in UTC. A value with an offset, such as `timestamptz`'s `Z`, is converted to UTC and loses the offset. A PostgreSQL timestamp before year 1, which ends in `BC`, keeps its era. One that also has an offset other than UTC stops the load with the engine's error |
| Anything else, a `decimal` without a scale included | `VARCHAR`. Cast it in SQL when you need another type, or use `sql.decimal` in the source query so that the column has a scale |

A [restricted column](#restricted-columns) reaches the workspace as tokens, whether a query or the rows of a call load it, and its workspace type is `VARCHAR` whatever its type on the source. Equal values get equal tokens on every source, so a join, a `GROUP BY` or a `count(DISTINCT ...)` on the tokens gives the answer it would give on the values. `nf` checks a load at the point where its rows enter the workspace, with the source and the statement of the call that returned them, and refuses it with `RESTRICTED` as it would refuse that statement.

Every row copied into the workspace counts against the `rows` budget, whether it came from a query or from the script. A load of a query is two evidence entries: one of kind `sql` on the query's source, as for any statement, and one of kind `load` on `local`, whose `table` names the workspace table and whose `from` gives the ref of the `sql` entry. A load of rows that the script holds is one `load` entry. `nf` compares those rows with what each call of the run returned, and when they equal a call's result, the entry's `from` gives that call's ref. When the script built the rows or changed any value of them, `from` is absent, and the entry says nothing about where the values came from.

`local.sql` is read-only in every mode, not only in `observe`. DuckDB's own parser classifies each statement, and `nf` runs it only when it is a single `SELECT`. It refuses any other statement, such as `CREATE`, `INSERT`, `UPDATE`, `SET`, `PRAGMA`, `ATTACH`, `COPY` or `INSTALL`, with `READ_ONLY` and exit 4. The [guard](#the-guard-of-observe-mode) also checks every `local.sql` statement in every mode, against the workspace card's lists of file-reading table functions, such as `read_csv` and `read_text`, and of statements that change the session or reach outside it. `propose` and `apply` refuse a workspace statement with `REFUSED`, because the workspace has no writer. The workspace reads no file, URL or extension; [docs/security.md](security.md#the-workspace) explains how.

In DuckDB, names compare without regard to case, quoted or not, and keep the case they were created with. A `DECIMAL` arrives as a string with its scale, a `BIGINT` or `HUGEINT` that does not fit a JavaScript number as a string, a `TIMESTAMP` with no zone and a `TIMESTAMP WITH TIME ZONE` in UTC with a `Z`. An infinite date or timestamp arrives as DuckDB's own text, `infinity` or `-infinity`. A list, struct, map, interval or time arrives in its JSON form, with the type `unknown`. A source query cannot be spliced into `local.sql`, and a workspace query cannot be spliced into a source's.

On `--replay`, `nf` answers workspace statements from the journal and never opens DuckDB. On `--resume`, `nf` answers the source queries of loads from the journal and loads their rows again, charging them to the `rows` budget as it loads them, and runs every `local.sql` statement again, because its answer depends on the tables of the resumed run.

## Propose and apply

| Rule | Detail |
|---|---|
| The statement | One `INSERT`, `UPDATE` or `DELETE` that starts with its verb, followed by its table as a plain or double-quoted name, such as `orders` or `public."Orders"`. `propose` refuses a table written in another form, such as `U&"..."` with Unicode escapes, and a statement that has its own `RETURNING` clause, because it adds one itself, and a statement with anything other than white space and comments after a semicolon. One trailing semicolon is allowed |
| What runs | The writer runs the statement in a transaction with `RETURNING <target>.*` added on a line of its own, and rolls the transaction back. `<target>` is the alias the statement gives its table, as in `UPDATE orders o` or `INSERT INTO orders AS o`, and otherwise the table name exactly as written, schema included, as in `RETURNING public.order_lines.*`. The change therefore reports only the target table's columns, even for an `UPDATE ... FROM` or a `DELETE ... USING` whose other table has columns of the same names. An `UPDATE` that touches rows of a table with a primary key runs twice in the transaction, so that `nf` can read its rows by key in between |
| What the token is bound to | Every token is bound to the statement, its parameters and the number of rows it touches, and an `INSERT` is bound to nothing more. A `DELETE` is also bound to the rows it removes. An `UPDATE` of a table with a primary key is also bound to its rows before and after the change, and `nf` finds the rows before the change by the key values the `UPDATE` leaves them with. An `UPDATE` that changes primary key values therefore cannot be bound to its own rows as they were. When some row it leaves has a key that no row held before, the token is bound only to the rows as the `UPDATE` leaves them, the change has no before sample, and the envelope carries a warning. When every key the `UPDATE` leaves was held by some row before the change, `nf` cannot tell that the keys changed, so it binds the token, with no warning, to the rows that held those keys before, which may be rows the `UPDATE` did not touch. An `UPDATE` that touches rows of a table with no primary key is bound only to the rows as it leaves them, and the envelope carries a warning |
| The sample | Up to three rows before and three after the change. `nf` sorts the rows of an `UPDATE` that is bound before and after the change by primary key, and leaves every other sample in the order the database returned it. An `INSERT` has no before sample and a `DELETE` has no after sample. An `UPDATE` that is bound only to the rows it leaves, because its table has no primary key or because the warning above reports that it changes key values, has no before sample either |
| Applying | `apply` stops with `APPROVAL_REQUIRED`, before it sends anything, when the change was not proposed earlier in the same run, when its token was not approved, when an earlier `apply()` of the same token in this run has started, whether that call is still running, committed or failed, or when the [ledger](#the-ledger-of-applied-tokens) shows that an earlier run applied the token or may have. An approval therefore applies a change once per run, even when the script starts two `apply()` calls at once, and a token whose apply failed cannot be tried again in the same run. Otherwise `apply` runs the change again in a transaction and commits it only when it touches the same number of rows and its rows match the proposal. If they differ, it rolls back and stops with `CHANGE_DRIFTED`, and the change's `applied` in the envelope stays `false` |

Because the token is bound to the rows, a `DELETE`, or an `UPDATE` that is bound to its rows before and after the change, cannot be applied again in a later run: the rows have changed, so the change gets a new token. An `UPDATE` that sets `now()`, a sequence value or another value that differs on each run never matches its proposal, and `apply` stops with `CHANGE_DRIFTED`. An `INSERT` is not bound to rows, so its token stays the same from run to run, and only the ledger keeps a later run from applying it again.

### The ledger of applied tokens

`nf` keeps a ledger of the tokens that runs applied in `ledger.jsonl`, in the runs directory, so that a token applies its change once across runs and not only within one run. When the runs directory is the default `.nf/runs` and `~/.nf/runs/ledger.jsonl` exists from an earlier version, a token that the default ledger does not list is decided by the old file, which `nf` reads and never writes, as [Where nf keeps its data](#where-nf-keeps-its-data) explains. A run with `--no-journal` has no runs directory, so it neither reads nor writes the ledger.

Each `apply()` appends one JSON line before its transaction starts, with the token, the run id, the source, the state `applying` and the time (`at`). When the transaction ends it appends a second line, with the state `applied` after the commit or `rolled_back` after a rollback. The latest line of a token decides what a later `apply()` of it does:

| Latest line | What `apply()` does |
|---|---|
| None | Applies the change |
| `applied` | Stops with `APPROVAL_REQUIRED` and the message `change <token> was already applied in run <id>` |
| `rolled_back` | Applies the change, because the earlier attempt changed nothing. This covers a change that drifted, a statement that failed and a writer that could not sign on |
| `applying` | Stops with `APPROVAL_REQUIRED`, because the earlier run may have committed the change |

An `applying` line with no line after it means that the run stopped between the two writes, or that the commit itself failed so that its outcome is unknown, in which case the envelope carries a warning. The change may have committed, so the token stays refused. To allow it again, check whether the change is in the database, and if it is not, delete that token's lines from `ledger.jsonl` or add a line with the state `rolled_back`. A line that is not JSON, or that has no token or state, stops every `apply()` with `APPROVAL_REQUIRED` until the file is fixed. A replay sends nothing, so it neither reads nor writes the ledger.

## Catalog content

Besides the structure calls (`catalog.schemas`, `tables`, `columns` and `keys`) and `catalog.notes`, a script can ask the catalog three questions about what a database holds. Each is on the global `catalog`, for the default source, and on `source(name).catalog`.

| Call | What it returns |
|---|---|
| `catalog.search(text)` | The tables, columns and accepted [field notes](#field-notes) whose name or text contains `text`, compared without regard to case, on every source of the run |
| `catalog.sample(table, n)` | The first `n` rows of the table, from 1 to 100, or 10 when `n` is left out |
| `catalog.profile(table)` | One row per column of the table, with its row count, share of nulls, distinct values, smallest and largest values, and five most common values |

A sample and a profile name the table as `catalog.columns` takes it, and `nf` looks the name up in the source's catalog first. It then writes the table's and the columns' names into the statement as quoted identifiers, exactly as the catalog stores them, so the text a script passes never becomes part of a statement. A name the catalog does not know stops the run with `BAD_ARGS`, and so do search text that is missing, blank or not a string, and a sample size outside 1 to 100. The workspace has no catalog content.

### Search

`catalog.search(text)` returns rows of `source`, `kind`, `schema`, `table`, `column` and `text`. `kind` is `table`, `column` or `note`, `column` is `null` for a table and for a note about a whole table, and `text` is what matched: the table's name, the column's name or the note's text. It looks at the tables and views of each source's default schema, and at each source's accepted notes, which it checks for staleness first as `catalog.notes` does. The run's workspace is never searched. It returns at most 50 rows, all the tables first, then the columns, then the notes, each in the order of the run's sources and then of the catalog. When there are more, the result is cut at 50 and `truncated` is `true`, and the run goes on.

A search is one evidence entry of kind `catalog`, on the source whose `catalog` the script asked, with the statement `catalog.search("text")`, and its rows count against the `rows` budget like the rows of the structure calls. It costs one statement of the budget, like the other `catalog` calls. To answer it, `nf` reads the catalog: the tables of each source, and the columns of one table after another until it has more than 50 rows. Those reads cost no statement, so a search finishes on a schema with hundreds of tables, but each one counts against the time budget, and on a source with many tables a search that finds few matches reads every table's columns. `nf` keeps what it read for the rest of the run, so a second search does not read the same catalog again, and neither does a sample or profile after it, whether it names the table with its schema, as `public.orders`, or without it, as `orders`. A name without its schema shares the search's read only when it is written exactly as the catalog stores it, so on Db2 for i, which stores `ORDERS`, a sample of `orders` reads the table's columns once more. `--resume` searches afresh, as it reads notes afresh, and `--replay` answers from the journal.

### Sample

`catalog.sample(table, n)` sends `SELECT * FROM <table>` with the source's row-limit form, such as `LIMIT 10` or `FETCH FIRST 10 ROWS ONLY`. It runs as a `sql` call: it has one evidence entry of kind `sql`, labelled `catalog.sample("table", n)`, and the [guard](#the-guard-of-observe-mode), the budgets, the journal, [trace tags](#trace-tags) and [restricted columns](#restricted-columns) apply to it as to any statement, so a restricted column's values arrive as tokens. The script gets the rows as it gets a `sql` call's. Its rows count against the `rows` budget, and the run stops with `BUDGET_EXCEEDED` when they do not fit. Looking the table up costs one statement the first time the run names it, unless an earlier search already read the table's columns.

### Profile

`catalog.profile(table)` sends one statement per column, which `nf` builds in portable SQL that runs on PostgreSQL, on Db2 for i and in DuckDB: counts over the whole table, joined to the column's five most common values. It returns one row per column, in the catalog's order:

| Field | What it holds |
|---|---|
| `ref` | The evidence ref of the column's statement, which `notes.propose` can name as evidence |
| `column`, `type`, `nativeType` | The column, as the catalog describes it |
| `rows` | The table's rows |
| `nullShare` | The share of rows whose value is `NULL`, from 0 to 1, or `null` when the table has no rows |
| `distinct` | The distinct values that are not `NULL` |
| `min`, `max` | The smallest and largest values |
| `top` | Up to five `{ value, count }` pairs, most common first. `NULL` counts as a value here |
| `restricted` | `true` for a restricted column |
| `error` | The error code when the column's statement failed on the database, and otherwise `null` |

Some columns get fewer measures. A [restricted column](#restricted-columns) gets only its rows, its share of nulls and its distinct count, so that no value and no token leaves it. A column of the portable type `json`, `bytes` or `unknown`, or whose native type is a large object or XML, gets only its rows and nulls, because engines cannot compare such values. Only numbers, dates, timestamps and character strings get a smallest and largest value, because not every engine has `MIN` and `MAX` for other types; PostgreSQL has them neither for a boolean nor for a `uuid`, which still get their distinct count and most common values. A measure that a column does not get is `null`, or an empty `top`.

Every column's statement is an evidence entry of kind `sql`, sent through the same path as a script's statement, and every row it returns counts against the `rows` budget, up to five per column. The profile itself is one more entry, of kind `catalog`, with the statement `catalog.profile("table")`, whose rows are the column profiles. Its rows count nothing more, because the statements' rows already did. A column whose statement fails on the database keeps its error code and the run goes on, with a warning, while a spent budget or a refusal ends the run. `nf` keeps a profile for the rest of the run, so profiling the same table again returns the first profile, sends nothing and adds no entry. Profiles are not kept across runs.

## Field notes

A field note records something a run learned about one table or column of a source, such as what a status code means or how to filter on it, together with the evidence behind it. Notes are the agent's working memory about a database: a script writes, updates and deletes them, and later runs read the accepted ones through `catalog.notes` and `catalog.search`. A note is guidance that a later run checks against the data, not ground truth. Each source sets how its notes are accepted, with `notes.accept` in `nf.yaml`:

| `notes.accept` | What happens to a note a run writes |
|---|---|
| `auto`, the default | `nf` accepts it on the run's behalf when the run returns, with `accepted_by` set to `auto:<run id>` and `accepted_at` to the time it wrote the file, so the next run sees it at once |
| `manual` | `nf` writes it with the status `proposed`, and no run sees it until a person accepts it with `nf notes accept`, as before notes were accepted automatically |

```yaml
sources:
  shop:
    type: postgres
    # ...
    notes:
      accept: manual
```

A person reads the files, edits a note's `text`, deletes a file, accepts a note with `nf notes accept`, which makes it the person's, or rejects one with `nf notes reject`, so that no run writes it again. A run never updates or deletes a note that a person accepted or rejected, whatever the source's setting.

### Writing a note

A script writes a note with `notes.propose()` for the default source, or with `source(name).notes.propose()` for another one:

```ts
const kinds = await sql`SELECT status, COUNT(*) AS n FROM orders GROUP BY status`;
const { id } = await notes.propose({
  table: "orders",
  column: "status",
  text: "returned means the customer sent the order back",
  evidence: [kinds.ref],
});
```

`table` names the table as `catalog.columns` takes it, `column` is present only for a note about one column, `text` holds at most 2000 characters, and `evidence` lists the refs of this run's evidence entries whose results support the note. Each of those calls must have returned its result before the proposal, so a call that failed, or one the script has not yet awaited, cannot be evidence. The call has no evidence entry, but `nf` reads the table's columns to learn the note's subject, and that read counts one statement against the `statements` budget, so the budget also limits how many notes a run can write. Together with the limit on the text, it bounds how much a run can write to the notes folder. A replay reads nothing and counts nothing.

A call of a [named tool](#mcp-toolbox-files) runs on the tool's source, so it can be evidence for a note about that source. A [workspace](#workspace) load runs on `local`, whose tables last only for the run, so it cannot be evidence; name the `sql` entry on the source whose rows filled the table instead.

`nf` ends the run with `BAD_ARGS` when an evidence ref names no entry of this run, names an entry on another source than the note's, names a call that failed or has not finished, or appears twice, when the evidence list is empty, when the table or the column is not in the source's catalog, and when the text is empty or longer than 2000 characters. The run ends even when the script catches the exception. A run with no notes folder, which only happens when `run()` is called as a library without one, stops every notes call with `REFUSED`.

### Updating and deleting a note

When a run finds that a note is wrong or out of date, it rewrites the note with `notes.update(id, { text, evidence })`, and when a note no longer holds at all, it removes it with `notes.delete(id)`. The id comes from `catalog.notes`, or from what `notes.propose` returned earlier in the run.

```ts
const about = await catalog.notes("orders");
const status = about.find((n) => n.column === "status")!;
await notes.update(status.id, { text: "status is open, shipped or returned, in lower case", evidence: [kinds.ref] });
```

An update keeps the note's id, source, table and column, and writes the new text and evidence, the updating run as `run`, the digest of the subject's current columns, and, under `auto`, a new `accepted_at`. A note's `run` therefore always names the latest run that confirmed it, and `accepted_at` says how recently that was. Updating a stale note confirms it on the columns the table has now. Under `manual`, an update is written as `proposed`, for a person to accept again. The text and evidence are checked as a proposal's are, and the update reads the table's columns, which counts one statement; a table or column that the catalog no longer has ends the run with `BAD_ARGS`, because such a note can only be deleted. A delete reads nothing and removes the note's file when the run returns. There is no status for a removed note: if the notes folder is committed, git keeps its history, and the journal of the run that deleted it, when the run keeps one, holds the note as it was.

Both calls end the run with `BAD_ARGS` for an id that is not of the form `note_` and 16 hexadecimal digits, or that names no note of the source, and with `REFUSED` for a note that a person accepted, whose `accepted_by` does not start with `auto:`, or that a person rejected. `nf notes accept` refuses a `--by` that starts with `auto:`, so a person's name can never mark a note as the agent's.

### When the run returns

`nf` changes the notes folder only when a run returns, so a run that fails changes nothing, deletes included, and a resumed or repeated run makes its changes again. It applies the run's changes in the order the script made them, the last change to a note replacing the earlier ones, so a note proposed and deleted in the same run is never written. Before it writes each change, it reads the note's file again, because a person may have accepted, rejected, edited or deleted the note while the run ran.

A note's id is a digest of its source, subject, text and columns, so proposing a note that already exists finds its file:

- Under `auto`, a proposal that says the same text about the same table or column as an existing note goes to that note's file, even when an update has since changed the note's text and so its id no longer matches the digest. A note that nobody has accepted, or that `nf` accepted on a run's behalf, is written again as accepted by this run, which confirms it. A note that a person accepted is kept as it is, stale or not. A stale note that a person accepted gives a proposal no id, so a proposal of its text is a note of its own beside it, and no run can rewrite, accept or delete the person's note. A note that a person rejected is kept, and so is any note with the same subject and text that a person rejected, even after the columns change, so no run writes a rejected note again. A proposal whose id is held by a note that now says something else, or by a stale note that a person accepted, gets an id of its own, made from the same digest and a counter, so proposing it again in a later run finds it.
- Under `manual`, a proposal keeps an existing proposed, accepted or rejected note with its id, and whatever a person decided about it. A stale note with the same id is the exception: the new proposal replaces it, as the [staleness](#staleness) section explains. When an update has left a note with the proposal's id saying something else, the proposal gets an id of its own, as under `auto`. A rejected note is matched by id only, as before: a proposal of its text after its columns change has a new id and waits as `proposed` beside it, and no run sees it until a person accepts it.

The envelope's `notes` lists the ids of the notes the run wrote, proposed or updated, and of the existing notes it kept, and a warning names each kept note and its status. An update that a person's decision stopped while the run ran is left out of `notes`, with a warning that says why, and so is a note that could not be written, for example because a file that is not a valid note sits at its path; the run's other changes are written as usual. A deleted note is not listed. A replay changes no notes; it takes the ids from the journal of the run it replays.

### Reading notes

`catalog.notes(table)` returns the accepted notes about a table and its columns, the table's own notes first, as rows of `id`, `schema`, `table`, `column` (`null` for a note about the whole table), `text`, `accepted_by` and `accepted_at`. `accepted_by` is a person's name, or `auto:<run id>` for a note that `nf` accepted when that run wrote it. Like the other catalog calls it is an evidence entry of kind `catalog`, it counts one statement, and its rows count against the `rows` budget. A table the catalog does not know has no notes. A note that is proposed, rejected or stale is never returned. `--resume` reads notes afresh instead of answering `catalog.notes` from the journal, because a note accepted when the earlier run read it may since have been changed, rejected or gone stale.

### Notes in observe mode

Every mode allows `notes.propose`, `notes.update` and `notes.delete`, `observe` included, as it allowed `notes.propose` before notes were accepted automatically. These calls write only the notes folder, never a database, and `observe` is about the database. Under `auto`, what a run writes reaches later runs at once, so a team that wants a person to check every note before any run sees it sets `notes.accept: manual` on the source. [docs/security.md](security.md) explains the trade-off.

### The files

Each note is one JSON file at `<source>/<id>.json` in the notes folder, which is `.nf/notes/` beside `nf.yaml` unless `--notes-dir`, `NF_NOTES_DIR` or the `notes` field of `nf.yaml` names another, as [Where nf keeps its data](#where-nf-keeps-its-data) describes. Each file is valid against [spec/note.schema.json](../spec/note.schema.json), and the notes folder is committed, so that notes are reviewed and versioned like code. A note's status is a field of its file, so proposed and rejected notes are committed with the accepted ones, and a pull request shows what runs wrote. A file that is not valid against the schema, or that does not sit at the path its own source and id give, is never served, a run that reads its source's notes carries a warning about it, and `nf notes list` and `nf notes check` list it under `invalid`. `nf notes list` shows each note's `accepted_by`, so it tells a note a person accepted from one that `nf` accepted on a run's behalf.

### Staleness

A note keeps `columns_digest`, a digest of its subject's rows from `catalog.columns` when it was written: every column of the table for a table note, and only that column's row for a column note. Whenever a run or an `nf notes` command reads a note, it computes the digest of the subject's current columns, and a note whose digest differs is stale at once. The reader that finds it writes the status `stale` to the file. Adding a column to a table therefore makes the table's notes stale but leaves the notes about its other columns as they are, and changing or dropping a column makes the notes about that column stale too.

Only proposed and accepted notes go stale, because a rejected note keeps the decision a person made. A stale note keeps its `accepted_by`, so a stale note that a person accepted is still the person's. A stale note stays stale even if its columns change back, and `nf notes accept` refuses it, because what it says was checked against columns that no longer exist. Under `auto`, a run brings a stale note back by updating it, or by proposing the same text again, which confirms it on the current columns, unless a person accepted the note: no run changes a person's stale note, so a proposal of its text becomes a note of its own beside it. Under `manual`, a run must propose it again: when the columns are still different, the new proposal gets a new id and sits beside the stale note, and when the columns have changed back to the ones the stale note was checked against, the proposal gets the stale note's id, and `nf` writes it over the stale note with the status `proposed`, the new run and the new evidence, so that a person can review and accept it again. `nf notes reject` works on a note of any status. `nf notes list` and `nf notes check` connect to every source in `nf.yaml` that has proposed or accepted notes, and list a source that `nf.yaml` does not name under `unchecked`, leaving its notes as they are. `nf notes accept` connects to the note's source, and `nf notes reject` connects to nothing.

## The guard of observe mode

In `observe` mode, `nf` reads the text of each `sql` statement before it sends it, and refuses a statement that calls a routine on the source's list of routines with side effects, or that is a statement on its list of session statements. The refusal ends the run with `READ_ONLY` and exit 4, and the statement's evidence entry records the refusal with no rows, because nothing was sent. The statements of `catalog.sample` and `catalog.profile` are checked as `sql` statements are. `describe()`, `explain()`, the other `catalog` calls and runs in `propose` or `apply` mode are not checked, except that a `local.sql` statement is checked in every mode, against the lists of the [workspace](#workspace)'s card.

`nf` skips string literals, quoted names, comments and dollar-quoted strings while it reads, so a routine's name in a string such as `'pg_advisory_lock(1)'` is not refused. A call counts with or without a schema, with white space or comments before its parenthesis, and in any case of letters, because PostgreSQL folds an unquoted name to lower case. A listed name after a dot counts too, with or without a parenthesis, because PostgreSQL reads `(777::bigint).pg_advisory_lock` as the call `pg_advisory_lock(777::bigint)`; this also refuses a column or table that happens to share a listed routine's name, such as `t.dblink`. `nf` treats only the white space characters that PostgreSQL treats as white space (space, tab, line feed, carriage return, form feed and vertical tab) as white space, and reads any other character above code point 127, such as a non-breaking space, as part of a name, as PostgreSQL does. A quoted name counts only when it matches exactly, as in `"pg_advisory_lock"(1)`. The values of parameters are never read, because they cannot call anything.

On PostgreSQL the list holds the routines whose effect outlives the read-only transaction that is rolled back after each statement, and the routines that run SQL text given to them as a string, which `nf` does not read:

| Kind | Routines |
|---|---|
| Reach another server | `dblink`, `dblink_exec`, `dblink_connect`, `dblink_connect_u` |
| Run SQL text | `query_to_xml`, `query_to_xmlschema`, `query_to_xml_and_xmlschema`, `ts_stat`, `ts_rewrite`, `crosstab`, `crosstab2`, `crosstab3`, `crosstab4`, `connectby` |
| Signal another session or the server | `pg_terminate_backend`, `pg_cancel_backend`, `pg_reload_conf`, `pg_rotate_logfile`, `pg_log_backend_memory_contexts` |
| Take a lock that outlives the transaction | `pg_advisory_lock`, `pg_advisory_lock_shared`, `pg_try_advisory_lock`, `pg_try_advisory_lock_shared` |
| Write a file on the server | `lo_export` |
| Write-ahead log, backups, recovery and replication | `pg_switch_wal`, `pg_create_restore_point`, `pg_backup_start`, `pg_backup_stop`, `pg_promote`, `pg_wal_replay_pause`, `pg_wal_replay_resume`, `pg_logical_emit_message`, `pg_create_physical_replication_slot`, `pg_create_logical_replication_slot`, `pg_drop_replication_slot`, `pg_copy_physical_replication_slot`, `pg_copy_logical_replication_slot`, `pg_replication_slot_advance`, `pg_logical_slot_get_changes`, `pg_logical_slot_get_binary_changes`, `pg_replication_origin_advance` |
| Reset statistics that other sessions read | `pg_stat_reset`, `pg_stat_reset_shared`, `pg_stat_reset_single_table_counters`, `pg_stat_reset_single_function_counters`, `pg_stat_reset_slru`, `pg_stat_reset_replication_slot`, `pg_stat_reset_subscription_stats` |
| Change an index outside the transaction | `brin_summarize_new_values`, `brin_summarize_range`, `brin_desummarize_range`, `gin_clean_pending_list` |

The list of session statements on PostgreSQL holds only `DO`, because a `DO` block's body is a string that `nf` does not read, so a listed routine could run inside it. A `SET` statement needs no refusal, because the rollback after each statement undoes the setting it changes. The source's card, which `nf catalog` prints, carries both lists as `guard.sideEffectRoutines` and `guard.sessionStatements`.

A database can hold functions and views of its own that call these routines, and PostgreSQL lets every role execute a new function unless its owner revokes the right. This check is best-effort and narrows that gap without closing it; the reading identity's grants are what guarantee read-only access. When it signs on, the PostgreSQL adapter therefore reads the functions that the reading identity may execute and the views that it may select, outside the system schemas. It marks a function that calls a listed routine, calls a marked function or reads a marked view, runs dynamic SQL with `EXECUTE` in a procedural language, or is written in an untrusted language or in C outside an extension, and a view whose definition calls a listed routine or a marked function or reads a marked view. It refuses, with `READ_ONLY` and in every mode, a statement that calls a marked function or names a marked view, on the reading identity and on the writing one, because a read in `propose` or `apply` mode and a proposed write run in a transaction that is rolled back too. It reads names as PostgreSQL resolves them, so `U&"region\005flock"` counts as `region_lock`. A function counts before a parenthesis, and after a dot when it can take one argument, because PostgreSQL reads `(42).f` as `f(42)` when no column is named `f`; a column with the name of a marked one-argument function is therefore refused when it is written after a table's name or alias. The card's notes name the first 20 marked functions and views and say why, and count the rest; a refusal always names the object and why. A routine reached in another way, such as through a trigger, an operator, a rule or a column default, is not found; [docs/security.md](security.md) explains what guards those.

On PostgreSQL, `COPY ... TO STDOUT` and `COPY ... FROM STDIN` are refused before they are sent, with `OTHER`, because their data does not arrive as rows. Read the rows with `SELECT` instead.

A `mapepire` source with `engine: postgresql` has the same two lists as a `postgres` source. Because pgjdbc reads dollar-quoted strings differently from `nf`, that source also refuses, with `SYNTAX`, a statement whose meaning depends on dollar quoting.

Every `mapepire` source refuses, with `SYNTAX` and in every mode, a JDBC escape clause such as `{call X}`, `{? = call F()}` or `{fn UCASE(x)}`. The JDBC driver rewrites an escape before the engine sees the statement, so `{call X}` would reach the engine as a `CALL` that `nf` did not see. A brace inside a string literal, a quoted name or a comment is not an escape and is allowed.

On Db2 for i the list of session statements holds only `SET`, because a `SET` statement can change a special register such as `CURRENT SCHEMA`, which the rollback after each statement does not undo, and the list of routines is empty. The user profile is the command surface: a `CALL` of any procedure, `QSYS2.QCMDEXC` with any CL command, and every system routine run whenever the profile's authority allows them, as [docs/security.md](security.md#db2-for-i) explains. A Db2 for i source refuses `SET` itself, with `READ_ONLY`, in every mode and also in `describe()` and `explain()`, and the refusal ends the run with exit 4, as the guard's does. It also refuses, with `SYNTAX`, a statement that does not start with a word after any opening parentheses, such as `? = CALL F()`, because the guard reads only the leading words.

The system routines in `QSYS2`, `SYSTOOLS`, `SYSPROC` and `QSYS` whose effect outlives the statement are listed below by what they do, as candidates for a source's [block list](#block-lists). Each name was checked against `QSYS2.SYSROUTINES` on IBM i 7.4. A block list matches each name in any schema, and in any case of letters because Db2 for i folds an unquoted name to upper case:

| Kind | Routines |
|---|---|
| Run a CL command | `QCMDEXC` |
| Messages, data queues, user indexes, user spaces and MQ | `SEND_MESSAGE`, `SEND_DATA_QUEUE`, `SEND_DATA_QUEUE_BINARY`, `SEND_DATA_QUEUE_UTF8`, `RECEIVE_DATA_QUEUE`, `CLEAR_DATA_QUEUE`, `ADD_USER_INDEX_ENTRY`, `ADD_USER_INDEX_ENTRY_BINARY`, `REMOVE_USER_INDEX_ENTRY`, `REMOVE_USER_INDEX_ENTRY_BINARY`, `CREATE_USER_INDEX`, `CREATE_USER_SPACE`, `CHANGE_USER_SPACE`, `CHANGE_USER_SPACE_BINARY`, `CHANGE_USER_SPACE_ATTRIBUTES`, `MQSEND`, `MQRECEIVE`, `MQRECEIVECLOB`, `MQRECEIVEALL`, `MQRECEIVEALLCLOB` |
| Write, rename or remove files in the IFS | `IFS_WRITE`, `IFS_WRITE_BINARY`, `IFS_WRITE_UTF8`, `IFS_RENAME`, `IFS_UNLINK`, `QTEMP_TO_IFS`, `GENERATE_PDF`, `GENERATE_SPREADSHEET` |
| Reach another server or send mail | `HTTP_GET`, `HTTP_GET_BLOB`, `HTTP_GET_VERBOSE`, `HTTP_GET_BLOB_VERBOSE`, `HTTP_POST`, `HTTP_POST_BLOB`, `HTTP_POST_VERBOSE`, `HTTP_POST_BLOB_VERBOSE`, `HTTP_PUT`, `HTTP_PUT_BLOB`, `HTTP_PUT_VERBOSE`, `HTTP_PUT_BLOB_VERBOSE`, `HTTP_PATCH`, `HTTP_PATCH_BLOB`, `HTTP_PATCH_VERBOSE`, `HTTP_PATCH_BLOB_VERBOSE`, `HTTP_DELETE`, `HTTP_DELETE_BLOB`, `HTTP_DELETE_VERBOSE`, `HTTP_DELETE_BLOB_VERBOSE`, `HTTPGETCLOB`, `HTTPGETBLOB`, `HTTPGETCLOBVERBOSE`, `HTTPGETBLOBVERBOSE`, `HTTPPOSTCLOB`, `HTTPPOSTBLOB`, `HTTPPOSTCLOBVERBOSE`, `HTTPPOSTBLOBVERBOSE`, `HTTPPUTCLOB`, `HTTPPUTBLOB`, `HTTPPUTCLOBVERBOSE`, `HTTPPUTBLOBVERBOSE`, `HTTPDELETECLOB`, `HTTPDELETEBLOB`, `HTTPDELETECLOBVERBOSE`, `HTTPDELETEBLOBVERBOSE`, `HTTPCLOB`, `HTTPBLOB`, `HTTPCLOBVERBOSE`, `HTTPBLOBVERBOSE`, `HTTPHEAD`, `SEND_EMAIL` |
| End jobs, threads or statements | `CANCEL_SQL`, `FIND_AND_CANCEL_QSQSRVR_SQL`, `END_IDLE_SQE_THREADS`, `END_JOBS` |
| Change profiles, validation lists or environment variables, or reply to messages | `CHANGE_USER_PROFILE`, `CHANGE_USRPRF`, `ADD_VALIDATION_LIST_ENTRY`, `CHANGE_VALIDATION_LIST_ENTRY`, `REMOVE_VALIDATION_LIST_ENTRY`, `PUTENV`, `REPLY_INQUIRY_MESSAGES`, `INQUIRY_RESPONDER`, `SWAP_DYNUSRPRF`, `WLM_SET_CLIENT_INFO` |
| The plan cache, database monitors and query options | `CHANGE_PLAN_CACHE_SIZE`, `CLEAR_PLAN_CACHE`, `DUMP_PLAN_CACHE`, `DUMP_PLAN_CACHE_PROPERTIES`, `DUMP_PLAN_CACHE_TOPN`, `DUMP_SNAP_SHOT_PROPERTIES`, `DUMP_SQL_CURSORS`, `START_PLAN_CACHE_EVENT_MONITOR`, `END_PLAN_CACHE_EVENT_MONITOR`, `END_ALL_PLAN_CACHE_EVENT_MONITORS`, `MODIFY_PLAN_CACHE`, `MODIFY_PLAN_CACHE_PROPERTIES`, `IMPORT_PC_EVENT_MONITOR`, `IMPORT_PC_SNAPSHOT`, `REMOVE_PC_EVENT_MONITOR`, `REMOVE_PC_SNAPSHOT`, `REMOVE_PERFORMANCE_MONITOR`, `OVERRIDE_QAQQINI`, `OVERRIDE_TABLE`, `ADD_QUERY_THRESHOLD`, `REMOVE_QUERY_THRESHOLD` |
| Create, change or remove database objects, statistics, journal receivers or spooled files | `GENERATE_SQL`, `GENERATE_SQL_OBJECTS`, `EXTRACT_STATEMENTS`, `CREATE_SQL_SAMPLE`, `CREATE_XML_SAMPLE`, `CREATE_SAMPLE_DB`, `HARVEST_INDEX_ADVICE`, `ACT_ON_INDEX_ADVICE`, `REMOVE_INDEXES`, `RESET_TABLE_INDEX_STATISTICS`, `RESTART_IDENTITY`, `RESET_ENVIRONMENTAL_LIMITS`, `SET_COLUMN_ATTRIBUTE`, `DELETE_OLD_JOURNAL_RECEIVERS`, `DELETE_OLD_SPOOLED_FILES`, `CLEANUP_RECEIVERS`, `ADD_TRACKED_JOB_QUEUE`, `REMOVE_TRACKED_JOB_QUEUE`, `CLEAR_TRACKED_JOB_INFO` |
| The system's configuration, devices and auditing | `SET_SERVER_SBS_ROUTING`, `SET_PASE_SHELL_INFO`, `SET_JVM`, `CHANGE_SERVICE_TOOLS_SERVER`, `ADD_TIME_SERVER`, `REMOVE_TIME_SERVER`, `UNLOCK_DEVICE`, `FACTORY_RESET_DEVICE`, `CHANGE_IOP`, `CHANGE_DISK_PATHS`, `ADD_ISCSI_TARGET`, `CHANGE_ISCSI_TARGET`, `REMOVE_ISCSI_TARGET`, `CREATE_LOCKING_POLICY`, `DELETE_LOCKING_POLICY`, `ADD_DEVICE_LOCKING_POLICY`, `CHANGE_DEVICE_LOCKING_POLICY`, `REMOVE_DEVICE_LOCKING_POLICY`, `SYSAUDIT_START`, `SYSAUDIT_START_BATCH`, `SYSAUDIT_END` |

## Block lists

A source's `block` in `nf.yaml` lists statements and routines that every run refuses on that source, in every mode, on top of the card's guard:

```yaml
sources:
  ibmi:
    type: mapepire
    engine: db2i
    # ...
    block:
      statements: [CALL]
      routines: [qsys2.qcmdexc, systools.http_post]
```

`nf` checks every statement the script sends on the source against the list before it sends it, `describe()`, `explain()` and the statement given to `propose` included. It reads the statement as the [guard](#the-guard-of-observe-mode) does, skipping string literals and comments. A statement entry, such as `CALL` or `SET PATH`, matches a statement that begins with those words. A routine entry matches a call of that routine by the routine's own name, in any schema, whether the entry names a schema or not, so `qsys2.qcmdexc` refuses `CALL QCMDEXC(...)` and `QSYS.QCMDEXC` too; a block list refuses more rather than less. The target of a `CALL` counts as a call with or without parentheses, so `mylib.cleanup` refuses `CALL MYLIB.CLEANUP`. A quoted name matches only when it is exactly the name as the engine folds it. A match ends the run with `READ_ONLY` and exit 4, names the entry and the source, and sends nothing; its `next` tells the agent to stop and tell the person. `nf` keeps statements in upper case and routines in lower case, and uses both lists exactly as written, without filling in variables. `nf sources` prints each source's `block`.

A block list reads only the statement the script sent. It cannot see a routine that a view, a trigger, a user function or a called program runs, nor which CL command `QCMDEXC` receives, so to keep an agent from running CL commands, list `qcmdexc` itself. The identity's privileges, or on IBM i the profile's authority, remain what limits everything else.

## The conformance suite

`nf adapter test <source>` runs the conformance suite, which checks that an adapter or a connector does what [spec/adapter.d.ts](../spec/adapter.d.ts) asks at the level its card states. It needs only the source, whose database must hold the shop that [examples/seed.mjs](../examples/seed.mjs) generates, because the suite compares what comes back with values it carries, such as Central's 2025 revenue of 1,463,915.10. For a PostgreSQL source, `npm run db:seed` writes those rows; for another engine, create the tables of `DDL` in `examples/seed.mjs` and insert the rows that its `generate()` returns, as [examples/connectors/sqlite/seed.mjs](../examples/connectors/sqlite/seed.mjs) does for SQLite.

Each case of the suite belongs to a level and names the card field or adapter function behind it. The suite runs every case up to the level the card states and skips the cases above it, which do not count. Most cases call the adapter directly, and the rest go through a run, as a script would, because the guard, `propose`, `apply` and the ledger live in `nf` itself:

| Level | What the cases check |
|---|---|
| 1 | The card is valid against `spec/card.schema.json` and states contract 1.x, which the envelope records. `execute` binds parameters in the card's style, returns at most `maxRows` rows and sets `truncated` when there were more, stops a statement at its deadline with `TIMEOUT`, and reports `UNKNOWN_COLUMN`, `UNKNOWN_TABLE` and `SYNTAX`. Integers arrive as numbers, a `DECIMAL(12,2)` as a string with two decimals and a date as `YYYY-MM-DD`. `sql.decimal` and `sql.bucket` render SQL that the engine runs. The four catalog calls return rows of the contract's shape, and the revenue script returns the oracle's figures through a run. In `observe` mode, `nf` refuses every routine on `guard.sideEffectRoutines` and every statement on `guard.sessionStatements` before sending it; a case whose list is empty is skipped |
| 2 | `describe` gives a statement's columns and types, and answers a statement that would run for hours at once without changing anything. `explain` answers the same statement at once, with an estimate when `features.rowEstimate` says so. The engine refuses an `UPDATE`, a `DELETE`, an `INSERT` and a `CREATE TABLE` on the read path with `READ_ONLY`, and the card's `features.readOnly` is `connection` or `transaction`. A `DENIED` fails the case, because it shows only that the account lacks the privilege, not that the engine refuses the write; when your engine checks privileges first, test with a reading account that may write and set `allowWritableReader: true` on the source. `cancel(callId)` stops one of two long statements started at once while the other keeps running, and ignores an id that is not running. An adapter that refuses a second statement while one runs is tested on one statement instead, unless its card states `features.concurrentStatements`. An error's `position`, when the adapter gives one, counts code points |
| 3 | `transaction` sees its own write and leaves nothing when it rolls back, and keeps its write when it commits. In a run, `propose` touches nothing, `apply` needs the approved token, and a token is bound to its rows, so that the same change on changed rows gets a new token that is not approved. A second run that applies an approved token that an earlier run applied is refused by the ledger |

Before it sends anything that could write, the suite reads the database to check that it holds the seeded shop: the number of rows in each of the four tables, the name of customer 42, and the status of orders 7 and 8, which must be the seed's or one that the suite itself writes. When the database is not the shop, the suite stops with `NOT_SEEDED` and exit 2, having sent only those reads, and writes no report. At level 2 the suite sends writes to the read path, which must refuse them; if one goes through, the case fails and the shop must be seeded again. At level 3 it changes the status of orders 7 and 8 through the writer and then sets them to the seed's statuses, whatever they held before, and it keeps the ledger of its runs in a temporary folder that it removes. When a level 1 case fails, the suite skips the level 3 cases, which could no longer count. Run the suite only against a database that holds nothing but the seeded shop.

`nf adapter test` prints the report as JSON and writes the same document to `.nf/conformance/<source>.json`, in the folder that holds `nf.yaml`. It exits 0 when the source reaches the level its card states, and 1 when it reaches a lower one. A source that cannot sign on exits as the other commands do.

| Field | Contents |
|---|---|
| `source` | The source's name |
| `connector` | For a `type: module` source, the connector's `package` and `version`, both `null` for a connector named by a path; `null` for a PostgreSQL source |
| `engine`, `version`, `contract` | From the card |
| `declared` | The level the card states |
| `tested` | The highest level the suite tested, which is the declared level. Its cases can still be skipped, as the level 3 cases are after a level 1 failure |
| `reached` | The highest level at which every case that ran passed, together with every level below it, or 0 when a level 1 case failed |
| `ok` | `true` when `reached` equals `declared` |
| `counts` | How many cases passed, failed and were skipped |
| `cases` | Each case's `id`, `level`, `title`, `behind` (the card field or adapter function it tests), `status` (`pass`, `fail` or `skipped`), `elapsed_ms`, and a `message` that says why it failed or was skipped, or adds a remark to a pass |
| `ran_at`, `elapsed_ms` | When the suite started, and how long it took |

A run's envelope reports a connector's level as `"proven"` in `sources[].connector.level` when the report beside `nf.yaml` names the connector's package and version and shows that it reached the level its card states. Otherwise it reports `"declared"`, and always for a connector named by a path, which has no version that the report could be tied to. A new version of the connector is therefore `declared` until `nf adapter test` runs again.

The suite is also a library function, `runConformance({ connect, seed?, level?, allowWritableReader?, allowUnsafeIdentity? })` in `src/conformance/`, which takes a function that returns a new adapter on each call, an optional function that seeds the shop first, and an optional level to test up to instead of the card's. `allowWritableReader` is passed to each run as the source's `allowWritableReader`, so set it when the reading account may write, or every case that goes through a run fails with `IDENTITY_MAY_WRITE`. `allowUnsafeIdentity` is passed the same way, and does for a run what `allowSpecialAuthorities` does for a Db2 for i source. `nf adapter test` sets both from the source. The guard's cases run on the suite's own adapter instead of connecting once per routine, because they send nothing. The function rejects with a `NOT_SEEDED` error when the database is not the seeded shop.

## Restricted columns

A source's `restricted` list names columns whose values `nf` never passes on as they are. `nf` replaces each value it reads from such a column with a token before the rows reach the script, the evidence, the journal or the run folder. This keeps the values out of a script that uses the column as intended, but a script written to extract them can rebuild them, as [security](security.md#restricted-columns) explains. A token is `tok_` followed by 26 lower-case base32 characters, which are the first 16 bytes of HMAC-SHA256 over the JSON text of the value, keyed with the project's key in `.nf/token.key` beside `nf.yaml`. `nf` creates that file with mode 600 the first time a run with restricted columns starts, and never prints or logs it. Each run with restricted columns also writes `.nf/.gitignore` when the folder has none, and that file ignores `token.key`, so that the key stays out of git, as [Where nf keeps its data](#where-nf-keeps-its-data) shows. Equal values get equal tokens on every source and in every run that uses the same key, so a script can join or count on tokens, and deleting the key file changes every token. `NULL` stays `NULL`, and a tokenized column has the type `text`.

`nf` finds a restricted column in a result by its origin, the table column that a result column is a plain reference to, which the adapter reads from the engine. On PostgreSQL the origin follows a column through an alias, a subquery, a `WITH` query and a column alias list such as `customers AS c(a, b, x)`, but not through an expression, a cast that changes the value, an aggregate, a `UNION` or a view. A statement is exposed when its text, outside string literals and comments, names a table that holds a restricted column, names any view of the source, names a relation on the card's `exposing.relations`, calls a routine on the card's `exposing.routines`, or is a statement on the card's `exposing.statements`, which run SQL that their own text does not show. Names match whether or not they are qualified and in any letter case. On an engine that cuts a long name, as PostgreSQL cuts a name longer than 63 bytes to its first 63, `nf` cuts each name in the statement the same way before it compares it, so a longer name that the engine resolves to a restricted table exposes the statement. In an exposed statement every result column must have an origin, so the statement is refused with `RESTRICTED` when one does not, and its rows go no further. This rule applies in every run mode.

| Statement on a source where `public.customers.email` is restricted | What happens |
|---|---|
| `SELECT email FROM customers`, `SELECT * FROM customers`, or the column through a subquery, a `WITH` query or an alias list | Returns tokens in place of the email addresses |
| `SELECT id FROM customers WHERE email LIKE 'a%' ORDER BY email`, or a join on an expression over the column | Returns the ids. A filter, a join or an order on any expression over the column is allowed, and what it reveals is not prevented, so one such statement can recover every value exactly |
| `SELECT lower(email) ...`, `SELECT c::text FROM customers c`, `SELECT count(*) FROM customers`, `SELECT row_to_json(c) ...` | Refused with `RESTRICTED` |
| A statement that names a view or `pg_stats`, or `EXECUTE` of a prepared statement | Refused with `RESTRICTED`, unless every column it returns is a plain reference to a table's column |
| `SELECT query_to_xml(...)` | Refused by the [guard](#the-guard-of-observe-mode) with `READ_ONLY` in `observe` mode, and with `RESTRICTED` in `propose` and `apply` mode |
| `SELECT string_agg(sku, ',') FROM order_lines` | Refused with `RESTRICTED`, because `string_agg` is on the card's list of routines, even though `order_lines` holds no restricted column |
| `SELECT count(*) FROM orders` | Not affected, because it names nothing that exposes it |

To count, group or join on a restricted column, select the column itself and work on the tokens, or load the table into the workspace, where the column holds tokens.

[Catalog content](#catalog-content) follows the same rule. `catalog.sample` is a star select, so its restricted columns hold tokens. `catalog.profile` gives a restricted column only its rows, its share of nulls and its distinct count, so neither a value nor a token leaves it, and measures the table's other columns in full. Its statements count and compare, so they name a restricted table without returning plain column references, which the rule above would refuse. `nf` accepts them because it built them itself from the catalog, and it marks them so on the host side, where nothing a script sends can set the mark: the same statement written by a script is refused with `RESTRICTED`. A profile's statement is still refused when it names a view or anything else that exposes a statement, so a profile of a view on a source with restricted columns ends the run with `RESTRICTED`. `catalog.search` returns only names and the text of accepted notes, never a value.

A [named tool](#mcp-toolbox-files) call is checked as a `sql` call is, so the rows of a tool whose statement selects a restricted column hold tokens, and a tool whose statement counts or transforms the column is refused with `RESTRICTED`. `nf` checks the statement as the tool or the script wrote it, not the copy with a [trace comment](#trace-tags) that it sends to the source. A source that comes from an MCP Toolbox file has no `restricted` list, because `nf.yaml` cannot name it, so restricted columns apply to a named tool only when a program that calls `run()` gives the tool's source a `restricted` list.

When an exposed statement fails on the engine, `nf` replaces the engine's message with its code and SQLSTATE, because some engines quote the value that caused the error. This also applies when an approved change whose statement is exposed fails while it is applied. The PostgreSQL adapter's own refusal of a view or function whose effect can outlive the transaction keeps its message, because the adapter builds it from catalog names before the statement is sent. On a source with restricted columns, a proposed change's token is the first 16 hexadecimal digits of HMAC-SHA256 under the project's key, not of plain SHA-256, because the token is bound to the raw rows the change touches and a plain digest would let anyone who holds the token and the rest of a row test a guessed value. Deleting `.nf/token.key` therefore also changes the token of every change, so a token that was approved before then no longer matches its proposal. On a source with restricted columns, `nf` tokenizes a proposed change's samples by the origin of each column the engine returned, as it tokenizes a read's result, so a restricted column holds tokens whatever name the statement gives the table it writes. When a column of a sample has no origin, as when the change writes through a view or writes a table that has rules, `nf` withholds that sample and the envelope carries a warning, because the column may show a restricted value under another name. A rule can replace the write and the rows it returns, so the PostgreSQL adapter reports no origins for a change to a table with rules. A connector whose writer does not report each column's origin therefore has its samples withheld on such a source. When the change's statement is exposed, its after sample is withheld as well, with a warning, because the write may have copied a restricted value into another column, where no origin marks it. A resumed run passes the rows it takes from the earlier run's journal through the same step, so it also tokenizes rows that an earlier run without restricted columns journaled. A replay answers from the journal as it was written.

On PostgreSQL the card's `exposing.routines` holds the routines that run SQL text or read a table named in a string: the XML mappings `query_to_xml`, `query_to_xmlschema`, `query_to_xml_and_xmlschema`, `cursor_to_xml`, `cursor_to_xmlschema`, `table_to_xml`, `table_to_xmlschema`, `table_to_xml_and_xmlschema`, `schema_to_xml`, `schema_to_xmlschema`, `schema_to_xml_and_xmlschema`, `database_to_xml`, `database_to_xmlschema` and `database_to_xml_and_xmlschema`; `ts_stat` and `ts_rewrite`; `crosstab`, `crosstab2`, `crosstab3`, `crosstab4` and `connectby`; and `dblink`, `dblink_exec`, `dblink_open`, `dblink_fetch`, `dblink_send_query`, `dblink_get_result`, `dblink_build_sql_insert`, `dblink_build_sql_update` and `dblink_build_sql_delete`. It also holds routines that read a whole row or many values as one: `row_to_json`, `to_json`, `to_jsonb`, `hstore`, `json_agg`, `jsonb_agg`, `json_object_agg`, `jsonb_object_agg`, `array_agg`, `string_agg` and `xmlagg`. Its `exposing.relations` holds the statistics views and tables, `pg_stats`, `pg_stats_ext`, `pg_stats_ext_exprs`, `pg_statistic` and `pg_statistic_ext_data`, whose most common values and histogram bounds are stored values. Its `exposing.statements` holds `EXECUTE`, because a prepared statement outlives the rollback after each statement, so `EXECUTE` can run a query that an earlier statement named, and `DO`, whose code is a string that can raise an error quoting any value. [Security](security.md#restricted-columns) says what this does and does not guarantee.

## Exit codes

<!-- nf:gen exit-codes -->
| Code | Meaning | Error codes |
|---|---|---|
| 0 | The script returned a result. |  |
| 1 | The script failed: a bug, an unknown column, a CPU or memory limit, a return value that does not match meta.returns. | [`SCRIPT_ERROR`](#script_error), [`SCRIPT_UNKNOWN_COLUMN`](#script_unknown_column), [`SCRIPT_CPU_LIMIT`](#script_cpu_limit), [`SCRIPT_MEMORY_LIMIT`](#script_memory_limit), [`SCRIPT_STACK_LIMIT`](#script_stack_limit), [`SCRIPT_BAD_STATEMENT`](#script_bad_statement), [`BAD_ARTIFACT_NAME`](#bad_artifact_name), [`RESULT_INVALID`](#result_invalid), [`INTERNAL`](#internal) |
| 2 | Usage: a bad script, bad meta, bad arguments. | [`USAGE`](#usage), [`BAD_SCRIPT`](#bad_script), [`SCRIPT_SYNTAX`](#script_syntax), [`BAD_META`](#bad_meta), [`BAD_ARGS`](#bad_args), [`BAD_CONFIG`](#bad_config), [`NO_CONFIG`](#no_config), [`NO_SOURCE`](#no_source), [`TOO_MANY_SOURCES`](#too_many_sources), [`BAD_RUN_ID`](#bad_run_id), [`NO_SUCH_RUN`](#no_such_run), [`ADAPTER_CONTRACT`](#adapter_contract), [`NOT_SEEDED`](#not_seeded) |
| 3 | A call failed on the database, outside parallel and pipeline. | [`REPLAY_MISS`](#replay_miss), [`UNKNOWN_COLUMN`](#unknown_column), [`UNKNOWN_TABLE`](#unknown_table), [`SYNTAX`](#syntax), [`TYPE`](#type), [`TIMEOUT`](#timeout), [`OTHER`](#other) |
| 4 | A statement or an action was refused: by the mode of the run, by the engine's read-only mode, by the identity, or because a statement exposed to a restricted column returns a column that is not a plain table column. | [`REFUSED`](#refused), [`READ_ONLY`](#read_only), [`DENIED`](#denied), [`RESTRICTED`](#restricted) |
| 5 | Sign-on failed, or the identity may not be used for reading. | [`SIGN_ON_FAILED`](#sign_on_failed), [`IDENTITY_UNSAFE`](#identity_unsafe), [`AUTH_REQUIRED`](#auth_required), [`IDENTITY_MAY_WRITE`](#identity_may_write) |
| 6 | A budget is spent. | [`BUDGET_EXCEEDED`](#budget_exceeded), [`ESTIMATE_EXCEEDED`](#estimate_exceeded), [`TIME_EXCEEDED`](#time_exceeded) |
| 7 | An approval is missing, or a proposed change no longer matches. | [`APPROVAL_REQUIRED`](#approval_required), [`CHANGE_DRIFTED`](#change_drifted) |
<!-- /nf:gen -->

`nf adapter test` uses 0 and 1 differently: it exits 0 when the source reaches the level its card states, and 1 when it reaches a lower one.

## Error codes

Every code, with its exit code, who fixes it, whether it ends the run when it comes from a call inside `parallel` or `pipeline`, and what to do next. An envelope's `error`, and the CLI's failure document, carry the same advice in `next`, and `see` names the command that explains the code, `nf guide <CODE>`.

<!-- nf:gen error-codes -->
| Code | Exit | Owner | Ends the run inside `parallel` | Meaning | What to do next |
|---|---|---|---|---|---|
| <a id="refused"></a>`REFUSED` | 4 | script | Yes | The run mode does not allow the call, or the run cannot do it: the source has no writer, the workspace was given a write, save() ran without a journal, a notes call ran without a notes folder, notes.update or notes.delete named a note a person accepted or rejected, or the script made a call after it had returned. | Read the message for the cause, and do not send the call again in another form: a write goes through propose() in a run started with --mode propose. |
| <a id="read_only"></a>`READ_ONLY` | 4 | script | Yes | The engine refused a write on the read path, the guard of observe mode refused a routine with side effects or a session statement before sending it, a source's block list refused a statement in any mode, the PostgreSQL adapter refused, in every mode, a statement that names a view or calls a function whose effect can outlive the transaction, or the workspace refused a statement that is not a single SELECT. | A write goes through propose() in a run started with --mode propose, which shows the change and writes nothing. Never rewrite the statement to get it past the guard. |
| <a id="denied"></a>`DENIED` | 4 | operator | Yes | The identity lacks the privilege, or the workspace refused to read a file. | Stop and tell the person what the message says: the reading identity lacks a privilege, which only a person can grant. |
| <a id="restricted"></a>`RESTRICTED` | 4 | script | Yes | A statement exposed to a restricted column returned a column that is not a plain reference to a table's column, or catalog.profile named a relation that exposes one, so nf passed none of its rows on. | Return the restricted column's tokens as they are, or load the table with local.table and count or join on the tokens there. Never filter on the restricted column to learn its values. |
| <a id="budget_exceeded"></a>`BUDGET_EXCEEDED` | 6 | script | Yes | A budget of the run is spent: its statements, rows, result bytes or artifact bytes. | Spend less: aggregate in SQL, merge statements, and return totals or save() the rows. If the question still needs more, and the script's own meta.budget set this limit, raise meta.budget; otherwise stop and tell the person which limit is too small and how much the question needs. |
| <a id="estimate_exceeded"></a>`ESTIMATE_EXCEEDED` | 6 | script | Yes | The optimizer expects a statement to return more rows than the run allows per statement, so it was not run. | Narrow the statement with a filter, or aggregate it in SQL, so that the optimizer expects fewer rows. |
| <a id="time_exceeded"></a>`TIME_EXCEEDED` | 6 | script | Yes | The run's time budget is spent. | Make the statements fewer or cheaper. If the question still needs more, and the script's own meta.budget set this limit, raise meta.budget; otherwise stop and tell the person which limit is too small and how much the question needs. |
| <a id="approval_required"></a>`APPROVAL_REQUIRED` | 7 | approval | Yes | The change was not proposed in this run, its token is not approved, an apply() of the token already started in this run, or the ledger shows that an earlier run applied it or may have. | Stop and tell the person what the message says: only the person approves a change's token, and nf applies each token at most once. |
| <a id="change_drifted"></a>`CHANGE_DRIFTED` | 7 | approval | Yes | At apply, the change touched a different number of rows, or the rows held other values than when it was proposed, so it was rolled back. | Stop and tell the person what the message says: the data changed after the proposal, so the change needs a new proposal and a new approval. |
| <a id="replay_miss"></a>`REPLAY_MISS` | 3 | script | Yes | A replay met a call that its journal does not have. | A replay answers only the calls the earlier run made, so replay the script unchanged, or use --resume instead of --replay so that the new calls are sent. |
| <a id="sign_on_failed"></a>`SIGN_ON_FAILED` | 5 | operator | Yes | A source or its writer could not sign on, its url cannot be parsed, or a connector's connect threw. | Stop and tell the person what the message says: the source's url, credentials or network need fixing in nf.yaml or its environment, which a script cannot do. |
| <a id="unknown_column"></a>`UNKNOWN_COLUMN` | 3 | script | No | The statement names a column that does not exist. candidates lists real names. | Pick the right name from candidates, or look it up with catalog.columns(table) or catalog.search(text), and fix the statement. |
| <a id="unknown_table"></a>`UNKNOWN_TABLE` | 3 | script | No | The statement names a table that does not exist. candidates lists real names. | Pick the right name from candidates, or look it up with catalog.tables() or catalog.search(text), and fix the statement. |
| <a id="syntax"></a>`SYNTAX` | 3 | script | No | The database found a syntax error in the statement. When the engine says where, position gives the place, counted from 1 in Unicode code points. | Fix the statement at the place position gives, in the dialect of the source's engine. |
| <a id="type"></a>`TYPE` | 3 | script | No | The database found a type error in the statement, such as a comparison of a number with a string. | Cast the value or the column so that the types match, or pass a parameter of the right type. |
| <a id="timeout"></a>`TIMEOUT` | 3 | script | No | The statement reached its own deadline and was cancelled. | Make the statement cheaper, for example by filtering on an indexed column or aggregating in SQL, and check its plan with .explain() before you run it again. |
| <a id="other"></a>`OTHER` | 3 | script | No | Another database error, including a result with two columns of the same name. | Read the message and the sqlstate, fix the statement, and run it again. |
| <a id="script_error"></a>`SCRIPT_ERROR` | 1 | script | Yes | The script threw an exception it did not catch. The message reads <name>: <message>. | Fix the script at the line that at.line gives, using the exception's name and message. |
| <a id="script_unknown_column"></a>`SCRIPT_UNKNOWN_COLUMN` | 1 | script | Yes | The script read a column that the row does not have. | Read a column that the message lists, or alias the column in the SQL to the name the script reads. |
| <a id="script_cpu_limit"></a>`SCRIPT_CPU_LIMIT` | 1 | script | Yes | The script ran 2 s without awaiting a call, while it ran or while its module loaded. | Move the heavy work into SQL, or into local.sql over a table loaded with local.table, instead of looping over rows in the script. |
| <a id="script_memory_limit"></a>`SCRIPT_MEMORY_LIMIT` | 1 | script | Yes | The script used more than 64 MB. | Hold fewer rows in the script: aggregate in SQL, or load a large result with local.table and query it with local.sql. |
| <a id="script_stack_limit"></a>`SCRIPT_STACK_LIMIT` | 1 | script | Yes | The script's call stack grew too deep, usually through unbounded recursion. | Replace the deep recursion with a loop. |
| <a id="script_bad_statement"></a>`SCRIPT_BAD_STATEMENT` | 1 | script | Yes | The script made a call that the bridge cannot send, such as one with .opts({ limit: -1 }), sql.id() with no name, or a named tool on a source other than its own. | Fix the call as the message says. |
| <a id="bad_artifact_name"></a>`BAD_ARTIFACT_NAME` | 1 | script | Yes | save() was given a name that is not a plain file name of letters, digits, _ and -. | Name the artifact with letters, digits, _ and - only, with no path and no extension. |
| <a id="result_invalid"></a>`RESULT_INVALID` | 1 | script | Yes | The return value has no JSON form, or does not match meta.returns. | Return a value that matches meta.returns, or change meta.returns to describe what the script returns. |
| <a id="internal"></a>`INTERNAL` | 1 | nf | Yes | A fault in nf itself. | This is a fault in nf, not in the script, so tell the person and give them the run id and the message. |
| <a id="usage"></a>`USAGE` | 2 | script | Before the script starts | The command line is wrong: no command or an unknown one, an unknown option or one without its value, a bad value, or options that cannot be used together. | Fix the command; nf <command> --help and nf guide commands list the commands and their options. |
| <a id="bad_script"></a>`BAD_SCRIPT` | 2 | script | Before the script starts | The script is not a module with a default function, or it threw or awaited while it loaded. | Export meta and a default async function, and make no call at the top level of the module. |
| <a id="script_syntax"></a>`SCRIPT_SYNTAX` | 2 | script | Before the script starts | The script is not valid TypeScript, or uses TypeScript syntax that cannot simply be erased. | Fix the syntax at the place the message gives, and use only TypeScript that can be erased, such as type annotations, not enums or namespaces. |
| <a id="bad_meta"></a>`BAD_META` | 2 | script | Before the script starts | The script's meta is missing or invalid. | Export a meta object with plain values, shaped as the message says. |
| <a id="bad_args"></a>`BAD_ARGS` | 2 | script | Yes | The arguments do not match meta.args or a saved script's @param lines, or a call's options or parameters are not ones it takes. | Pass arguments that match meta.args, or fix the call's options or parameters as the message says. |
| <a id="bad_config"></a>`BAD_CONFIG` | 2 | operator | Before the script starts | nf.yaml or a file it names is invalid, or a variable it reads is unset or empty and has no default. | Stop and tell the person what the message says: nf.yaml, a file it names or an environment variable it reads needs fixing, which a script cannot do. |
| <a id="no_config"></a>`NO_CONFIG` | 2 | operator | Before the script starts | nf cannot find nf.yaml. | Stop and tell the person what the message says: nf reads the file that --config or NF_CONFIG names, or else the nearest nf.yaml or nf.yml from the current folder up to the repository root. The search for the root stops below the home folder, so outside a repository, and under the home folder outside a repository of its own, nf reads only the current folder, and it reads the home folder only when it starts there. nf mcp reads nf.yaml or nf.yml only in the folder it starts in. |
| <a id="no_source"></a>`NO_SOURCE` | 2 | script | Before the script starts | nf.yaml does not have the source asked for. | Name a source that nf.yaml configures; nf sources lists them. |
| <a id="too_many_sources"></a>`TOO_MANY_SOURCES` | 2 | script | Before the script starts | The script reads one source, and the run configures several. | Pick one source with --source, or set meta.sources to "many" if the script reads several. |
| <a id="bad_run_id"></a>`BAD_RUN_ID` | 2 | script | Before the script starts | The run id given to --resume, --replay, nf runs show or nf scripts save --from-run is malformed. | Give a run id as nf runs lists it, such as run_3f2a9c1b04d7. |
| <a id="no_such_run"></a>`NO_SUCH_RUN` | 2 | script | Before the script starts | The run is not in the runs folder, or nf runs show found it without an envelope. | Give a run id that nf runs lists, and check that --runs-dir names the same runs folder as the run that made it. |
| <a id="adapter_contract"></a>`ADAPTER_CONTRACT` | 2 | operator | Before the script starts | A source's adapter states no contract version, states one that is not MAJOR.MINOR, or implements a major version other than 1. | Stop and tell the person what the message says: the source's connector must implement version 1 of the adapter contract. |
| <a id="not_seeded"></a>`NOT_SEEDED` | 2 | operator | Before the script starts | nf adapter test found that the source's database does not hold the seeded shop, so it sent nothing that could write. | Stop and tell the person what the message says: nf adapter test needs a database that holds the seeded shop. |
| <a id="identity_unsafe"></a>`IDENTITY_UNSAFE` | 5 | operator | Before the script starts | The reading identity can bypass read-only mode, such as a superuser, and the source does not set allowSpecialAuthorities. | Stop and tell the person what the message says: the source needs a reading identity without those authorities. |
| <a id="auth_required"></a>`AUTH_REQUIRED` | 5 | operator | Yes | A named tool needs a verified token that the run does not have, or a token of the run's identity failed verification. | Stop and tell the person what the message says: the run needs a valid token for the auth service the message names, which nf run takes with --auth and nf mcp from NF_AUTH_<SERVICE>. |
| <a id="identity_may_write"></a>`IDENTITY_MAY_WRITE` | 5 | operator | Before the script starts | The reading identity holds a write privilege, and the source does not set allowWritableReader. | Stop and tell the person what the message says: the source needs a reading identity that cannot write. |
<!-- /nf:gen -->

### What causes each code

The `error.code` of an envelope or a failure document is one of these. The last column says whether the error ends the run when it comes from a call inside `parallel` or `pipeline`, or from a call whose exception the script catches. An error that does not end the run makes the call return `null` inside `parallel` and `pipeline`, and throws an exception the script can catch elsewhere.

Once an error ends the run, `nf` refuses every later call the script makes, `save()` included, with that error's code. A refused call sends nothing, writes no file and leaves no evidence entry. A call that started before the run ended and was still waiting, for example for rows that other calls held, ends with the same code and keeps its evidence entry. A replay ends at a journaled error that ended the original run, such as `READ_ONLY` or `DENIED`, even when the script catches it, as the original run did. The journal also records the refusals that a replay could not find again because it reads no catalog and no notes folder: the `BAD_ARGS` of a named tool's template parameter that is not a table or column, and a `notes.propose` that was refused. A stop on a spent budget is not journaled, because a replay spends nothing.

| Code | Exit | Meaning | Ends the run |
|---|---|---|---|
| `UNKNOWN_COLUMN`, `UNKNOWN_TABLE` | 3 | The statement names something that does not exist. `candidates` lists real names | No |
| `SYNTAX`, `TYPE`, `OTHER` | 3 | A syntax error, a type error, or another database error, including a result with two columns of the same name. When the engine says where in the statement it found the error, `position` gives that place, counted from 1 in Unicode code points, so that a character outside the Basic Multilingual Plane, such as an emoji, counts as one even though JavaScript stores it as two | No |
| `TIMEOUT` | 3 | The statement reached its own deadline and was cancelled | No |
| `REPLAY_MISS` | 3 | A replay met a call its journal does not have | Yes |
| `REFUSED` | 4 | The run mode does not allow the call, the source has no writer, `propose` or `apply` was given a workspace statement, `propose` was given a statement it does not take, `save()` was called in a run with `--no-journal`, a notes call was made in a run with no notes folder, `notes.update` or `notes.delete` named a note that a person accepted or rejected, or the script made a call after it had returned, which does not change the run's outcome | Yes |
| `READ_ONLY` | 4 | The engine refused a write on the read path, the [guard of observe mode](#the-guard-of-observe-mode) refused a statement that calls a routine with side effects or is a session statement, before sending it, a source's [block list](#block-lists) refused a statement, the PostgreSQL adapter refused a statement that names a view or calls a function whose effect can outlive the transaction, or the [workspace](#workspace) refused a statement that is not a single `SELECT`. A Db2 for i source, a block list and the workspace refuse those statements in every mode, and the PostgreSQL adapter refuses such a view or function in every mode too, so its `next` says to stop and tell the person rather than to use `--mode propose` | Yes |
| `DENIED` | 4 | The identity lacks the privilege, or the workspace refused to read a file | Yes |
| `RESTRICTED` | 4 | A statement exposed to a [restricted column](#restricted-columns) returned a column that is not a plain reference to a table's column, such as an expression, a count, a whole row or a column of a view, or a `catalog.profile` statement named a view or another relation that exposes it. The statement ran, but `nf` passed none of its rows on, and its evidence entry records the refusal with no rows | Yes |
| `SIGN_ON_FAILED` | 5 | A source or its writer could not sign on, its `url` cannot be parsed, or a connector's `connect` threw. A writer that cannot sign on fails the first `propose` or `apply` | Yes |
| `IDENTITY_UNSAFE` | 5 | The reading identity can bypass read-only: a superuser, or a member of `pg_execute_server_program`, `pg_read_server_files` or `pg_write_server_files`, or on Db2 for i a profile with `*ALLOBJ`, `*SECADM` or `*SERVICE` on a source without `allowSpecialAuthorities` | Before the script starts |
| `IDENTITY_MAY_WRITE` | 5 | The reading identity holds a write privilege and `allowWritableReader` is not set | Before the script starts |
| `AUTH_REQUIRED` | 5 | A named tool needs a verified token that the run does not have: its `authRequired` names services the run has no token for, or a parameter is filled from a claim of such a service, or the token lacks that claim or holds a value that fails the parameter's type, `allowedValues`, `excludedValues`, `minValue` or `maxValue`, which the message names without the value. Before the script starts, a token passed with `--auth` or `identity` that fails verification also stops the run with this code, and the message says which check failed | Yes |
| `BUDGET_EXCEEDED`, `ESTIMATE_EXCEEDED`, `TIME_EXCEEDED` | 6 | A budget is spent | Yes |
| `APPROVAL_REQUIRED` | 7 | The change was not proposed in this run, its token is not approved, an `apply()` of the same token already started in this run, whether it committed, failed or is still running, or the [ledger](#the-ledger-of-applied-tokens) shows that an earlier run applied the token or may have | Yes |
| `CHANGE_DRIFTED` | 7 | At apply, the change touched a different number of rows, or the rows held other values before or after it than when it was proposed, so it was rolled back | Yes |
| `SCRIPT_BAD_STATEMENT` | 1 | A call the bridge cannot send, such as one with `.opts({ limit: -1 })`, `sql.id()` with no name, or a named tool on a source other than its own | Yes |
| `BAD_ARTIFACT_NAME` | 1 | `save()` was given a name that is not a plain file name of letters, digits, `_` and `-` | Yes |
| `SCRIPT_ERROR` | 1 | The script threw an exception it did not catch, and the message reads `<name>: <message>`. Reading a member that `sql`, `catalog`, `notes`, `local` or `budget` does not have, such as `catalog.search` misspelled as searh, throws a `RangeError` whose message reads `RangeError: catalog has no member searh. Its members:` followed by the members that exist, as reading a tool that `tools` does not have already did. A name that the script uses but neither defines nor finds among the globals, such as a misspelled global, ends with a message such as `ReferenceError: 'sqll' is not defined`, and the error's `next` reads `Use a name the script defines or one of the globals:` followed by every global. An error the script makes itself counts here even when it is named `StopError` or `CallError`, so a script cannot choose the run's error code: `nf` reports a call's own code only for a failure that the evidence records for that call | Yes |
| `SCRIPT_UNKNOWN_COLUMN` | 1 | The script read a column that the row does not have | Yes |
| `SCRIPT_CPU_LIMIT`, `SCRIPT_MEMORY_LIMIT`, `SCRIPT_STACK_LIMIT` | 1 | The script reached a [sandbox limit](#the-sandbox). `SCRIPT_CPU_LIMIT` can also come before the script starts, while its module loads or while `nf` reads `meta`, and its message then reads `the script ran 2 s without awaiting a call while it loaded`, with the line when QuickJS knows it. `nf run` and `nf check` both exit 1 for it | Yes |
| `RESULT_INVALID` | 1 | The return value has no JSON form, or does not match `meta.returns` | Yes |
| `INTERNAL` | 1 | A fault in `nf` itself | Yes |
| `USAGE` | 2 | No command, an unknown one or an option placed before it, an unknown option or one without its value, a bad `--mode` or `--budget`, `--resume` with `--replay`, `--resume` or `--replay` with `--no-journal`, a script file that cannot be read, `catalog` or `types` given more than one source, a folder that cannot be created, a saved script name that is not one, `--script` together with a script file, or `nf scripts save` with a name whose file exists or a script whose `meta.args` cannot be written as `@param` lines | Before the script starts |
| `BAD_SCRIPT` | 2 | The script is not a module with a default function, or it threw or awaited while it loaded. A CPU limit reached while it loaded is `SCRIPT_CPU_LIMIT` instead. A [saved script](#saved-scripts) whose comment has a malformed `@param` line, an unknown type or a name given twice fails with it too | Before the script starts |
| `SCRIPT_SYNTAX` | 2 | The script is not valid TypeScript, or uses TypeScript syntax that cannot simply be erased | Before the script starts |
| `BAD_META` | 2 | `meta` is missing or invalid. A CPU limit reached while `nf` reads it, in a getter or a `toJSON`, is `SCRIPT_CPU_LIMIT` instead | Before the script starts |
| `BAD_ARGS` | 2 | `--args` is not JSON, its file cannot be read, or the arguments do not match `meta.args` or a saved script's `@param` lines. While the script runs, a call whose `.opts()` gives a `phase` that is neither a string nor `null`, or a `label` that is not a string, ends the run with `BAD_ARGS` before anything is sent, and its evidence entry shows no phase. A [named tool](#mcp-toolbox-files) call also ends the run with `BAD_ARGS` before anything is sent when its parameters are not one object, name a parameter the tool does not have, pass a parameter that the run's identity fills, leave out a required parameter, or give a value of the wrong type or outside its `allowedValues`, `excludedValues`, `minValue` or `maxValue`, and when a template parameter is not a table of the source or a column of a table the call reads. So does a `local.table` call with a name that is not plain or that the workspace already has, rows that are not objects, or rows that are, unchanged, the result of a call that was cut at its limit. A `notes.propose`, `notes.update` or `notes.delete` that the [field notes](#writing-a-note) section describes as refused with it also ends the run with `BAD_ARGS`, and so do a `catalog.search` whose text is missing, blank or not a string, a `catalog.sample` whose `n` is not a whole number from 1 to 100, and a `catalog.sample` or `catalog.profile` of a table the catalog does not know | Yes |
| `BAD_CONFIG`, `NO_CONFIG`, `NO_SOURCE` | 2 | `nf.yaml` is invalid, cannot be found, or does not have the source asked for. An invalid file includes a `url` that does not start with `postgres://` or `postgresql://`, an `ssl` string other than `true` or `false`, a variable that is unset or empty and has no default, a connector `module` that cannot be found or loaded or that returns no adapter, a source named `local`, a level 1 connector whose source does not set `readOnlyAccount: true`, a `restricted` entry that is not `schema.table.column` or names a column the catalog does not have, a source with restricted columns whose adapter's card does not state `features.columnOrigin`, a token key file that is not 64 hexadecimal digits, and a Toolbox file that `nf` refuses, as [MCP Toolbox files](#mcp-toolbox-files) lists | Before the script starts |
| `TOO_MANY_SOURCES` | 2 | The script declares one source and the run configures several | Before the script starts |
| `BAD_RUN_ID`, `NO_SUCH_RUN` | 2 | The run id given to `--resume`, `--replay`, `nf runs show` or `nf scripts save --from-run` is malformed or not in the runs folder, or `nf runs show` found the run without an envelope | Before the script starts |
| `NOT_SEEDED` | 2 | `nf adapter test` found that the source's database does not hold the seeded shop, so it sent nothing that could write. The message lists what differs, such as a table's row count or the status of order 7 | Before the suite's cases start |
| `ADAPTER_CONTRACT` | 2 | A source's adapter states no contract version in its card, states one that is not `MAJOR.MINOR`, or implements a major version other than 1. `nf` accepts any minor version of contract 1, because a minor version only adds optional members. The message names the source and both versions. `nf catalog` and `nf types` refuse such an adapter in the same way | Before the script starts |

`nf catalog` and `nf types` exit with the same codes, so a database error there exits 3, and `DENIED` or `READ_ONLY` exits 4.

## The envelope

[spec/envelope.schema.json](../spec/envelope.schema.json) is the full schema.

<!-- nf:gen envelope -->
| Field | Required | Contents |
|---|---|---|
| `ok` | Yes | Whether the script returned |
| `script` | Yes | The script that ran. It holds the script's `name`, its `sha256` and the `path` of the copy kept in the run folder |
| `run` | Yes | The run itself. It holds the run `id`, the `mode`, `elapsed_ms`, the run it resumed (`resumed_from`) and whether it was a `replay` |
| `sources` | Yes | The sources the run used, each with its engine and the identity it read as. Each entry gives the source's `engine`, `version`, conformance `level`, the version of the adapter contract its adapter implements (`contract`), its reading `identity` and its `read_only` mechanisms. `writer` names the writer identity, and is present only on a source where a `propose` or `apply` ran. `connector` is present on a `type: module` source and gives the connector's `package` and `version`, both `null` for a connector named by a path, and its `level`: `"proven"` when [`nf adapter test`](#the-conformance-suite) proved the card's level for that package and version, and `"declared"` otherwise. `job` is present on a Db2 for i source and gives the qualified name (`number/user/name`) of the database job on the IBM i that the reader signed on in. When a statement passes its deadline and the Mapepire server does not answer the cancel within two seconds, `nf` stops that server and starts a new one, so the reads after it run in another job that `job` does not name |
| `result` | No | What the script returned, checked against meta.returns. Present when ok is true. |
| `error` | No | Why the run failed. Present when ok is false |
| `error.code` | Yes | The error code, one of those docs/reference.md lists, which also decides the exit code |
| `error.message` | Yes | What went wrong, in plain words |
| `error.ref` | No | The call that failed, when one did |
| `error.at` | No | Where in the script the error was raised, when QuickJS knows it |
| `error.sqlstate` | No | The SQLSTATE the database reported |
| `error.position` | No | Where in the statement the database found the error, counted from 1 in Unicode code points |
| `error.candidates` | No | For UNKNOWN_COLUMN and UNKNOWN_TABLE: the real names the statement may have meant |
| `error.next` | No | What to do next, in one or two full sentences. nf adds it when it builds the envelope and never journals it, so a replay of an earlier run shows today's advice. Other producers of this schema may omit it |
| `error.see` | No | The command that explains the code in full, nf guide <CODE>. Present with next |
| `evidence` | Yes | One entry per call the script made, in the order the calls started. Each entry gives the statement, its canonical form (`portable`), its `params`, its `rows`, its timing, and whether the journal answered it (`cached`). A call of a named tool has `kind: "tool"` and names the tool in `tool`; its `statement` is the tool's statement as sent and its `params` are the bound values, a value filled from the run's identity included. A [workspace](#workspace) load adds an entry of kind `load`, whose `table` names the workspace table and whose `from` gives the ref of the call whose rows filled it, when `nf` can tell |
| `changes` | Yes | One entry per change the script proposed. Each entry gives the change's `token`, `verb`, `table`, `affected` rows and whether it was `applied` |
| `artifacts` | Yes | The files the script wrote with save() |
| `notes` | No | The ids of the field notes the run wrote with notes.propose or notes.update, each now at <source>/<id>.json in the notes folder, and of those it found already there and kept, which a warning names. A note that could not be written, or that a person decided about while the run ran, is not listed, and a warning names it. Present only when the run returned and at least one note is listed; a run that fails changes no notes. |
| `warnings` | Yes | Things the caller should know, as plain sentences. nf warns when a sql or named tool call that set no .opts({ limit }) was cut at the default limit, so that a result built from it may be incomplete; when a call failed with a database error that is not a refusal or a limit, whether or not the script caught it ("q3 (label) failed: CODE", followed by what to do next); when a source's reading identity may write or can bypass read-only mode and the source allows it; when a proposed change is bound only to the rows as it leaves them, or its before or after sample is withheld because of a restricted column; when the commit of an applied change failed and may have taken effect; when a field note already existed or could not be written or changed, or a note file in the notes folder is not a valid note; when the run uses a notes/ or scripts/ folder beside nf.yaml from before nf kept them in .nf/ by default; when an MCP Toolbox file has a document, a group's prompts or resources, or a field that nf skips or ignores; and when an auth service's keys were fetched over plain HTTP. nf also warns when a run in apply mode returned without proposing a token that `--approve` gave it, so that nothing was applied for that token |
| `budget` | Yes | Each limit of the run and how much of it the run spent. It has `artifact_bytes` for `save()`, and `estimated_rows` when that limit is set |
<!-- /nf:gen -->

Every error that `nf` reports carries `next` and `see`: the envelope's top-level `error`, each `evidence[].error`, the CLI's [failure document](#commands), each `check.error` of [`nf sources --check`](#listing-sources) and the JSON `{ "error": { "code", "message", "next", "see" } }` that the [MCP server](#the-mcp-server) returns when it refuses a tool call before any run starts. `next` is the advice of the place that raised the error when that place knows better, such as the `NO_CONFIG` advice or a spent row budget, and otherwise the code's entry in the [error codes](#error-codes) table. `see` is always `nf guide <CODE>`, which prints the code's meaning, who fixes it, what to do next and the tested recovery pairs from `examples/recover/<CODE>/`. When a run with a run folder fails with exit 3 after at least one call that `--resume` would answer from the journal succeeded, `next` ends with `Fix the statement and rerun with --resume <run id>; the calls the journal can answer are not sent again.` An error that a script catches inside the sandbox carries neither field.

Two warnings have a fixed form. A call inside `parallel` or `pipeline`, or a call whose exception the script caught, that failed with a code that does not end the run adds `q3 (label) failed: CODE. <next>`, where `q3` is the call's ref, `label` its label and `<next>` the same advice as the call's `evidence[].error.next`. A `sql` or named tool call that set no `.opts({ limit })` and was cut at the default limit adds `q3 (label) returned 1000 rows and was cut at the default limit of 1000, so a result built from it may be incomplete. Aggregate in SQL, set .opts({ limit }), or load the query with local.table, which is not cut.` A catalog call never gets that warning.

When the script returns or is stopped, `nf` sends no new call, and every call already in flight finishes before the envelope is built. By default, `result.json` holds the same envelope as stdout. With `--no-store-result` or `storeResult: false`, the stored record omits the top-level `result` field. The caller still receives it, including when the script returns `null`.

## MCP Toolbox files

`nf` reads an MCP Toolbox `tools.yaml` in Toolbox's flat format, one YAML document per resource, unchanged. [Use an MCP Toolbox tools.yaml](toolbox.md) shows how. In each document `nf` fills in `${NAME}`, and `${NAME:default}` with a default, as Toolbox does: a variable that is unset or empty takes the default, `${NAME:}` has the empty string as its default, and a variable with no default that is unset or empty stops the command with `BAD_CONFIG`. `nf` fills in each value after it reads the YAML, so a value from the environment cannot add fields to the file. A document's `kind` and `name` are filled in before `nf` checks them, so a name such as `${SRC_NAME:shop-pg}` works. The other values of a document that `nf` skips, such as a `prompt`, are not filled in, so their variables need not be set. Names are unique per kind across all the files.

| Kind | What `nf` reads | What it refuses with `BAD_CONFIG` |
|---|---|---|
| `source` | `type: postgres` with `host`, `port`, `database`, `user` and `password`, which become a source of the PostgreSQL adapter. `queryParams` become the query of a connection URL, so `sslmode` and the like apply, and `connectTimeout` is in seconds. `readOnly` is accepted, because every source is read-only. `queryExecMode` and `sqlCommenter` are ignored with a warning | Any other `type`, named in the message; an unknown field; a name that does not start with a letter or `_` |
| `tool` | `type: postgres-sql` with `source`, `description`, `statement`, `parameters`, `templateParameters` and `authRequired`. `$1`, `$2` and so on bind the parameters in the order `parameters` lists them. One trailing semicolon is dropped. `annotations` and `ui` are ignored | Any other `type`, named in the message; a statement that does not start with `SELECT`, `WITH`, `VALUES` or `TABLE`, holds more than one statement, or uses `INSERT`, `UPDATE` (other than `FOR UPDATE`), `DELETE`, `MERGE` or `INTO` outside strings and comments; `scopesRequired`; an unknown field; a source, auth service or template parameter that is not defined |
| Parameter | `name`, `type` (`string`, `integer`, `float`, `boolean` or `array` with `items`), `description`, `required`, `default`, `allowedValues`, `excludedValues`, `minValue`, `maxValue`, and `authServices: [{ name, field }]` for a value filled from a token claim | `type: map`; `secure: true`; `escape`; a default of the wrong type; a claim-filled parameter that is optional or has a default; an unknown field |
| Template parameter | `type: string`, written in the statement as `{{.name}}`. At the call, the value must be the name of a table or `schema.table` in the source's default schema, or a column of a table the call reads, which is a table that another template parameter names or whose name the statement holds. `nf` writes it as a quoted name, as `sql.id` does. To check it, `nf` reads the source's tables and, for a column, the columns of the tables the call reads, each at most once per run, and each read costs one statement of the budget. A template parameter that the statement uses and that has no default is required, even when the file says `required: false` | Any other type, and any other use of `{{ }}` in the statement, such as `{{array .columns}}` |
| `toolset`, `group` | The `tools` list. A group's prompts and resources are skipped with a warning | A tool that is not defined |
| `authService` | `type: generic` with `audience`, `authorizationServer` and optional `scopesRequired`; `type: google` with `clientId` | `mcpEnabled: true`; any other `type`; an unknown field |
| `prompt`, `resource`, `resourceTemplate`, `embeddingModel`, and unknown kinds | Nothing: each is skipped, and the envelope's `warnings` names it | |

A document without `kind`, such as a file in Toolbox's older format with a `sources:` map, stops the command with `BAD_CONFIG`.

A value of `allowedValues` or `excludedValues` matches a parameter's value when it equals it, or when, read as a regular expression, it matches the whole value. In a script, `tools.<name>(args)` checks the values against the declared types before anything is sent, and fills a missing optional parameter with its default, or with `NULL` when it has none.

A token for an auth service, from `--auth` or the library's `identity`, is verified before the script starts. For `type: generic`, `nf` reads `<authorizationServer>/.well-known/openid-configuration`, takes the key set from its `jwks_uri`, and checks the token's signature, that its `aud` holds `audience`, that it has an `exp` that has not passed, and that its `scope` holds every scope of `scopesRequired`. For `type: google`, it checks the signature against Google's keys, that `aud` is `clientId`, that `iss` is Google, and the expiry. An `authorizationServer` that uses `http://` works, and the envelope's `warnings` says so. A tool with `authRequired` needs a verified token of one of the services it names, and a claim-filled parameter takes the claim from the first service in its list that the run holds a token for. The claim's value must pass every check the parameter declares, its type, `allowedValues`, `excludedValues`, `minValue` and `maxValue`, as a value from the script must, and a value that fails one stops the run with `AUTH_REQUIRED` before anything is sent.

The library exports `loadToolbox`, `listTools`, which gives each tool's name, description, source, parameters as a JSON Schema without the claim-filled ones, toolsets and auth services, `invokeTool`, which runs one tool by name as a run of its own, and `identityFromEnv`, which reads the tokens from the variables `NF_AUTH_<SERVICE>`, the service's name in upper case with every character other than a letter, digit or `_` written as `_`. All are in `src/toolbox/`.

## The MCP server

`nf mcp` serves every source of the configuration over stdio with the official MCP TypeScript SDK. Register it with `--config` and an absolute path. Without `--config` or `NF_CONFIG`, it reads `nf.yaml` or `nf.yml` only in the folder the client starts it in and never searches that folder's parents, so that the server's sources do not change with the client's working folder, and with only `--tools-file` the Toolbox files are the whole configuration. It reads the configuration, the Toolbox files and the saved scripts once, when it starts, and it verifies each token in an `NF_AUTH_<SERVICE>` variable then, so that a token that fails a check stops the server with `AUTH_REQUIRED` and exit code 5 before it answers anything. The variable's name is `NF_AUTH_` and the service's name in upper case, with each character other than a letter, digit or `_` written as `_`. Every tool call runs through the same runtime as `nf run`, with the budgets of `nf.yaml` and `--budget`, its restricted columns, field notes, trace tags and run folders, so each call that passes its argument checks is one run that `nf runs` lists.

The run of `describe` without a statement is the exception to the budgets. It reads the whole catalog one table at a time, because an adapter reads columns and keys one table at a time, so its statements, the catalog rows it reads and the size of its result grow with the number of tables rather than with the question. The server therefore runs it without a limit on statements, rows or result size, as `nf types` reads the catalog without one, and keeps only the `seconds` budget, which bounds the time it asks of the database. Its envelope reports these limits as 9007199254740991, the largest whole number JavaScript holds exactly. `search` keeps the budgets, because it is one [`catalog.search`](#catalog-content) call, which costs one statement however many tables it reads.

| Tool | Arguments | What it does |
|---|---|---|
| `guide` | `topic` (optional) | Returns the text of [`nf guide`](#nf-guide) for this server's sources, as Markdown: with no topic, the overview, and with a topic such as `local`, `catalog.profile`, `BUDGET_EXCEEDED` or `example revenue`, that part in full. Its overview describes the modes this server allows, its limits and runs folder, and its named tools and saved scripts. An unknown topic is refused with `USAGE` and the list of topics |
| `search` | `text` (required) | Looks for the whole text, with spaces at either end removed, as a substring in any case. It runs a script with every source that calls [`catalog.search`](#catalog-content) once, which looks at the tables of each source's default schema, their columns and the [accepted field notes](#field-notes), and leaves out a stale note. It returns `{ run, catalog, tools, scripts }`. `catalog` holds at most 50 rows `{ source, kind, schema, table, column, text }`: first the tables whose names hold the text (`kind: "table"`, `column: null`), then the columns (`kind: "column"`), then the notes (`kind: "note"`); `text` is the table's name, the column's name or the note's text. `tools` and `scripts` list the named tools and saved scripts whose name or description holds the text |
| `describe` | `source`, `tables`, `statement` (all optional) | Without `statement`, it runs a script that reads the catalog of the tables in the source's default schema, or of the tables named in `tables` by name or as `schema.name` in any case, and returns the TypeScript that `nf types` writes to `tables.d.ts` for them, as text, with the same keys, accepted field notes and restricted columns in its comments. A name that is not a table of the default schema is refused with `UNKNOWN_TABLE`, whose message lists the tables there. With `statement`, it describes the statement through the engine's parser without running it, and returns `{ run, source, columns }`. Giving both `tables` and `statement` is refused |
| `run` | `script` (required), `args`, `mode`, `source` | Runs the script with the arguments and returns its envelope as JSON text. `mode` is `observe` (the default) or `propose`, and `propose` is allowed only when the server started with `--mode propose`. `apply` is refused with a message that says a person applies the change from the CLI with `nf run --mode apply --approve <token>`. `source` is the default source, the first of the configuration when it is left out. The run configures only that source unless the script's `meta` sets `sources: "many"`, in which case it configures every source with that one as the default |
| `<named tool>` | The tool's parameters, as `listTools` gives them | Runs the named tool through `invokeTool`, with the identity of the `NF_AUTH_<SERVICE>` variables, and returns the run's envelope, whose `result` is the rows. The input schema leaves out a parameter that a token claim fills, and does not accept one |
| `<saved script>` | The script's `@param` arguments, or its `meta.args` | Runs the saved script in `observe` mode through `runSavedScript` and returns the run's envelope |

A tool result is marked with `isError: true` when the run's exit code is not 0, and its text is then the envelope with the run's `error`. The server checks each call's arguments before a run starts: `nf` checks them against the tool's input schema, refuses a call to a tool it does not offer, and refuses an empty `text`, `script` or `statement`, an empty `tables` list, an unknown `source` and a `mode` it does not allow. A refused call returns `isError: true`, and no run folder exists for it. Its text is JSON of the shape `{ "error": { "code", "message", "next", "see" } }`, with `BAD_ARGS` for a bad argument, `USAGE` for an unknown tool, `NO_SOURCE` for an unknown source, and `REFUSED` for `apply`, or for `propose` on a server started for `observe`. A tool's handler that fails with an error that is not one of nf's own, such as a saved script that can no longer be read, returns the same JSON with `INTERNAL`, whose `next` asks the agent to tell the person the tool's name and the message rather than a run id. A saved script that cannot be read is left out with a line on stderr, as `nf scripts` lists it with its error. A named tool or saved script whose name is `search`, `describe`, `run` or `guide`, or a saved script with the name of a named tool, stops the server at start with `BAD_CONFIG`.

The server sends MCP `instructions` of at most 2,000 characters, which a client gives its model: call `guide` first, write one script per question and call `run`, follow `error.next` but never work around a refusal or raise a budget to pass a limit, never apply a change but stop after `propose` with its token, affected rows and sample for the person, and report the answer with the run id. A client that cannot install a skill, such as Claude Desktop, gets the skill's rules this way. The `run` tool's description is generated from the script skeleton and the [script globals](#script-globals), so it lists every global.

## Run folders

The runs directory also holds `ledger.jsonl`, the [ledger of applied tokens](#the-ledger-of-applied-tokens), which all runs in that directory share. Each run keeps a folder `<runs dir>/<run id>/` with the script (`script.ts`), the journal of calls (`journal.jsonl`), references to the source snapshots, the connection identities and the default source (`source-refs.json`), the envelope (`result.json`) and the files `save()` wrote (`artifacts/<name>.ndjson`). Folders are created with mode 0700 and files with 0600, because the journal holds the rows the database returned. `--resume` and `--replay` read a run folder. A resumed run journals the answers it took from the earlier run, so it can itself be resumed or replayed, and a replay of a run that proposed or applied a change reports those changes again. Rows answered from the journal carry the `elapsedMs` of the run that journaled them, while their evidence entry shows `cached: true` and an `elapsed_ms` of 0.

Runs that use the same source name and dialect card share one `<runs dir>/sources/<sha256>/source.json`. A changed card gets a new snapshot so earlier runs replay with their original card. When copying a run for replay, copy the referenced snapshots with it. Earlier runs with cards in their own `sources.json` still work.

### Listing runs

`nf runs` reads the runs folder that `nf run` would use, and lists each run folder in it, newest first, leaving out other files such as the ledger. A run folder records neither when the run started nor its exit code, so `nf` takes `time` from the moment the run wrote its `script.ts`, and works out `exit` from the envelope in `result.json`: 0 when it is `ok`, and otherwise the exit code of its error code. A run that has not finished, or whose process stopped before it wrote its envelope, has `mode` and `exit` set to `null`, and `nf runs show` refuses it with `NO_SUCH_RUN`. `firstLine` is the script's first line that is not blank, cut at 120 characters.

## Listing sources

`nf sources` lists each source of `nf.yaml`, and each source of the MCP Toolbox files that `nf.yaml` or `--tools-file` names, with the file it comes from, its `type`, its `engine` and its conformance `level`. Without `--check`, `nf` connects to nothing, so it knows a level only from the [conformance report](#the-conformance-suite) that `nf adapter test` kept beside `nf.yaml`: `level` is the level the report's card declared, or `null` when the source has no report, and `engine` comes from `nf.yaml` or, for a connector, from the report. `conformance` is `"proven"` when the report shows that level reached, and for a `type: module` source, by the package and version installed now; otherwise it is `"declared"`. With `--check`, `level` and `engine` come from the card of the adapter that signed on, and `conformance` compares that card with the report. A source that sets a [block list](#block-lists) also has `block`, with its `statements` and `routines` as `nf` reads them.

Each source's `check` has `ok`, the reading `identity` (`user`, `safe`, `can_write` and `reasons`) once the source signed on, the `warnings` a run on the source would carry, and the `error` when the sign-on or the identity check failed, with its `code`, `message`, `next` and `see`, as every error that `nf` reports has them. The identity check is the one a run makes before its script starts: the adapter's contract version (`ADAPTER_CONTRACT`), an identity that can bypass read-only mode (`IDENTITY_UNSAFE`, unless the source sets `allowSpecialAuthorities`), and a reading identity that may write (`IDENTITY_MAY_WRITE`, unless the source sets `allowWritableReader`). `nf` closes each source before it checks the next.

## nf guide

`nf guide` prints, as Markdown on stdout, what an agent needs to write a script against this configuration, and exits 0. It finds `nf.yaml` as every other command does. Its default output holds, in this order:

1. How to run a script: the skeleton `nf run - --args '{...}' <<'EOF'`, the exit codes, and the envelope fields to read first, which are `ok`, `result`, `error.next`, `warnings` and `evidence`. The skeleton queries the example shop, and the PostgreSQL tests run it there as the guide prints it.
2. Each source, listed as `nf sources --check` lists it: its engine and, when `nf` signed on to it, the engine's version, its conformance level spelled out (such as "reads, describe and explain, propose"), its writer or none, how it folds unquoted names, its restricted columns, its dialect card's notes, and the SQL that `sql.id`, `sql.limit`, `sql.bucket` and `sql.decimal` become on it, rendered by the same code that renders a run's statements. A source that fails to sign on is listed with its error code and what to do next, and the rest of the guide still prints.
3. What a run allows: the modes, the limits in effect after `budget` in `nf.yaml`, the field notes folder and whether it exists, and the runs folder, which `--resume`, `--replay` and `save()` need. It says that `meta.budget` can only lower a limit and that a larger `--budget` is not the way past one, because the agent should restructure the script or tell the person how much the question needs.
4. The named tools and saved scripts, with their parameters, when there are any. A named tool whose name is not a JavaScript identifier, such as `revenue-by-region`, is written in the bracket form `tools["revenue-by-region"]({ ... })`, because `tools.revenue-by-region` would read as a subtraction.
5. The section `## Script globals`, with one line for each global and member: its signature and the first sentence of its doc comment.
6. The error index: each code with who fixes it, and for a code that the script fixes, the first sentence of what to do next. The codes that a person fixes or decides share one line per owner, because the agent's next step for each of them is to stop and tell the person what the message says; the failure's own `error.next` and `nf guide <CODE>` give the rest.
7. The topics, and the path of the bundled skill when the package has one.

It lists no tables, because a list of tables needs a scan of the catalog, which is slow on Db2 for i, and `catalog.search` finds a table already. It describes only what the configuration switches on: a source with no writer is described as read-only, a source with a writer on an MCP server that allows observe only is described as refusing `propose`, and a section for named tools or saved scripts appears only when there are some. The default output stays under 12,000 bytes on `examples/nf.yaml`. When it would pass that, the guide cuts the globals' lines shorter. When even the shortest lines do not fit, it lists the saved scripts by name only, because `nf scripts` (or, through MCP, each saved script's own tool) gives each one's description and parameters, and tries the globals' lines at each width again. Only when that does not fit either does it keep just the globals' signatures, because `nf guide <name>` prints each global's doc comment in full. On `examples/nf.yaml`, whose `scriptsDir` is `examples/scripts` with its 28 scripts, the default lists the saved scripts by name.

`nf guide <topic>` prints one part in full, and reads no `nf.yaml` and signs on to nothing. The topics are `script` (the whole of `spec/script.d.ts`), any global or member (such as `local`, `catalog.profile` or `budget`), `meta`, `envelope`, `errors`, any error code (its meaning, owner, exit code, what to do next, and the tested recovery examples in `examples/recover/<CODE>/`), `examples`, `example <name>` (one script of `examples/scripts/`), `commands`, and any command, which prints the same text as that command's `--help`. A name that is both a global and a command, such as `catalog`, `notes` or `sources`, prints both, the global first. An unknown topic stops with `USAGE`, and the message lists the topics.

`nf guide --all` prints the default output followed by the topics `script`, `errors`, `envelope`, `meta`, `examples` and `commands`, in at most 40,000 bytes. It leaves out the default's path of the bundled skill, because that path's length depends on where `nf` is installed and would otherwise decide which topics fit. The full `script.d.ts` replaces the default's section `## Script globals`, and the `errors` topic replaces its error index, because each holds everything the section it replaces lists. When the topics do not all fit, the guide takes them in that order, which puts first what a script needs most, lists the saved scripts by name only when that lets a topic fit, and names each topic that did not fit at the end instead of printing it. A section that a left-out topic would have replaced stays in the output. On `examples/nf.yaml` only `script` fits, because `spec/script.d.ts` with its doc comments and examples is about 29,000 bytes, so the output names the other five topics at its end. `--offline` signs on to nothing and takes each source's level from its [conformance report](#the-conformance-suite). `--source a,b` describes only those sources. When `nf` finds no `nf.yaml` and no file was named, the guide prints its static parts and a minimal `nf.yaml` to start from, and says where `nf` looked, as [Where nf finds nf.yaml](#where-nf-finds-nfyaml) describes; a file that `--config` or `NF_CONFIG` names and that does not exist fails with `NO_CONFIG` instead. The MCP server's `guide` tool returns the same text.

The guide reads `src/generated/surface.json`, which `npm run gen` writes from `spec/script.d.ts`, `src/cli/options.ts`, the error codes' documentation in `src/runtime/hints.ts`, the descriptions in `spec/envelope.schema.json` and the default limits. The same command writes the generated tables of this page, between `<!-- nf:gen NAME -->` and `<!-- /nf:gen -->`, and `npm run gen -- --check` fails with a diff when any of them differs from its source, as the unit tests do.

## The spec files

The contracts live in `spec/`. Two of them are TypeScript declarations: [spec/script.d.ts](../spec/script.d.ts) declares what a script sees, and [spec/adapter.d.ts](../spec/adapter.d.ts) declares what a database adapter implements. The adapter contract is version 1.1. Version 1.1 added three optional members that [restricted columns](#restricted-columns) need: a result column's `origin`, the card's `features.columnOrigin`, which states that the adapter fills it, and the card's `exposing` lists. The PostgreSQL adapter implements 1.1, and `nf` still accepts an adapter that states 1.0. The other four are JSON Schemas (draft 2020-12), so that a program in any language can check the documents they describe.

| File | What it describes |
|---|---|
| [spec/envelope.schema.json](../spec/envelope.schema.json) | The envelope that every run prints and, by default, keeps as `result.json` |
| [spec/card.schema.json](../spec/card.schema.json) | A dialect card, which is `DialectCard` in `adapter.d.ts`: the engine's contract version, conformance level, parameter style, quoting, features, guard lists, the `exposing` lists of contract 1.1 and engine-specific extensions. A script reads it as `source(name).card`, and journaled runs share a snapshot of it in the runs directory’s `sources/` folder |
| [spec/bridge.schema.json](../spec/bridge.schema.json) | The messages between the script's prelude, which runs inside the sandbox, and the host: the request of each kind of call (`sql`, `catalog`, `describe`, `explain`, `propose`, `apply`, `tool`, `load`, `save` and `note`) with its answer or error, and the `info`, `budget`, `phase` and `log` messages. A second language binding of the script API is written against this file |
| [spec/note.schema.json](../spec/note.schema.json) | A field note: what a run learned about one table or column, the evidence refs behind it, its status (`proposed`, `accepted`, `rejected` or `stale`), the run that proposed it, who accepted it and when, and a digest of the subject's columns that marks the note stale when they change. [Field notes](#field-notes) describes how runs and `nf notes` use it |

The tests check the fake and PostgreSQL adapters' cards against `card.schema.json`, and every message that passes between the prelude and the host, in the unit tests and the PostgreSQL tests alike, against `bridge.schema.json`.

## Use nf as a library

A program can run scripts itself, without the `nf` command, by importing the package `normalform`. The package is private and not published to npm, so install it from a tarball that `npm pack` makes in a checkout where `npm run build` has run. Its main entry exports these functions, with their TypeScript types:

| Export | What it does |
|---|---|
| `run(options)` | Runs one script and resolves to `{ exit, envelope }`. `options` takes the script's text, its `args`, the `sources` as a map from name to `{ connect, allowWritableReader?, allowUnsafeIdentity? }`, the `mode`, `approve`, `budget`, `runsDir` (or `null` for no run folder), `storeResult`, `resume`, `replay`, `progress` and `traceTags` |
| `connectPostgres(config)` | Signs on to PostgreSQL with the fields of a `type: postgres` source and resolves to an adapter |
| `connectMapepire(config)` | Signs on through the Mapepire server with the fields of a `type: mapepire` source |
| `runConformance(options)` | Runs the [conformance suite](#the-conformance-suite) and resolves to its report |
| `loadConfig(path?)`, `resolveSource(config, name)` | Read `nf.yaml` as the CLI does, and fill in one source's environment variables |

The entry also exports the types of [spec/adapter.d.ts](../spec/adapter.d.ts), such as `Adapter` and `DialectCard`, and the run's types, such as `RunOptions` and `Envelope`. The files of `spec/` are available as `normalform/spec/<file>`. A script's globals are declared in `spec/script.d.ts`, which declares globals rather than exporting them, so `nf types` writes it beside your scripts instead.

```ts
import { readFile } from "node:fs/promises";
import { connectPostgres, loadConfig, resolveSource, run } from "normalform";

const config = loadConfig("nf.yaml");
const shop = resolveSource(config, "shop");
const { exit, envelope } = await run({
  script: await readFile("revenue.ts", "utf8"),
  args: { year: 2025 },
  sources: { shop: { connect: () => connectPostgres(shop) } },
  runsDir: null,
});
```
