# Use nf from an MCP client

`nf mcp` serves your sources to an MCP client, such as Claude Code or Claude Desktop, so that an agent can find tables, read their row types and run scripts without a shell. At the end of this page, the client lists `nf`'s tools and an agent answers a question by writing one script and calling `run`, which returns the same evidence envelope as `nf run`.

We'll do this in three steps: check that the server starts, add it to the client, and ask a question.

## What you need

- `nf` built as the [quickstart](quickstart.md#build-nf) describes, and an `nf.yaml` that names your sources, or an MCP Toolbox `tools.yaml` as [Use an MCP Toolbox tools.yaml](toolbox.md) describes.
- The environment variables that the file refers to as `${NAME}`, such as the reader's password. The client starts `nf` with only a few variables of its own environment, such as `PATH` and `HOME`, so you list these in the client's configuration in the second step.

## Check that the server starts

The server talks to the client over its standard input and output, so you do not run it yourself in normal use. To check the configuration first, start it by hand from the repository's folder:

```bash
node dist/src/cli/main.js mcp --config examples/nf.yaml
```

It prints `nf mcp: serving shop on stdio` on stderr and then waits for a client. Press Ctrl-D to stop it. If the configuration has a problem, it prints the error on stderr instead, such as `nf mcp: NO_CONFIG: config examples/nf.yaml not found`, followed by a line that starts with `nf mcp: next:` and says what to do, and exits with the exit code of that error.

## Add it to the client

Each client starts the server as a command with arguments. Pass `--config` with the absolute path of your `nf.yaml`, and use absolute paths elsewhere too, because the client does not start the server in your project's folder. Without `--config` or `NF_CONFIG`, `nf mcp` reads `nf.yaml` only in the folder the client starts it in and never searches that folder's parents, as the other commands do, so that the server's sources do not change with the client's working folder.

In Claude Code, add it with `claude mcp add`, giving each environment variable with `-e`:

```bash
claude mcp add nf -e NF_READER_PASSWORD=nf-reader-dev -- node /path/to/nf/dist/src/cli/main.js mcp --config /path/to/nf.yaml
```

In Claude Desktop, and in a project's `.mcp.json` for Claude Code, add an entry under `mcpServers` in the configuration file:

```json
{
  "mcpServers": {
    "nf": {
      "command": "node",
      "args": ["/path/to/nf/dist/src/cli/main.js", "mcp", "--config", "/path/to/nf.yaml"],
      "env": { "NF_READER_PASSWORD": "nf-reader-dev" }
    }
  }
}
```

Restart Claude Desktop after you change its configuration. Other MCP clients that can start a server on stdio take the same command, arguments and environment.

For a Toolbox file without an `nf.yaml`, pass `--tools-file /path/to/tools.yaml` in place of `--config`, and the server serves the Toolbox file's sources alone. To offer only one of its toolsets, add `--toolset <name>`.

## Ask a question

Ask the agent a question about your data, such as "What was the revenue of each region in 2025?". The server's instructions tell the agent to call `guide` first, which returns your sources, what each engine supports and every global a script can use. A typical agent then calls `search` with a word from the question to find the tables, `describe` to read their row types, and `run` with a script like [examples/scripts/revenue.ts](../examples/scripts/revenue.ts). The result of `run` is the envelope, whose `result` holds the answer and whose `evidence` lists each statement the script sent.

Every call is one run with its own run folder, so `nf runs` lists the calls the agent made, and `nf runs show <run id>` prints any of their envelopes. The server keeps run folders where `nf run` keeps them: in the folder that `--runs-dir`, `$NF_RUNS_DIR` or `runsDir` of `nf.yaml` names, and otherwise in `.nf/runs` beside `nf.yaml`, or none with `--no-journal`. Start the server with `--no-store-result`, or set `storeResult: false` in `nf.yaml`, to omit the script’s returned value from stored runs. Tool responses still include the value, and the journal keeps query rows for replay. Each run has the budgets that `nf.yaml` sets, lowered by `--budget` as for `nf run`. The run of `describe` without a statement reads the whole catalog one table at a time, so it keeps only the `seconds` budget and has no limit on statements, rows or result size, as [the reference](reference.md#the-mcp-server) explains.

## The tools

| Tool | Arguments | What it returns |
|---|---|---|
| `guide` | An optional `topic` | The same Markdown that [`nf guide`](reference.md#nf-guide) prints for this server's sources: how to write and run a script, each source with what its engine supports and the SQL of the portable fragments there, what this server allows, every script global and the error codes with what to do next. A topic, such as `local`, `catalog.profile`, `BUDGET_EXCEEDED` or `example revenue`, returns that part in full |
| `search` | `text` | The tables and columns in the default schema of every source whose names hold the text, the accepted [field notes](reference.md#field-notes) whose text holds it, and the named tools and saved scripts whose name or description holds it. The text is matched whole and in any case, so give one word or part of a name, such as `region`, which finds `customers.region_id`, rather than a phrase. Each table, column or note is a row `{ source, kind, schema, table, column, text }`, where `kind` is `table`, `column` or `note`, and `search` returns at most 50 of them, tables first |
| `describe` | `source`, `tables` or `statement`, all optional | Without a statement, the TypeScript row type of each table in the source's default schema, or of the tables named there, as `nf types` writes them to `tables.d.ts`. With a statement, the columns it would return, from the engine's own parser, without running it |
| `run` | `script`, and optional `args`, `mode` and `source` | The envelope of the run, as `nf run` prints it. The tool result is marked as an error when the run's exit code is not 0 |
| A named tool | Its parameters | The envelope of a run that calls the tool, whose `result` is the rows. Each named tool of the Toolbox files is a tool of its own, and `--toolset` limits which ones |
| A saved script | Its `@param` arguments, and an optional `source` unless it has a parameter of that name | The envelope of a run of the [saved script](reference.md#saved-scripts) in the saved scripts folder, `.nf/scripts/` beside `nf.yaml` by default, in `observe` mode |

`run` uses `observe` mode unless the call asks for `propose`, which the server allows only when you start it with `--mode propose`. A propose run rolls its change back and gives the change's token in the envelope. The server never applies a change: to apply one, a person approves the token and runs the script from the command line with `nf run --mode apply --approve <token>`. [Security](security.md#the-mcp-server) explains why.

The default source of `run`, `describe` and a saved script is the first source of the configuration, and `source` picks another. A script whose `meta` sets `sources: "many"` also gets every other source, through `source(name)`. Without it, `source(name)` for another source fails with `SCRIPT_ERROR`, and the error's `next` says to set `sources: "many"`. A run has a named tool only when it has the tool's source, so a script that calls a tool of another source fails with `SCRIPT_ERROR` naming that source, and the call needs that source as its `source`, or `sources: "many"` in the script's `meta`.

The server reads the saved scripts and named tools when it starts, so restart the client's server after you save a script. A saved script or named tool named `search`, `describe`, `run` or `guide`, or a saved script with the name of a named tool, stops the server at start with `BAD_CONFIG`, because a client calls a tool by its name: rename the file, or leave the named tool out with `--toolset`.

## What the server tells the agent

The server sends MCP instructions, which most clients give their model before the first call. In at most 2,000 characters they say to call `guide` first and never rely on a remembered API, to write one script per question and call `run`, to return only the columns and rows the question asks for, with no helper or diagnostic columns, to read `warnings` for a result cut at its row limit, to follow `error.next` but never work around a refusal or raise a budget to get past a limit, never to apply a change but to stop after `propose` and give the person the change's token, affected rows and sample, and to report the answer with the run id. A client that cannot install a skill, such as Claude Desktop, gets the skill's rules this way.

The `run` tool's description holds the skeleton of a script and one line for each global, generated from `spec/script.d.ts`, so it never lists fewer globals than a script has. When the server refuses a call before any run starts, such as `apply`, an unknown source, an argument of the wrong type or an unknown tool, the tool result is marked as an error and its text is JSON of the shape `{ "error": { "code", "message", "next", "see" } }`, where `next` says what to do and `see` names the `guide` topic that explains the code, written as the command `nf guide <CODE>`; the `guide` tool takes either that text or the code alone as its `topic`. A saved script that was deleted after the server started is refused with `USAGE`, and its `next` asks the agent to tell the person to restart the server. A tool that fails inside nf itself, such as a saved script that can no longer be read, is refused the same way with the code `INTERNAL`, and its `next` asks the agent to tell the person the tool's name and the message.

## Tools that act for a signed-in user

A named tool whose parameter comes from a token claim takes the token from an environment variable, `NF_AUTH_` and the auth service's name in upper case, with each character other than a letter, digit or `_` written as `_`. For the service `shop-auth`, that is `NF_AUTH_SHOP_AUTH`, which you add to the client's `env`. The server verifies every token when it starts, and a token that fails a check stops it with `AUTH_REQUIRED` on stderr and exit code 5. The client's schema of such a tool leaves out the parameter the token fills, so the agent cannot pass it.

## Troubleshooting

- **The client shows no tools from `nf`.** The server stopped at start. Most clients keep the server's stderr in a log, which holds the reason, such as an environment variable the configuration needs that the client's `env` does not set.
- **A call returns `SIGN_ON_FAILED`.** The server started, but a source refused the sign-on when the call ran. Check the host, the port and the password variables in the client's `env`.
