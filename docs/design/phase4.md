# Phase 4 design decisions

This note fixes the decisions behind the MCP server, the import of MCP Toolbox's `tools.yaml`, named tools, the remaining CLI commands, trace tags and the library surface. [ROADMAP.md](../ROADMAP.md) says what phase 4 delivers and what its gate is, the design's guide ([design/guide.md](guide.md), "Architecture and surfaces") gives the mapping from Toolbox, and [V1-LOG.md](../V1-LOG.md) records why each decision went the way it did. Toolbox's exact field names must be checked against its current documentation (v1.19.0 or later) before they are coded; where this note and Toolbox's docs disagree on a field name, Toolbox's docs win.

## Importing `tools.yaml`

- **`nf.yaml` names Toolbox files** with `toolbox: [path, ...]`, and `nf` also reads a `tools.yaml` given with `--tools-file`, as Toolbox does. The file is read unchanged: each YAML document with `kind: source`, `tool`, `toolset` or `authService` maps as the guide's table says, and a document of any other kind is reported in a warning and skipped, so a real Toolbox file still loads.
- **A Toolbox source becomes a source** when Normal Form has an adapter for its `type`: `postgres` maps to the native PostgreSQL adapter with its connection fields read as Toolbox writes them, and the other types are refused with `BAD_CONFIG`, naming the type. Environment references in the file (`${VAR}`) are expanded as Toolbox does.
- **A source from `tools.yaml` is read-only like every source.** A Toolbox tool whose statement writes is refused at load with `BAD_CONFIG`, because a named tool runs on the read path; changes go through `propose`.

## Named tools

- **A `kind: tool` of type `postgres-sql` with a `statement` becomes a named tool**, its `$1` parameters bound in the order `parameters` lists them; other tool types are refused with `BAD_CONFIG`, naming the type. A script calls it as `tools.<name>({ ... })`, and it returns rows like a `sql` call, as one evidence entry of the new kind `tool` that records the tool's name, the statement and the bound values. It runs under the guard, the budgets and, from phase 3, the restricted-column step.
- **`parameters` become bind values**, checked against the declared types (`string`, `integer`, `float`, `boolean`, `array`) before the statement is sent, and a missing or mistyped value is refused with `BAD_ARGS`. `templateParameters` are allowed only when they name an identifier, which the runtime checks against the catalog and writes with `sql.id`; any other template parameter makes the tool fail to load.
- **A parameter filled from a token claim** (Toolbox's `authServices: [{ name, field }]` on a parameter) is filled by the bridge from the run's verified identity. The script cannot pass it, and a value the script passes for it is refused with `BAD_ARGS`. A tool with `authRequired` fails with `AUTH_REQUIRED` (exit 5) when the run has no identity from the services it names.
- **The run's identity comes from the host, not the script.** The library takes `identity: { [service]: token }`; the CLI takes `--auth <service>=<token-file>`; the MCP server takes the tokens at start in environment variables named `NF_AUTH_<SERVICE>`. `nf` verifies each token against its `authService` before the run starts, as Toolbox does: for `type: generic`, by signature against the keys that `authorizationServer`'s `/.well-known/openid-configuration` names, then audience (`audience`) and expiry; for `type: google`, against Google's keys with `clientId` as the audience. Both use the `jose` package. Toolbox's MCP-wide authorization (`mcpEnabled: true`) is not supported in this phase, and such a service is refused with `BAD_CONFIG`. The claims are then kept on the host and never enter the sandbox.
- **`kind: toolset` becomes a named set**, which `nf run --toolset <name>` and the MCP server's `--toolset` use to limit which tools a run sees.

## The MCP server

- **`nf mcp` starts a server on stdio** with the official TypeScript SDK (`@modelcontextprotocol/sdk`). An HTTP transport is deferred.
- **Three fixed tools.** `search` takes text and returns `catalog.search`'s rows plus the named tools and saved scripts whose name or description matches. `describe` takes a source (and optionally tables) and returns `nf types` output as TypeScript, or takes a statement and returns its columns without running it. `run` takes a script and returns the envelope as the tool's result.
- **`run` over MCP offers `observe` and `propose` only.** Applying a change needs a person's approval, so `apply` stays on the CLI (`nf run --mode apply --approve <token>`), and the MCP tool's description says so.
- **Every named tool and saved script is also an MCP tool of its own**, so a client that already knows a tool's name can call it directly. The gate is met with the three fixed tools alone.

## CLI commands, saved scripts and trace tags

- **`nf sources`** lists the sources of `nf.yaml` and of any Toolbox file, with type, engine and conformance level (`proven` or `declared`), and `--check` connects to each and reports the identity check.
- **`nf runs`** lists the runs in the runs folder, newest first, with id, time, mode, exit code and the script's first line; `nf runs show <id>` prints a run's envelope.
- **Saved scripts** are files `scripts/<name>.ts` beside `nf.yaml`, whose leading block comment holds a one-line description and `@param name type description` lines. A saved script reads its values from a global `args`. `nf scripts` lists them, `nf scripts save <name> --from-run <id>` saves a run's script, and `nf run --script <name> --args '{...}'` runs one.
- **Trace tags follow Toolbox's `--sql-commenter`.** With `traceTags: true` in `nf.yaml` or `--sql-commenter` on the command line, the host appends a comment in the sqlcommenter format, `/*nf_run='<id>',nf_ref='<ref>'*/`, to each statement after the guard has checked it. The evidence keeps the statement as the script wrote it, so evidence stays the same with tags on or off. Tags are off by default.

## The library surface

- **`package.json` gains an `exports` map** whose main entry exports `run`, the adapters' `connect` functions, `runConformance`, `loadConfig` and the types of `spec/`. The package stays private and is not published to npm in v1; the log records publication as Adam's decision.

## The gate, made precise

- `test/fixtures/toolbox/tools.yaml`, written against the shop database, has a `postgres` source, two `postgres-sql` tools (one with a claim-filled parameter and `authRequired`), a toolset and a `type: generic` `authService`. The test serves a discovery document and a key set from a local HTTP server, which `authorizationServer` names, and signs a token with that key, so no outside service is involved, and the file loads without a change.
- Each tool runs as `tools.<name>(...)` from a script and as an MCP tool, and the claim-filled parameter takes the token's value in both.
- An MCP client from the SDK, connected over stdio and calling only `search`, `describe` and `run`, runs the revenue question and gets the oracle's figures, including Central at 1,463,915.10.
