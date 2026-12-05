# Give a coding agent NormalForm

A coding agent such as Claude Code can answer questions from your database through NormalForm: it writes one script per question, runs it with `nf`, and reports the answer with the run id that holds the evidence. At the end of this page, the agent has the NormalForm skill and a way to run `nf`, and it learns everything else from `nf guide`.

We'll do this in three steps: install the skill, choose how the agent runs `nf`, and check what the agent sees.

## What you need

- `nf` built and a source it can sign on to, as the [quickstart](../quickstart.md) sets up. `nf sources --check` exits 0 when the source works.
- A coding agent that reads skills from `~/.claude/skills` or a project's `.claude/skills`, such as Claude Code.

## How the agent learns NormalForm

The agent learns from two places. The **skill**, a folder of instructions that the agent loads, holds judgment that does not change between versions, such as reading the guide first, never applying a change and stopping at errors that a person fixes. **`nf guide`** holds the facts for the installed version and your configuration, such as each source's dialect and the limits in effect, so a copy of the skill stays right when `nf` changes.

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

A link follows the nf repository as it changes, while a copy keeps the version you copied. The agent loads the skill when a request matches its description, such as a question about the data.

## Choose the shell or the MCP server

The agent can run `nf` in its shell, or call the tools of `nf mcp`. Both run scripts through the same runtime, with the same budgets, evidence and run folders.

| | Shell | `nf mcp` |
|---|---|---|
| What the agent calls | `nf guide`, `nf catalog`, `nf run` and every other command | The tools `guide`, `search`, `describe` and `run`, and one tool per named tool and saved script |
| Changes | Every mode, so only the skill keeps the agent from running `--mode apply` | Observe only, or propose when you start the server with `--mode propose`. The server refuses apply mode |
| Where it works | An agent with a shell tool | Any MCP client, including Claude Desktop, which cannot install a skill but gets the skill's rules from the server's instructions |

Choose `nf mcp` when the client has no shell, or when you want the server, not only the skill, to refuse a change.

### Use the shell

The agent runs `nf` as a command, so `nf` must be on its PATH. Link the built entry point into a folder such as `~/bin`, and add that folder to your PATH in your shell profile if it is missing:

```bash
mkdir -p ~/bin
ln -s /path/to/nf/dist/src/cli/main.js ~/bin/nf
export PATH="$HOME/bin:$PATH"
```

`nf --version` now prints `{"version": "0.1.0"}` in any folder. Commands find `nf.yaml` by looking in the current folder and each parent up to the repository root, so a project with `nf.yaml` at its top needs no `--config`. If your project has none, save one there as [Use your own database](../quickstart.md#use-your-own-database) shows, or set `NF_CONFIG` to the file's path before you start the agent. The skill tells the agent to ask you for the file rather than write one.

### Use the MCP server

Register `nf mcp` in the project's `.mcp.json`, with absolute paths. The client passes few of your environment variables to the server, so list under `env` each variable that `nf.yaml` reads as `${NAME}` with no `:-default`, such as the reader's password:

```json
{
  "mcpServers": {
    "nf": {
      "command": "node",
      "args": ["/path/to/nf/dist/src/cli/main.js", "mcp", "--config", "/path/to/nf.yaml"],
      "env": { "NF_READER_PASSWORD": "<reader-password>" }
    }
  }
}
```

Every variable in `examples/nf.yaml` has a default, so the sample shop needs no `env`. Always pass `--config`. Unlike the other commands, `nf mcp` never looks for `nf.yaml` in parent folders. Add `"--mode", "propose"` to `args` to let the agent propose changes. [Use nf from an MCP client](../mcp.md) covers other clients and every tool.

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

`nf guide <topic>` prints one part in full, such as `nf guide example revenue`, and the MCP `guide` tool returns the same text.

Then ask the agent a question, such as "What was the revenue of each region in 2025?". It should read the guide, explore with a catalog call or a small query, answer with one script, and report the answer with a run id. `nf runs` lists the runs it made, and `nf runs show <run id>` prints any of their envelopes.

When you ask for a change, the agent proposes it and stops with the change's token, row count and sample. If you approve, run the apply yourself with `--mode apply --approve <token>` and the same arguments, as [Change data](change-data.md#apply-the-change) shows.

## Next steps

- [Troubleshooting](../troubleshooting.md) covers a client that shows no tools and the errors an agent stops at.
- [The skill](../../skills/normalform/SKILL.md) is short; read it to know what the agent will and will not do.
- [nf guide](../reference.md#nf-guide) in the reference describes every section and topic of the guide.
