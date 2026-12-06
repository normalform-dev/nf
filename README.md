# NormalForm (`nf`)

NormalForm lets an AI agent answer a question about a SQL database by writing one short TypeScript script, instead of sending one SQL statement per turn. The `nf` command runs the script in a sandbox, checks every database call it makes, and prints one JSON document, the envelope, that holds the answer together with every statement that produced it. By default a run only reads, and a change to data happens only after a person approves it.

## An example

This script answers "what did each region sell in 2025, and what share of its orders came back?" against the sample shop database that the [quick start](#quick-start) sets up. It sends two statements at once and combines their rows in ordinary TypeScript:

```ts
export const meta = {
  name: "region-report",
  description: "Revenue and share of returned orders for each region in one year",
  args: { type: "object", required: ["year"], properties: { year: { type: "integer" } } },
} satisfies ScriptMeta;

export default async function (args: { year: number }) {
  const from = `${args.year}-01-01`, to = `${args.year + 1}-01-01`;
  const [revenue, returns] = await parallel([
    () => sql<{ region: string; revenue: string }>`
      SELECT r.name AS region, ${sql.decimal(sql`SUM(l.amount)`, 2)} AS revenue
      FROM order_lines l JOIN orders o ON o.id = l.order_id
      JOIN customers c ON c.id = o.customer_id JOIN regions r ON r.id = c.region_id
      WHERE o.order_date >= ${from} AND o.order_date < ${to}
      GROUP BY r.name ORDER BY r.name`.opts({ label: "revenue by region" }),
    () => sql<{ region: string; returned: number; orders: number }>`
      SELECT r.name AS region, COUNT(*) FILTER (WHERE o.status = 'returned') AS returned, COUNT(*) AS orders
      FROM orders o JOIN customers c ON c.id = o.customer_id JOIN regions r ON r.id = c.region_id
      WHERE o.order_date >= ${from} AND o.order_date < ${to}
      GROUP BY r.name ORDER BY r.name`.opts({ label: "returns by region" }),
  ]);
  return revenue.map((r, i) => ({
    region: r.region,
    revenue: r.revenue,
    returnedPct: Math.round((100 * returns[i].returned) / returns[i].orders),
  }));
}
```

The script imports nothing, because `sql`, `parallel` and the other names it calls are globals that `nf` provides, and `nf guide script` lists every one of them. A plain value inside `${...}`, such as `from`, reaches the database as a parameter rather than as text spliced into the SQL, and `sql.decimal` is a fragment that `nf` writes in the source's own dialect. Once the quick start has the sample database running, save the script as `region-report.ts` at the top of your clone and run it from there with the year as its argument:

```bash
nf run region-report.ts --config examples/nf.yaml --args '{"year":2025}'
```

On stderr, `nf` prints one progress line per statement. On stdout it prints the envelope, shortened here, with the script's result, the evidence for each statement and what the run spent of its budgets:

```json
{
  "ok": true,
  "run": { "id": "run_8e0fd3730114", "mode": "observe", "elapsed_ms": 118 },
  "result": [
    { "region": "Central", "revenue": "1463915.10", "returnedPct": 21 },
    { "region": "East", "revenue": "1619740.69", "returnedPct": 21 },
    ...
  ],
  "evidence": [
    { "ref": "q1", "label": "revenue by region", "statement": "SELECT r.name AS region, CAST(SUM(l.amount) AS DECIMAL(38, 2)) ...", "params": ["2025-01-01", "2026-01-01"], "rows": 5 },
    { "ref": "q2", "label": "returns by region", "statement": "SELECT r.name AS region, COUNT(*) FILTER ...", "rows": 5 }
  ],
  "budget": { "statements": { "total": 200, "spent": 2 }, "rows": { "total": 100000, "spent": 10 }, ... }
}
```

A few other commands cover the rest of the work:

| Command | What it does |
|---|---|
| `nf guide` | Prints, as Markdown, what a script writer needs for this configuration: the sources, the limits, every script global and every error code. An agent reads it before its first script |
| `nf catalog [table]` | Lists the tables of a source, or one table's columns and keys |
| `nf run - --args '...'` | Runs a script piped on stdin, which is how an agent usually runs one |
| `nf run <script> --mode propose` | Tries a change in a transaction that is rolled back, and prints a token that a person approves with `--mode apply --approve <token>` |
| `nf runs`, `nf runs show <run id>` | Lists earlier runs, or prints one run's envelope again |
| `nf mcp` | Serves the same runs to an MCP client as the tools `guide`, `search`, `describe` and `run` |

The [reference](docs/reference.md#commands) lists every command and option.

## Quick start

NormalForm is not published to npm, so you install `nf` from a clone of this repository. You need Node.js 22.18 or later, Podman or Docker with the compose plugin for the sample database, and read access to this private repository, through `gh auth login` or an SSH key.

Clone the repository, build `nf`, and put the `nf` command on your PATH:

```bash
git clone https://github.com/normalform-dev/nf.git
cd nf && npm ci && npm run build && npm link
```

`nf --version` now prints `{"version": "0.1.0"}` in any folder.

Next, let a coding agent such as Claude Code set up the rest and show you around. Start the agent in the `nf` folder you just cloned and paste this prompt:

```text
Set up NormalForm (nf) in this folder and show me how it works. This folder is a clone of the NormalForm repository, and `nf` is already on my PATH.

1. Install the NormalForm skill: link skills/normalform into ~/.claude/skills/normalform, as docs/guides/coding-agents.md shows. A newly linked skill may load only in the next session, so read skills/normalform/SKILL.md now and follow it for the rest of this session.
2. Start the PostgreSQL test server with the sample shop database: run `npm run db:up && npm run db:seed`, which needs Podman or Docker.
3. Work through docs/quickstart.md step by step, running each command, and tell me if any output differs from what the page shows.
4. Give me a tour of the nf CLI and its capabilities, running each step against the sample shop with `--config examples/nf.yaml`: `nf guide`, `nf catalog`, a question you answer with one script of your own, the envelope and its evidence, `nf runs`, the budgets, restricted columns, field notes, a proposed change that you stop at with its token (never apply it), and `nf mcp`. Explain in a sentence or two what each step shows.
```

To do the same by hand, follow the [quickstart](docs/quickstart.md), which starts the sample database, checks that `nf` can connect to it, and runs the first script.

## Use it from a coding agent

The recommended way to give an agent NormalForm is the [`normalform` skill](skills/normalform/SKILL.md), a folder of instructions that teaches an agent such as Claude Code to read `nf guide` first, answer with one script, and stop at a proposed change for a person to apply. The agent then runs `nf` from its shell. An MCP client that cannot install a skill, such as Claude Desktop, can use `nf mcp` instead, which serves the same runs as tools, refuses apply mode, and gives the agent the skill's rules in its instructions.

[Give a coding agent NormalForm](docs/guides/coding-agents.md) installs the skill and compares the two ways, and [Use nf from an MCP client](docs/mcp.md) registers `nf mcp` with a client.

## How it works

A script asks for rows with the `sql` tag, combines them in TypeScript, and returns a result. It runs in a QuickJS sandbox, so it has no network, file system or clock of its own. Every call leaves the sandbox through one checkpoint, the bridge, which enforces the run's mode and budgets and records the call as evidence:

```mermaid
sequenceDiagram
  participant A as Agent
  participant N as nf (sandbox and bridge)
  participant P as PostgreSQL (read-only identity)
  A->>N: nf run region-report.ts --args '{"year":2025}'
  N->>P: SELECT ... (in a read-only transaction)
  P-->>N: rows
  N->>P: SELECT ... (a second statement, in parallel)
  P-->>N: rows
  N-->>A: envelope: result, evidence, budget
```

The rest of the docs use these terms:

- **Run mode.** The person or program that starts a run chooses `observe`, which only reads and is the default, `propose`, which tries a write and rolls it back, or `apply`, which commits a change whose token a person approved. The script cannot change its mode.
- **Envelope.** The JSON document that a run prints on stdout. It holds the result or the error, each statement with its row count, the sources and identities the run signed on as, any warnings, and what the run spent of each budget. Every error in it says in `next` what to do about it.
- **Budgets.** Limits on the statements, rows, seconds, result size and file bytes that one run may spend. A run that reaches one stops, and a script can only lower them.
- **Journal.** Each run keeps a folder with its script and a journal of what every call returned, so a fixed script can [resume](docs/guides/resume-and-replay.md) without resending the calls that worked, and a reported answer can be checked by replaying the journal.
- **Source.** A database that a script may use, defined in `nf.yaml` with a reading identity and, if changes are allowed, a writing one. A source can list [restricted columns](docs/security.md#restricted-columns), whose values reach the script only as keyed tokens.

## When it fits

NormalForm fits when an agent answers questions about a database that it should not change on its own, and someone needs to see where each answer came from. It suits questions that take several statements, such as a breakdown with a ranking, because one script sends them all in one run.

It does not fit every database job:

- Bulk exports and data loads belong to the database's own tools, because each run stops at its row and byte budgets.
- An application that must write without a person's approval cannot use `apply`, because only an approved token commits a change.
- Restricted columns keep values out of an honest script's results but cannot stop a script written to extract them, so revoke a secret column in the database itself, as [Security](docs/security.md) explains.
- NormalForm ships an adapter for PostgreSQL, and reads [Db2 for i](docs/db2i.md) through Mapepire, a server that `nf` starts on your machine to reach the IBM i. Any other database needs a [connector](docs/connectors.md), a JavaScript module that you write to run its statements.

## Where to go next

- The [docs index](docs/README.md) lists every page. The guides, such as [Answer a question](docs/guides/answer-a-question.md), [Read the envelope](docs/guides/read-the-envelope.md) and [Change data](docs/guides/change-data.md), each take one task on the sample shop.
- The [reference](docs/reference.md) lists every command, option, `nf.yaml` field, budget and error code.
- [Security](docs/security.md) explains what keeps a run from changing data and how to set up its identities.
- [Troubleshooting](docs/troubleshooting.md) lists the errors that a person fixes, with the cause and the fix of each.
- [CONTRIBUTING.md](CONTRIBUTING.md) explains how to build and test `nf` itself.
