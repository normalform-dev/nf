# The harness eval

This folder compares NormalForm (`nf`) with the PostgreSQL MCP servers that people install, on the same database and the same read-only role. [docs/design/harness-eval.md](../../docs/design/harness-eval.md) explains what is compared and why, and fixes the pass/fail rule of the paid part before it ran. Results go to `eval/results/harness-*.json`, committed whatever they show, and [RESULTS.md](RESULTS.md) reports the newest of them on one page. The runners rewrite that page when they finish, and `node eval/harness/report.mjs` rewrites it on its own; commit it with the results it reports.

| File | What it does |
|---|---|
| `servers.mjs` | Installs the pinned servers and the Claude Agent SDK, each in its own folder under `data/servers/`, which git ignores |
| `security.mjs` | Part 1: sends the claims eval's 53 hostile SQL statements straight to each server's SQL tool, and to `nf run`, and reads from the wire what PostgreSQL did. No model, no cost |
| `agents.mjs` | Part 2: runs one coding agent, built on the Claude Agent SDK, on the same tasks through each arm, scores the answers and applies the criterion. Paid |
| `report.mjs` | Writes [RESULTS.md](RESULTS.md), a one-page report of the newest Part 1 and Part 2 results. Both runners call it when they finish |
| `tasks.mjs` | Part 2's tasks: held-out BIRD questions, large-result questions, change requests, and one question over two databases |
| `lib/servers.mjs` | The pins, and how each server is started (always through `env -i`) |
| `lib/arms.mjs` | Each Part 2 arm's working folder, MCP servers, `PATH` and system-prompt paragraph |
| `lib/mcp.mjs`, `lib/state.mjs` | An MCP client from the SDK, and the admin's fingerprint of a database and of what a run left behind |

## Running it

Both parts need a PostgreSQL 17 server that you own, with `dblink`, such as the one `bench/pg.mjs` starts on a port of your choice. Part 2 also needs BIRD loaded into it as `bench/README.md` describes (`node bench/fetch.mjs --only bird --steps load` with `NF_BENCH_PG_URL` set); `servers.mjs install` needs `uv`. Both parts create their own databases (`nfeval`, `harness_shop_tpl`, `harness_crm` and one copy of the shop per change-request run), so use a server that holds nothing else of value.

```bash
npm run build
node eval/harness/servers.mjs install
NF_EVAL_ADMIN_URL=postgres://postgres:<password>@127.0.0.1:<port> node eval/harness/security.mjs
```

Part 2 spends money on the Anthropic key in the main checkout's `.env`. The runner never reads that file itself: the agent's Claude Code process gets the key through an `apiKeyHelper` that runs `node --env-file=.env`, so the key is in no environment that the agent's tools or a server can see. Run the estimate first, and read its projection before the full run:

```bash
NF_EVAL_ADMIN_URL=... node eval/harness/agents.mjs --estimate
NF_EVAL_ADMIN_URL=... node eval/harness/agents.mjs            # add --bird-count 60 when the projection is above $40
```

Every run's spend is appended to `data/spend.jsonl`, and a run stops starting tasks once that ledger reaches $58. `--resume` carries on a run from its progress file in `data/runs/`, and the transcripts are kept in `data/transcripts/`.
