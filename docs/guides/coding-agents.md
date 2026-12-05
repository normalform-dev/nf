# Give a coding agent NormalForm

A coding agent such as Claude Code can answer questions from your database through NormalForm: it writes one script per question, runs it with `nf`, and reports the answer with the run id that holds the evidence. At the end of this page, the agent has the NormalForm skill and a way to run `nf`, and it learns everything else from `nf guide`.

We'll do this in three steps: install the skill, choose how the agent runs `nf`, and check what the agent sees.

## What you need

- `nf` built and a source it can sign on to, as the [quickstart](../quickstart.md) sets up. `nf sources --check` exits 0 when the source works.
- A coding agent that reads skills from `~/.claude/skills` or a project's `.claude/skills`, such as Claude Code.

## How the agent learns NormalForm

The agent learns from two places. The **skill** holds judgment that does not change between versions: read the guide first, answer in three runs, never apply a change, stay inside the budgets, and stop at errors that a person fixes. **`nf guide`** holds the facts for the installed version and your configuration, such as each source's dialect, the limits in effect and every global a script can use. Because the skill sends the agent to the guide for facts, a copy of the skill stays right when `nf` changes.

## Install the skill

The skill is the folder `skills/normalform` of the nf repository. To give it to every project, link it into your own skills folder:

```bash
mkdir -p ~/.claude/skills
ln -s /path/to/nf/skills/normalform ~/.claude/skills/normalform
```

To give it to one project instead, so that everyone who clones the project gets it, copy it into the project:

```bash
mkdir -p .claude/skills
cp -R /path/to/nf/skills/normalform .claude/skills/normalform
```

A link follows the nf repository as it changes, while a copy keeps the version you copied, and its links to the example files work only inside the nf repository. The agent loads the skill when a request matches its description, such as a question about the data.

## Choose the shell or the MCP server

The agent can run `nf` in its shell, or call the tools of `nf mcp`. Both run scripts through the same runtime, with the same budgets, evidence and run folders.

| | Shell | `nf mcp` |
|---|---|---|
| What the agent calls | `nf guide`, `nf catalog`, `nf run` and every other command | The tools `guide`, `search`, `describe` and `run`, and one tool per named tool and saved script |
| Changes | Every mode, so only the skill keeps the agent from running `--mode apply` | Observe only, or propose when you start the server with `--mode propose`. The server refuses apply mode |
| Where it works | An agent with a shell tool | Any MCP client, including Claude Desktop, which cannot install a skill but gets the skill's rules from the server's instructions |

Choose the shell when the agent already has one and you want it to use `nf catalog`, `nf runs show` and the other commands. Choose `nf mcp` when the client has no shell, or when you want the server, not only the skill, to refuse a change.

### Use the shell

The agent runs `nf` as a command, so `nf` must be on its PATH. Link the built entry point into a folder on your PATH, such as `~/bin`:

```bash
ln -s /path/to/nf/dist/src/cli/main.js ~/bin/nf
```

`nf --version` now prints the version in any folder. In the project, the agent's commands find `nf.yaml` by looking in the current folder and each parent up to the repository root, so a project with `nf.yaml` at its top needs no `--config`.

### Use the MCP server

Register `nf mcp` in the project's `.mcp.json`, with absolute paths, and list every variable that `nf.yaml` reads under `env`:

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

Always pass `--config`. Unlike the other commands, `nf mcp` reads `nf.yaml` only in the folder the client starts it in, and never in that folder's parents. Add `"--mode", "propose"` to `args` to let the agent propose changes. When the client starts the server, the client lists its tools, and the server's instructions tell the agent to call `guide` first. [Use nf from an MCP client](../mcp.md) covers other clients and every tool.

## Check what the agent sees

Run the guide as the agent will:

```bash
nf guide --config examples/nf.yaml
```

It prints Markdown, at most about 12,000 bytes, that starts with how to run a script and ends with the skill's path:

```text
# NormalForm guide (nf 0.1.0)

## How to run a script

Write one script per question. A script is TypeScript with no imports: `meta`, then a default function that receives the args and returns the answer. From a shell, pipe it to `nf run`:
...
## The skill

A coding agent's skill for NormalForm is at /path/to/nf/skills/normalform. Link or copy it to ~/.claude/skills/normalform, or to .claude/skills/normalform in a project.
```

Between those come the sources, the limits, the globals and the error codes. `nf guide <topic>` prints one part in full, such as `nf guide local`, `nf guide BUDGET_EXCEEDED` or `nf guide example revenue`, and the MCP `guide` tool returns the same text.

Then ask the agent a question, such as "What was the revenue of each region in 2025?". It should read the guide, explore with a catalog call or a small query, answer with one script, and report the answer with a run id. `nf runs` lists the runs it made, and `nf runs show <run id>` prints any of their envelopes.

## Next steps

- [Use nf from an MCP client](../mcp.md) adds `nf mcp` to Claude Desktop and other clients.
- [Troubleshooting](../troubleshooting.md) covers a client that shows no tools and the errors an agent stops at.
- [The skill](../../skills/normalform/SKILL.md) is short; read it to know what the agent will and will not do.
- [nf guide](../reference.md#nf-guide) in the reference describes every section and topic of the guide.
