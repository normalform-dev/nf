# NormalForm docs

These pages explain how to use NormalForm, whose command is `nf`. If you are new to it, read the overview and then follow the quickstart.

## Start here

- [Overview](../README.md) explains what NormalForm is, how a run works, and when it fits.
- [Quickstart](quickstart.md) builds `nf`, starts the sample shop database and runs the first script.

## Databases

`nf` has native adapters for two databases, PostgreSQL and Db2 for i, which means the adapter for each is built into `nf`. Every other way to connect a source is experimental: it works and has tests, but its setup and behaviour may still change, and its page says what it does not do yet.

Each guide connects `nf` to one kind of database, follows the same steps from the reading identity (the database account `nf` signs on as) to a first query, and lists that database's limits. The level in the tables says how much `nf` can do on the source: level 1 reads, level 2 also describes and explains statements and has the database itself refuse writes, and level 3 also proposes changes for a person to approve.

### Native

| Database | Source type | How `nf` connects | Level | Guide |
|---|---|---|---|---|
| PostgreSQL | `postgres` | Its own adapter, built on node-postgres | 3 with a writer identity, 2 without | [PostgreSQL](dbs/postgres.md) |
| Db2 for i | `mapepire`, `engine: db2i` | Its own adapter, which connects to the Mapepire server running on the IBM i | 2 | [Db2 for i](dbs/db2i.md) |

### Experimental ways to connect

| Way to connect | Source type | Databases | Level | Guide |
|---|---|---|---|---|
| JDBC through Mapepire | `mapepire`, `engine: postgresql` or `engine: db2i` without `server` | PostgreSQL and Db2 for i through their JDBC drivers, in a Mapepire server that `nf` starts on your machine with Java. It exists to exercise the path that other JDBC databases will take; for these two databases, use their native adapters. No other JDBC database has an engine profile yet | 3 for `postgresql` with a writer identity, 2 for `db2i` | [JDBC through Mapepire](dbs/jdbc.md) |
| MCP Toolbox sources | `toolbox` | PostgreSQL and MySQL, for a team that already keeps its connections in an MCP Toolbox `tools.yaml`. `nf`'s Toolbox sidecar, which you build once with Go, opens the file's source with Toolbox's own code. It is the only way to reach MySQL | 2 | [MCP Toolbox sources](dbs/toolbox.md) |

### Other databases

Any other database needs a [connector](connectors.md), a JavaScript module that you write and test with `nf adapter test`.

## Guides

- [Answer a question](guides/answer-a-question.md) explores the shop, writes a script, checks it and keeps it.
- [Read the envelope](guides/read-the-envelope.md) walks through what a run prints, part by part, for a run that works and one that fails.
- [Change data](guides/change-data.md) proposes a change, which a person then approves and applies.
- [Use several sources](guides/multiple-sources.md) joins rows from two databases in the run's workspace.
- [Explore the catalog and leave field notes](guides/catalog-and-notes.md) searches, samples and profiles tables, and writes down what a run learned for the next agent.
- [Work within budgets](guides/budgets.md) explains each limit of a run and how to restructure a script that reaches one.
- [Resume and replay a run](guides/resume-and-replay.md) reruns a fixed script without resending the calls that succeeded, and checks a reported answer from the run's journal.
- [Give a coding agent NormalForm](guides/coding-agents.md) installs the skill and connects an agent such as Claude Code to `nf`, from a shell or through MCP.
- [Use nf from an MCP client](mcp.md) connects a coding agent, such as Claude Code, to `nf` through `nf mcp`.
- [The NormalForm skill](../skills/normalform/SKILL.md) is the skill a coding agent installs to learn how to answer questions and propose changes with `nf`.
- [Use an MCP Toolbox tools.yaml](toolbox.md) runs the named tools of an existing Toolbox file from a script.
- [Examples](../examples/scripts/README.md) lists the tested example scripts, from a first query to investigations of several steps, and the recovery pairs for each error code.

## Reference

- [Reference](reference.md) lists every command, option, `nf.yaml` field, budget, exit code and error code.
- [The script API](../spec/script.d.ts) declares every global, member and `meta` field that a script can use.
- [The envelope schema](../spec/envelope.schema.json) is the JSON Schema of what `nf run` prints.
- [The draft specification](spec/README.md) is written for people who would implement a host or an adapter, or review the design.

## Operating

- [Troubleshooting](troubleshooting.md) lists the errors that a person fixes, such as a failed sign-on, with the cause and the fix of each.
- [Security](security.md) explains what keeps a run from changing data, what it does not protect against, and how to set up the identities.
- [Write a connector](connectors.md) runs `nf` against another database through a connector, and tests the connector's level.
- [Contributing](../CONTRIBUTING.md) explains how to build and test `nf` itself.
