# Reference

This page lists every command, option, setting, limit and code of `nf` 0.1.0. For a first run, start with the [README](../README.md).

## Commands

| Command | What it does |
|---|---|
| `nf run <script.ts>` | Runs a script and prints its envelope. Use `-` to read the script from stdin |
| `nf check <script.ts> [--args json]` | Reads the script's `meta` and checks the arguments against `meta.args`. Connects to nothing |
| `nf catalog [table] [--source s] [--schema s]` | Prints the source's card, identity, schemas and tables, or the columns and keys of one table |
| `nf types [--source s] [--schema s] [--out dir] [--scripts dir]` | Writes `script.d.ts`, `tables.d.ts` and `tsconfig.json` to `--out` (default `.nf/types`). The tsconfig checks the scripts in `--scripts` (default `scripts`) |
| `nf --version`, `nf --help` | Prints the version, or the usage |

stdout carries one JSON document and nothing else. Progress lines go to stderr.

## Options of `nf run`

| Option | Default | Meaning |
|---|---|---|
| `--config <file>` | `./nf.yaml`, or `$NF_CONFIG` | The configuration file |
| `--source <a,b>` | The first source in the file | The sources the run may use. The first is the one `sql` and `catalog` use |
| `--args <json \| @file>` | `{}` | The script's arguments, checked against `meta.args` before anything is sent |
| `--mode <mode>` | `observe` | `observe`, `propose` or `apply` |
| `--approve <t1,t2>` | None | Change tokens that may be applied. Used only in `apply` mode |
| `--budget <k=v,...>` | See [Budgets](#budgets) | Sets limits. It can only lower a limit that `nf.yaml` sets |
| `--resume <run id>` | None | Answers each call that succeeded in the earlier run from its journal, and sends the rest |
| `--replay <run id>` | None | Sends nothing. Answers every call from the earlier run's journal, and fails on a call it does not have |
| `--runs-dir <dir>` | `~/.nf/runs`, `$NF_RUNS_DIR`, or `runsDir` in `nf.yaml` | Where run folders are kept |
| `--no-journal` | Off | Keeps no run folder, so the run cannot be resumed or replayed and `save` fails |
| `--quiet` | Off | No progress lines |
| `--compact` | Off | Prints the envelope on one line |

## nf.yaml

| Field | Meaning |
|---|---|
| `sources.<name>.type` | `postgres`, the only type in 0.1.0 |
| `sources.<name>.url` | A connection URL. The fields below override its parts |
| `sources.<name>.host`, `port`, `database` | Where the database is |
| `sources.<name>.user`, `password` | The reading identity |
| `sources.<name>.ssl` | `true`, or the TLS options node-postgres takes |
| `sources.<name>.writer.user`, `writer.password` | The identity for `propose` and `apply`. Without it the source is read-only (conformance level 2) |
| `sources.<name>.statementTimeoutMs` | The longest one statement may run. Default 30000 |
| `sources.<name>.poolSize` | Connections on the read path. Default 4 |
| `sources.<name>.connectTimeoutMs` | How long to wait for a connection |
| `sources.<name>.allowWritableReader` | `true` lets the reading identity hold write privileges. Default `false`. See [security](security.md) |
| `runsDir` | Where run folders are kept, relative to the file |
| `budget` | Ceilings for the [budgets](#budgets), with the same keys |

Any value can name an environment variable as `${NAME}`, or `${NAME:-default}` with a default. A variable that is unset and has no default stops the command with exit code 2.

## Script meta

| Field | Required | Meaning |
|---|---|---|
| `name` | Yes | Kebab-case, such as `revenue-by-region` |
| `description` | Yes | What the script answers |
| `whenToUse` | No | When an agent should pick this script |
| `phases` | No | A list of `{ title, detail? }` that `phase()` calls refer to |
| `args` | No | A JSON Schema for the arguments |
| `returns` | No | A JSON Schema the return value must match |
| `sources` | No | `"one"` (default) or `"many"`. A script that declares one source refuses to run with several configured |
| `budget` | No | Lower limits for this script. It cannot raise the run's limits |

## Budgets

| Key | Default | What it counts |
|---|---|---|
| `statements` | 200 | Statements sent, including describe and explain |
| `rows` | 100000 | Rows read across the run |
| `seconds` | 120 | Wall-clock time of the run. Reaching it cancels the statements in flight on the server |
| `estimatedRows` | None | Refuses a statement whose optimizer estimate is larger, before it runs |
| `resultBytes` | 1000000 | The size of the returned value as JSON |

Each call returns at most 1000 rows unless it sets `.opts({ limit })`. A result cut by that limit has `truncated` set to `true`. A result cut by the `rows` budget ends the run instead.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | The script returned a result |
| 1 | The script failed: an exception, an unknown column, a CPU, memory or stack limit, or a result that does not match `meta.returns` |
| 2 | Usage: a bad script, `meta`, arguments, configuration or run id |
| 3 | A query failed and the script did not handle it |
| 4 | A statement or action was refused by the run mode, the engine's read-only mode or the identity's privileges |
| 5 | Sign-on failed, or the identity was refused |
| 6 | A budget was spent |
| 7 | An approval is missing, the token was already applied, or the change no longer matches its proposal |

## Error codes

The envelope's `error.code` is one of these.

| Code | Exit | Meaning |
|---|---|---|
| `UNKNOWN_COLUMN`, `UNKNOWN_TABLE` | 3 | The statement names something that does not exist. `candidates` lists real names |
| `SYNTAX`, `TYPE`, `TIMEOUT`, `OTHER` | 3 | Syntax error, type error, statement deadline reached, or another database error |
| `REPLAY_MISS` | 3 | A replay met a call its journal does not have |
| `REFUSED` | 4 | The run mode does not allow the call, or the source has no writer |
| `READ_ONLY` | 4 | The engine refused a write on the read path |
| `DENIED` | 4 | The identity lacks the privilege |
| `IDENTITY_UNSAFE` | 5 | The reading identity can bypass read-only: a superuser, or a member of `pg_execute_server_program`, `pg_read_server_files` or `pg_write_server_files` |
| `IDENTITY_MAY_WRITE` | 5 | The reading identity holds write privileges and `allowWritableReader` is not set |
| `BUDGET_EXCEEDED`, `ESTIMATE_EXCEEDED`, `TIME_EXCEEDED` | 6 | A budget is spent |
| `APPROVAL_REQUIRED` | 7 | The change was not proposed in this run, its token is not approved, or it was already applied |
| `CHANGE_DRIFTED` | 7 | The change touched other rows than when it was proposed, so it was rolled back |
| `SCRIPT_ERROR`, `SCRIPT_UNKNOWN_COLUMN`, `SCRIPT_CPU_LIMIT`, `SCRIPT_MEMORY_LIMIT`, `SCRIPT_STACK_LIMIT`, `RESULT_INVALID` | 1 | The script failed |
| `BAD_SCRIPT`, `SCRIPT_SYNTAX`, `SCRIPT_BAD_STATEMENT`, `BAD_META`, `BAD_ARGS`, `BAD_CONFIG`, `NO_CONFIG`, `NO_SOURCE`, `TOO_MANY_SOURCES`, `BAD_RUN_ID`, `NO_SUCH_RUN`, `BAD_ARTIFACT_NAME` | 2 | Usage |

A refusal or a spent budget ends the run even when the script catches the exception. A failed query inside `parallel` or `pipeline` becomes `null` instead, and the run continues.

## The envelope

[spec/envelope.schema.json](../spec/envelope.schema.json) is the full schema.

| Field | Contents |
|---|---|
| `ok` | `true` when the script returned a result |
| `script` | The script's name, its SHA-256 and the copy kept in the run folder |
| `run` | The run id, mode, elapsed time, and the run it resumed or replayed |
| `sources` | Each source's engine, version, conformance level, identity and read-only mechanisms |
| `result` or `error` | The return value, or the error with its code, statement reference and line |
| `evidence` | One entry per call: the statement, its canonical form, parameters, rows, timing, and whether it came from the journal |
| `changes` | One entry per proposed change: its token, verb, table, affected rows and whether it was applied |
| `artifacts` | Files the script saved with `save()` |
| `warnings` | Things the caller should know, such as a reading identity that may write |
| `budget` | Each limit and how much of it the run spent |

## Run folders

Each run keeps a folder `<runs dir>/<run id>/` with the script, the journal of calls, the sources' cards and the result. Folders are created with mode 0700 and files with 0600, because the journal holds the rows the database returned. A run folder is what `--resume` and `--replay` read.
