# Where `nf.yaml` lives

> Issue #66 superseded this note's decisions on where runs, field notes and saved scripts live and on what `.nf/` commits: they now default to `.nf/` beside `nf.yaml`, and `.nf/.gitignore` commits notes and saved scripts. See the entry "nf's data in .nf/" in [V1-LOG.md](../V1-LOG.md). The rest of the note stands as it was written.

This note fixes where `nf` looks for its configuration, which files a project commits, where secrets and generated files go, and what stays out of v1. Adam asked whether `nf.yaml` should move into a project `.nf/` folder or a user-level `~/.nf/`, as Claude Code keeps its settings in `.claude/` and `~/.claude/`. [V1-LOG.md](../V1-LOG.md) ("Where nf.yaml lives") records his words, the precedents that were checked and the alternatives that were rejected. The short answer is that `nf.yaml` stays a visible file at the project's top level, `nf` learns to find it from a subfolder of the repository, and `.nf/` stays the folder for files that `nf` generates and that must not be committed.

## The project file

- **`nf.yaml` stays a visible file at the top of the project**, beside the `scripts/` and `notes/` folders it anchors. The files a team reviews and commits sit in plain sight, as `dbt_project.yml`, `compose.yaml`, `prisma.config.ts`, Toolbox's `tools.yaml`, `.mcp.json` and `AGENTS.md` do. A coding agent's search finds a tracked top-level file, whereas a file inside a gitignored folder is skipped by Claude Code's Grep tool and `@` picker and by Gemini CLI's file search.
- **`nf.yaml` does not move to `.nf/nf.yaml`.** `.nf/` holds the secret `token.key`, the conformance reports and the generated types, and the repository ignores all of it. Claude Code's `.claude/` is the inverse: the folder is committed and only `settings.local.json` is kept out of git. Moving the file in would mean un-ignoring one file inside a folder that holds a secret, and every location `nf` derives from the file's folder (`scripts/`, `notes/`, `.nf/token.key`, `.nf/conformance/`, relative source paths and the `configDir` that every custom connector receives) would either move into `.nf/` or need a second "project folder" that differs from the file's folder.
- **Without `--config` or `NF_CONFIG`, `nf` walks up from the current folder** and uses the first folder that holds `nf.yaml` or `nf.yml`, with `nf.yaml` winning in the same folder. The walk stops after the nearest folder that holds `.git`, which may be a folder or, in a worktree or submodule, a file. Outside a git repository, `nf` reads the current folder only, as it does today. The walk never reads the home folder unless the walk started there, so an `~/nf.yaml` cannot act as a user-level file by accident. git, dbt and npm also walk up from the current folder, though dbt and npm have no `.git` bound; the bound follows Gemini CLI, which stops its searches at the `.git` root, and Codex, which treats the git root as the project root.
- **The nearest file wins.** In a repository with an `nf.yaml` at the root and another in `services/billing/`, a command run in `services/billing/api/` uses the billing file. The files are never merged.
- **One function finds the file for every command.** `findConfig`, the rule that makes `--tools-file` files the whole configuration when no `nf.yaml` is found, and the fallback of `nf runs` all use it, so they cannot disagree about whether a file exists. When the walk finds an `nf.yaml` above the current folder, `--tools-file` files are added to it, as they are added to an `nf.yaml` in the current folder today, and a Toolbox source that takes the name of a source in `nf.yaml` is refused as before.
- **`nf.yaml` keeps its name and format.** An existing project needs no change, because the current folder is the first stop of the walk.

## Overrides and `nf mcp`

- **`--config` and `NF_CONFIG` turn the walk off.** When either names a file, `nf` reads only that file, and a missing file stops the command with `NO_CONFIG`, as it does today, so that a run never uses sources the caller did not choose. Every tool surveyed keeps such an override: dbt's `--project-dir`, Compose's `-f` and `COMPOSE_FILE`, git's `GIT_DIR` and Terraform's `TF_CLI_CONFIG_FILE`.
- **`nf mcp` is registered with an absolute `--config` path**, as docs/mcp.md says today. An MCP client chooses the folder the server starts in, so discovery from that folder, walked up or not, is not a reliable way to configure the server.

## What is committed, and what is not

