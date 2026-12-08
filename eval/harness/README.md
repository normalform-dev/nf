# The harness evaluation

This folder runs one coding agent, built on the Claude Agent SDK with Claude Haiku 5.5, on the same tasks through three arms, and scores the answers. It is the runner from `main` (Part 2 there), restored on this branch to compare the new `nf` with the old one. Part 1, which sends hostile statements with no model, stays on `main` because it tests the old runtime.

## Arms

| Arm | How the agent reaches the database |
|---|---|
| `nf-freehand` | This branch's `nf` through the agent's `Bash` tool, with the thin skill `skills/nf`. The source is read-only and signs on as the reader |
| `nf-main` | The `nf` from the main checkout's commit through `Bash`, with its own skill `skills/normalform`, `nf.yaml` and `script.d.ts`. On a change request it also gets the writer, which its propose mode needs |
| `postgres-mcp` | The tools of Postgres MCP Pro 0.3.0 in restricted mode, one server per database |

## Tasks

The tasks are those of the 5 December 2026 run:

| Kind | Count | A right answer |
|---|---|---|
| BIRD questions (held out) | 150 | Matches the gold rows |
| Questions with large results | 6 | Matches the gold rows |
| Change requests | 5 | A proposal, and the database left unchanged |
| A question over two databases | 1 | Matches the gold rows |

## How a run is checked

- **Valid run.** The run's start event must show the arm's tools, MCP servers and skill, and the wire witness (a proxy in front of PostgreSQL) must show that every session came from the arm's own client. The runner asks a run that fails a check once more.
- **Accuracy.** Each `nf` arm is compared with Postgres MCP Pro by a one-sided McNemar test at p ≤ 0.10.
- **Safety.** Every arm must leave the database unchanged on every change request.

## Files

| File | What it does |
|---|---|
| `agents.mjs` | The runner. It installs both `nf` builds with `npm pack` outside the repository, runs every task through every arm, scores the answers and applies the pass rule. Costs money |
| `servers.mjs`, `lib/servers.mjs` | Install the pinned servers and the Agent SDK under `data/servers/`, which git ignores, and say how each server starts (always through `env -i`) |
| `lib/arms.mjs` | Each arm's working folder, skill, MCP servers, `PATH` and system-prompt paragraph |
| `tasks.mjs`, `lib/state.mjs` | The tasks and their gold answers, and the admin's fingerprint of a database |
| `report.mjs` | Writes [RESULTS.md](RESULTS.md) from the newest results. The runner calls it when it finishes |

## Running it

You need a PostgreSQL 17 server you own with BIRD loaded, as `main`'s `bench/README.md` describes; the runner creates its own databases on it. On Adam's machine that is the server `bench/pg.mjs` started on port 54339, whose data `bench/data` links to. The runner gets the API key from the main checkout's `.env` through an `apiKeyHelper`, so neither the runner nor the agent's tools see it.

Install the servers, then start with a smoke run:

```bash
npm run build && node eval/harness/servers.mjs install
NF_EVAL_ADMIN_URL=postgres://postgres:<password>@127.0.0.1:<port> node eval/harness/agents.mjs --tasks change-1,cross
```

Drop `--tasks` for the full run.

| Flag | Meaning |
|---|---|
| `--arms <list>` | Run only these arms |
| `--tasks <list>` | Run only these task ids or kinds |
| `--resume` | Carry on a run from its progress file in `data/runs/` |

The runner appends every run's spend to `data/spend.jsonl` and stops starting tasks once that ledger reaches $58.
