# NormalForm (`nf`)

NormalForm lets an agent answer a question about a SQL database by writing one short TypeScript script instead of sending one statement per turn. The `nf` command runs the script in a sandbox, checks every database call it makes, and prints one JSON document, the evidence envelope, that holds the answer together with every statement that produced it.

## How it works

A script asks for rows with the `sql` tag, combines them in ordinary TypeScript, and returns a result. Every call leaves the sandbox through one checkpoint, the bridge, which enforces the run's mode and budgets and records the call as evidence.

```mermaid
sequenceDiagram
  participant A as Agent
  participant N as nf (sandbox and bridge)
  participant P as PostgreSQL (read-only identity)
  A->>N: nf run revenue.ts --args '{"year":2025}'
  N->>P: SELECT ... (in a read-only transaction)
  P-->>N: rows
  N->>P: SELECT ... (a second statement, in parallel)
  P-->>N: rows
  N-->>A: envelope: result, evidence, budget
```

## Four terms

The rest of the docs use four terms:

- **Run mode.** The person or program that starts a run chooses `observe`, which only reads and is the default, `propose`, which tries a write and rolls it back, or `apply`, which commits a change whose token a person approved. The script cannot change its mode.
- **Envelope.** The JSON document that a run prints on stdout. It holds the result or the error, each statement with its row count, the sources and the identities the run signed on as, any warnings, and how much of each budget the run spent. Every error in it says in `next` what to do about it.
- **Budgets.** Limits on the statements, rows, seconds, result size and file bytes that one run may spend. A run that reaches one stops, and a script can only lower them.
- **Source.** A database that a script may use, defined in `nf.yaml` with a reading identity and, if changes are allowed, a writing one.

## When it fits

NormalForm fits when an agent answers questions about a database that it should not change on its own, and someone needs to see where each answer came from. It suits questions that take several statements, such as a breakdown with a ranking, because one script sends them all in one run. A change to data is possible only as a proposal that a person approves before a second run commits it.

It does not fit every database job:

- Bulk exports and data loads belong to the database's own tools, because each run stops at its row and byte budgets.
- An application that must write without a person's approval cannot use `apply`, because only an approved token commits a change.
- [Restricted columns](docs/security.md#restricted-columns) keep values out of an honest script's results but cannot stop a script written to extract them, so revoke a secret column in the database itself.
- NormalForm ships an adapter for PostgreSQL, and reads [Db2 for i](docs/db2i.md) through Mapepire, a server that `nf` starts on your machine to reach the IBM i. Any other database needs a [connector](docs/connectors.md), a JavaScript module that you write to run its statements.

## Where to go next

- The [quickstart](docs/quickstart.md) builds `nf`, starts the sample shop database and runs your first script.
- The guides, such as [Answer a question](docs/guides/answer-a-question.md), [Read the envelope](docs/guides/read-the-envelope.md) and [Change data](docs/guides/change-data.md), each take one task on the sample shop, and the [docs index](docs/README.md) lists them all.
- [Give a coding agent NormalForm](docs/guides/coding-agents.md) installs the [skill](skills/normalform/SKILL.md), a folder of instructions that teaches an agent such as Claude Code to use `nf`, from a shell or through `nf mcp`, the MCP server that `nf` includes.
- The [reference](docs/reference.md) lists every command, option, `nf.yaml` field, budget and code.
- [Security](docs/security.md) explains what keeps a run from changing data and how to set up its identities.
- [CONTRIBUTING.md](CONTRIBUTING.md) explains how to build and test `nf` itself.