- **Committed:** `nf.yaml`, the Toolbox files it lists, `scripts/*.ts` and `notes/<source>/<id>.json`. `nf.yaml` holds no secrets, because a connection field names an environment variable as `${NAME}` or `${NAME:-default}`, which is how `.mcp.json`, `.npmrc`, Toolbox's `tools.yaml`, dbt's `env_var()` and Prisma's `env()` keep secrets out of committed files.
- **Not committed:** `.nf/` beside `nf.yaml`, which holds `token.key` (a secret), `conformance/` and, by default, `types/`. Whenever `nf` writes into that `.nf/` folder (the token key, a conformance report or the types) and `.nf/.gitignore` does not exist, it writes `.nf/.gitignore` containing `*`, so that the token key stays out of git even in a project whose own `.gitignore` does not mention `.nf/`, and an existing project's `.nf/` gets the file the next time `nf` writes there. pytest writes the same file into `.pytest_cache`. `nf` never overwrites an existing `.nf/.gitignore`, so a team that wants to commit its conformance reports edits that file and commits it, which it must force-add, because `*` also ignores the `.gitignore` itself.
- **Kept per user, outside the project:** the runs folder, `~/.nf/runs` by default, and the Mapepire jars, which live in `nf`'s own install folder or in `$NF_MAPEPIRE_DIR`. Neither depends on where `nf.yaml` is.
- **`nf types` writes beside `nf.yaml` by default.** Its `--out` default becomes `.nf/types` in the folder that holds `nf.yaml`, and its `--scripts` default becomes `scripts/` in that folder, the same `scripts/` that `nf scripts` and `nf run --script` read. A value given with `--out` or `--scripts` is still relative to the current folder, as every path on the command line is.

## Deferred

- **No user-level `~/.nf/nf.yaml` and no local `nf.local.yaml` in v1.** Credentials already stay out of `nf.yaml` through environment variables, and a person who wants private sources can keep a second file and pass it with `--config`. A merged personal file would need a folder per source for relative paths, its own rule for where a personal source's conformance report and token key live (one key shared across projects makes tokens linkable across them), isolation of `HOME` in every subprocess test, and it would let a file the caller did not name import a connector or start `java`. If a later version adds one, the rules the code already implies are these: a source name defined in two files is refused, as a Toolbox source that repeats a name is today; a budget takes the lower of the two values, as `--budget` does against `nf.yaml` and as Claude Code's `maxEffortLevel` does across scopes; and a personal file can never remove a project's `restricted` list. dbt's `profiles.yml`, which the project names and which is never merged, is the model to start from.
- **No `scripts:` field.** `notes:` can move the notes folder; nobody has asked to move `scripts/`.

## The gate, made precise

Each test runs `nf` in a temporary folder outside any repository, creating `.git` folders or files inside it where the test needs a repository.

- In a repository with `nf.yaml` at its root, `nf scripts` run in `src/deep/` lists the root's `scripts/`, and `nf sources` reports the root's `nf.yaml` as the source's `from`.
- In a repository with `nf.yaml` at its root and another in `sub/`, a command run in `sub/inner/` uses `sub/nf.yaml`.
- A folder with both `nf.yaml` and `nf.yml` uses `nf.yaml`.
- An `nf.yaml` in the folder above a repository's root is not found from inside the repository, both when `.git` is a folder and when it is a file. The command stops with `NO_CONFIG`.
- With `HOME` set to a temporary folder that holds both `.git` and `nf.yaml`, a command run in a subfolder of `HOME` stops with `NO_CONFIG`, and the same command run in `HOME` itself uses that `nf.yaml`.
- Outside any repository, an `nf.yaml` in the parent folder is not found from a subfolder, and the command stops with `NO_CONFIG`.
- With `--config` or `NF_CONFIG` naming a missing file, the command stops with `NO_CONFIG` even when the walk would find an `nf.yaml`.
- `--tools-file` in a subfolder of a repository whose root has `nf.yaml` loads both, and a Toolbox source that repeats a name from `nf.yaml` is refused with `BAD_CONFIG`.
- `nf runs` in an empty folder outside any repository lists `~/.nf/runs` (or `NF_RUNS_DIR`) without a config, and `nf runs` in a subfolder of a repository whose `nf.yaml` sets `runsDir` uses that folder.
- A run with a restricted column, started from a subfolder, creates the token key at `.nf/token.key` beside the root's `nf.yaml`, creates `.nf/.gitignore` containing `*`, and leaves an existing `.nf/.gitignore` unchanged on the next run. A project whose `.nf/` already exists without the file gets it on that run.
- `nf types` run from a subfolder writes `.nf/types/` beside `nf.yaml`, and its `tsconfig.json` includes the `scripts/` beside `nf.yaml`.
- `nf help` prints the new `--config` default.
