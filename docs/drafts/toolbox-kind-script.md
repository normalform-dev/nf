> **Unsent draft for Adam to review.** Nothing on this page has been posted, and nobody upstream has seen it. It is written to be pasted into a GitHub issue on `googleapis/mcp-toolbox` once Adam has read it, filled in the link to the spec draft and decided the points marked for him. Everything about Toolbox below was checked against its repository on 5 December 2026, when the latest release was v1.19.0 (published 4 December 2026).

# Proposal draft: scripts in MCP Toolbox

## How to send it

Toolbox has no RFC or design-doc process and no design folder in its repository, and GitHub Discussions are switched off on it. Its `CONTRIBUTING.md` asks contributors to consider opening an issue and discussing a non-trivial change with the code owners first, and its `DEVELOPER.md` asks for an issue with an overview of the API design before a new source or tool is built. Blank issues are disabled, so this proposal goes in through the **feature request** template, which applies the label `type: feature request`. The template has four text fields and a required checkbox that confirms the open issues were searched, which Adam ticks when he files it. The issue text below is arranged under the four text fields, with their labels as the headings, and the API design overview sits inside "Suggested Solution(s)". `DEVELOPER.md` also points to the team's Discord for direct questions, which would suit a short note that the issue exists.

What to expect, from how the maintainers have handled other large proposals:

- The maintainer playbook sets a response target of 5 days for a feature request of priority P0. It also lists a 30-day row for P2, but that row belongs to the bug and customer-issue group of its table, so no response time is promised for a P2 feature request. The playbook says that feature requests open to outside contributors can be labelled P3.
- The closest earlier request, #3510 (plugin-style custom tools), has been open since 24 June 2026 with the label `priority: p2` and no maintainer reply.
- On the Db2 source in #3858, a maintainer asked about the contributor's affiliation, long-term maintenance and wire compatibility before agreeing a design, and then asked for small separate pull requests. On hierarchical toolsets in #4357, a maintainer replied that it "probably won't be a high priority for our team right now" and kept the issue open to gauge interest.
- Every recent top-level kind (prompts in #1798, groups in #3605, MCP resources in #3968) was built by core-team members through a master pull request split into smaller ones. A pull request must come with the Google CLA, a Conventional Commit title with a scope such as `feat(tools/x)`, and unit and integration tests, and `AGENTS.md` lists the vulnerability classes that matter most in Toolbox and asks any pull request that touches a source or tool to call out the relevant ones explicitly. For a source or tool those are SQL injection, credentials and secrets, path and command injection, and auth bypass; the fifth class covers changes to CI workflows.

So the issue should ask for agreement on the idea and its API first, offer to build it in small pieces, and not assume the core team will build it.

**Before sending**, Adam should replace the spec link placeholder, decide whether to lead with the smaller `type:` form described under "Suggested Solution(s)" (this draft does), and check that the issue numbers it cites are still open.

---

## Issue title

`feat: let an agent answer one question with one sandboxed script over existing tools and sources`

## What are you trying to do that currently feels hard or impossible?

An agent that answers one question about a database usually needs several statements. It looks at the schema, tries a query, checks a count, joins two results and computes a total. Through MCP Toolbox today, each of those steps is one tool call, so every intermediate result travels through the model's context, and a question that needs ten statements costs ten model turns and carries all the rows in between.

Toolbox gives two ways to do this, and the docs warn against relying on the second one in production:

- **Many custom tools.** An administrator writes a parameterized tool for each statement. This is safe and is what the docs recommend for fixed workflows, but the agent still calls them one at a time, and the rows still pass through the model between calls.
- **The generic execute-sql tools.** The `postgres-execute-sql` page says the tool "is intended for developer assistant workflows with human-in-the-loop and shouldn't be used for production agents." The section on dynamic SQL that #3416 added to the prebuilt-configs page, in answer to #3405, says that tool annotations and client confirmations "are not a database security boundary", recommends a dedicated, usually SELECT-only identity for dynamic SQL, and warns against regex keyword blacklists. The prebuilt tools also point the agent at one statement per call, because #2707 changed the descriptions of the prebuilt PostgreSQL execute-sql tools from "execute sql" to "execute a single SQL statement".

Several open requests work around the same cost from different sides. #3637 and PR #3711 propose per-tool result caps, #4659 and #1537 ask for compact output formats such as CSV and markdown to save tokens, and #4550 with PR #4563 adds a composite Looker tool that runs a multi-step workflow on the server.

## Suggested Solution(s)

Let the agent write one short script per question, and let Toolbox run it in a sandbox where the only way out is a call to the tools and sources that the configuration allows. The script loops, filters, joins and aggregates inside the sandbox, so only its return value reaches the model. This is the pattern often called "code mode", applied to Toolbox's own tools and sources and kept under Toolbox's existing security model.

### The two pieces

1. **A saved script.** An administrator writes a script in `tools.yaml`, with parameters, a description and the tools and sources it may call. Toolbox lists it to MCP clients like any other tool, so a reviewed multi-step workflow becomes one tool call.
2. **A `run_script` tool.** It accepts a script written by the agent at run time and runs it under the same rules, limited to the tools and sources its own configuration lists.

The project this proposal comes from first described these as a new `kind: script` resource and a `run_script` tool. Toolbox already uses `kind: resource` for MCP resources, and its configuration docs call tools, prompts, resources and resource templates MCP "primitives", so "resource" is the wrong word here. More to the point, a new top-level kind needs core changes: a new case in the switch in `UnmarshalPrimitiveConfig`, a new field on `ServerConfig`, a wider return tuple and wiring in `internal/server/primitives`. A new tool type needs none of that. `DEVELOPER.md` describes it as a package under `internal/tools` whose `init()` registers the tool, and in the code that registration is a call to `tools.Register` in `internal/tools/tools.go`, which takes effect through a blank import in `cmd/internal/imports.go`, as it does for every existing tool. This proposal therefore suggests starting with two tool types under the existing `kind: tool`, and leaves a top-level `kind: script` as an open question for later.

### API design overview

A saved script, as a tool type:

```yaml
kind: tool
name: revenue-by-region-month
type: script
description: Revenue per region and month for one year, with the change from the year before.
mode: observe            # observe is the default, and the only mode in the first step
tools: [revenue-by-region, list-regions]
sources: [shop-pg]       # only for direct sql calls, a later step described below
parameters:
  - name: year
    type: integer
    description: The year, such as 2025.
budget:
  statements: 50
  rows: 100000
  seconds: 60
  resultBytes: 200000
body: |
  const regions = await tools["list-regions"]({});
  const out = [];
  for (const r of regions.rows) {
    const now = await tools["revenue-by-region"]({ region: r.name, year: args.year });
    const before = await tools["revenue-by-region"]({ region: r.name, year: args.year - 1 });
    out.push({ region: r.name, revenue: now.rows[0]?.revenue, previous: before.rows[0]?.revenue });
  }
  return out;
```

The agent-facing tool, which takes the script as its one parameter:

```yaml
kind: tool
name: run_script
type: run-script
description: Run one script that answers one question using the listed tools.
tools: [revenue-by-region, list-regions, top-customers]
authRequired: [my-google-auth]
budget:
  statements: 200
  rows: 100000
  seconds: 120
```

Neither is enabled unless the operator turns it on, as the security section explains.

### How a script reaches tools and sources

- **Existing tools.** A script calls `tools.<name>(params)`, or `tools["<name>"](params)` for names with dashes. Each call should get the same checks as an MCP `tools/call`, so the tool keeps its parameter checks, its `allowedValues` and `minValue`, its bound parameters, its `authRequired` and its `scopesRequired`. A parameter that Toolbox fills from a token claim is filled from the token of the client that called `run_script`, and the script never sees the token. The script cannot call a tool that the caller could not call directly. Today the `authRequired` check, among others, is written out in the `tools/call` handler of each MCP protocol version (`internal/server/mcp/v*/method.go`) and again in `internal/server/api.go`, so a script tool needs the handler's checks moved into one function that both the handlers and the script tool call.
- **Tools with `secure` parameters.** The client supplies these values out of band in `secureArguments`, and the `tools/call` handler of protocol versions before `2026-07-28` hides such tools. A script tool would need to take the values from the `secureArguments` of the `run_script` call, or the first step could leave tools with `secure` parameters out.
- **Sources, in a later step.** A script may also send its own SQL with `sql` against a source that the configuration lists. Toolbox has no shared SQL source interface today, because each tool declares its own `compatibleSource` interface and `RunSQL` returns an untyped value with no column types, so this step needs either a small adapter per source type or a new common interface. This proposal suggests allowing direct `sql` only on sources that run in Toolbox's native read-only mode, where the engine holds a session lock.
- **One run, one session.** All calls of one script share the sources' connection pools for the life of the run.

Today a tool is bound to at most one source: the `tools/call` handler looks up the source named by `tool.GetSourceName()` and passes it to `Invoke(ctx, sources.Source, params, token)`. A script tool reaches several tools and possibly several sources, so it needs a way to look them up. A tool sees the primitive manager today only through `EmbedParams`, and the `PrimitiveManagerI` interface it gets there offers `GetSource` and `GetEmbeddingModel` but no `GetTool`, although the concrete `PrimitiveManager` has one. The script tool therefore needs either a wider interface passed to it or a change to the `Tool` interface. Which of these the maintainers prefer is the first open question below. (A side note for the maintainers: `DEVELOPER.md` still shows `Initialize(srcs map[string]sources.Source)` and `Invoke(ctx, sp tools.SourceProvider, ...)`, while `internal/tools/tools.go` has `Initialize(context.Context)` and `Invoke(ctx, sources.Source, ...)`.)

### The sandbox

Toolbox is written in Go, so it would embed a JavaScript engine. `go.mod` has none today. These options were found, and their state was read from their repositories on 5 December 2026:

| Option | How it runs | State |
|---|---|---|
| `dop251/goja` | Pure Go interpreter | MIT, about 7,200 stars, last commit 3 December 2026, no tagged releases. Its README says it implements ECMAScript 5.1(+), that a runtime is not safe to share between goroutines, and that `Interrupt` stops a running script. Its support for newer syntax such as `async`/`await` and any memory limit were not checked. `grafana/sobek` is k6's maintained fork (MIT, last commit 25 November 2026) |
| `buke/quickjs-go` | cgo binding over vendored QuickJS-NG sources | MIT, v0.7.8 released 6 November 2026, last commit 2 December 2026, checks by default that only the owning goroutine uses a runtime. Toolbox already builds with cgo (`CGO_ENABLED=1`, Zig for cross-compiling, and the Oracle driver `godror`), but maintainers question each new cgo dependency, as in #3858 |
| `fastschema/qjs` | QuickJS-NG compiled to WebAssembly, run by `wazero`, no cgo | Advertises a configurable memory limit, but its last release and commit were v0.0.6 on 28 October 2025, and the Go AI SDK (`digitallysavvy/go-ai`) vendors a patched copy of it to fix two memory-read bugs, so it should not be treated as maintained |
| `modernc.org/quickjs` | QuickJS transpiled to pure Go | Tagged v0.27.0 with a commit on 5 December 2026. GitHub reports its license as NOASSERTION, and its canonical home, believed to be GitLab, was not confirmed |
| QuickJS-NG on `wazero`, assembled by Toolbox | QuickJS-NG's WASI build, run by `wazero`, no cgo | `wazero` (now `github.com/wazero/wazero`) is pure Go under Apache-2.0, released v1.12.0 on 29 May 2026 and last committed 30 November 2026. QuickJS-NG released v0.18.0 on 1 November 2026. `aperturerobotics/go-quickjs-wasi-reactor` shows the re-entrant model and an interrupt budget, but it is small (16 stars). `go-quickjs/go-quickjs`, created in September 2026, is too new to rely on |

Go projects already ship code mode on QuickJS compiled to WebAssembly under `wazero`. VoidLLM, a Go MCP gateway, exposes `list_servers`, `search_tools` and `execute_code`, with no file system or network access, a 16 MB memory limit, a 30-second timeout and a cap of 50 tool calls, and its `go.mod` uses `fastschema/qjs` v0.0.6. The Go AI SDK's `pkg/codemode` uses the same stack. Normal Form itself runs QuickJS as WebAssembly in Node, through `quickjs-emscripten-core` and `@jitl/quickjs-wasmfile-release-sync` 0.32.

This proposal leans toward **QuickJS-NG on `wazero`**, because it needs no cgo, gives a memory limit through WebAssembly, puts a second isolation boundary around the interpreter, and runs the same engine family as Normal Form, so a script would behave the same in both. It costs Toolbox a small amount of glue code to own. `goja` is the simpler choice if ES5.1 with some later features is enough. The choice is left to the maintainers in the open questions.

Scripts in Normal Form are TypeScript with erasable types only, which Normal Form strips with Node's built-in type stripping. Toolbox would need its own way to strip types, or could accept plain JavaScript.

### The security model

The design keeps every check Toolbox has today and adds the sandbox and the budgets around them. It does not rely on any check that the Toolbox docs call a soft lock.

**What runs where.** The script runs inside the interpreter, inside the sandbox, with no network, no file system, no clock, no randomness, no environment variables and no access to the process. Its only way out is a bridge with named calls: call a listed tool, or, in the later step, send a statement to a listed source. Source credentials, auth tokens and `secure: true` parameters stay on the host side of the bridge and never enter the sandbox.

**Modes.** A run is in one of three modes, which the configuration or the caller sets and the script cannot change. In `observe`, the default, a script can only read. In `propose`, a write runs in a transaction that is always rolled back, and the script gets a change record with the rows affected and a token. In `apply`, a later run commits a change whose token a person or a host policy approved. Toolbox has no transactions across calls, so `propose` and `apply` need a transaction path in each source, and this proposal suggests leaving them out of the first steps. How to stage them is an open question.

**Read-only.** Read-only rests on the layers Toolbox already documents on its Read-Only Tools page: the identity, the engine's own session lock (`cloudsql_session_read_only=locked` and `alloydb_session_read_only=locked`, read-only transactions on Cloud SQL MySQL, and BigQuery's dry-run check), the removal of write tools from a read-only source, and `readOnlyHint`. A script adds no new path around them, because each call it makes is a tool call or a statement on a source under those same rules.

**Budgets.** Each run has limits, and when one is spent the run stops and says which limit it hit. Normal Form uses six: statements sent, rows read, wall-clock seconds, the optimizer's row estimate before a statement runs, the size of the returned value, and bytes saved to files. All but the last would apply in Toolbox. The sandbox also limits memory, stack depth and CPU time between calls. Budgets bound a runaway or looping script, which is the main new risk that running code adds.

**The guard.** In `observe` mode Normal Form reads each statement before sending it and refuses calls to routines whose effects outlive a read-only transaction, such as `dblink` or `pg_advisory_lock`, from a list kept for each engine. This guard is a layer above the identity and the engine's session lock, never the boundary. It reads only the statement's text, so it cannot see a routine called inside a view or a function, and its lists are never complete. That is the reason maintainers rejected regex blacklists in #3405, and this proposal agrees with it: the guard would apply only to direct `sql` calls in the later step, and only on sources that already have an engine-enforced read-only mode.

**Off unless enabled.** Neither tool type should be available unless an operator turns it on. The restrictions that #4409 added on `main` after v1.19.0 do not do this: `TOOLBOX_DISALLOWED_TOOLS` is a denylist, which allows every tool type it does not list, and an empty `TOOLBOX_ALLOWED_SOURCES` allows every source type, so neither can make a type off by default. This needs a new opt-in, such as a server flag or an allowlist of tool types.

**The four classes in `AGENTS.md` that apply to a source or tool change:**

- *SQL injection.* A script passes values to tools as parameters, which the tools bind. In the later step, `sql` takes bind values, and an identifier such as a table name enters a statement only through a helper that always quotes it as a name, so it can never become SQL text. Scripts have no equivalent of `templateParameters`, which the Toolbox docs say "are prone to SQL injections".
- *Secrets.* Credentials, tokens and `secure` parameters stay on the host side of the bridge. The sandbox has no environment variables and no network, so a script cannot read or send them.
- *Path and command injection.* The sandbox has no file system and no way to start a process, and neither tool type takes a path.
- *Auth bypass.* A tool called from a script checks its `authRequired` and `scopesRequired` against the token of the client that called `run_script`, through the shared function proposed above, and fills claim parameters from that token, so a script can do only what its caller could already do one call at a time.

**The objection in #3510.** In #3510, a community contributor objected that plugin code would run inside the trust boundary that holds every source's credentials. The objection is right for plugins that run Python, JavaScript or an executable with host access. A script here is different, because it runs in an interpreter with no host access, inside a WebAssembly sandbox if the `wazero` option is chosen, and credentials never cross the bridge. A bug in the interpreter remains a risk, which the WebAssembly boundary is there to contain.

### How to build it in small steps

1. A `script` tool type that calls only listed tools, in `observe` mode, behind the opt-in.
2. The `run-script` tool type, with the same rules, for scripts written by the agent.
3. Direct `sql` on sources with an engine-enforced read-only mode, with the guard and a per-source adapter.
4. `propose` and `apply`, once sources have a transaction path, if the maintainers want them.

The project behind this proposal can contribute the steps the maintainers agree to, and would follow the CLA, commit-title and test rules in `CONTRIBUTING.md`.

## Alternatives Considered

- **Leave orchestration to the client.** The pre- and post-processing page says such capabilities "are typically features of orchestration frameworks (like LangChain, LangGraph, or Agent Builder) rather than the Toolbox SDK itself". That sentence is about the SDK, not the server, and the open composite Looker tool (#4550, PR #4563) already puts a multi-step workflow on the server. A client-side sandbox works, but every client then builds its own, and the rows still pass through the client.
- **Result caps and compact formats** (#3637, PR #3711, #4659, #1537). These make each call cheaper but do not reduce the number of calls or keep intermediate rows out of the model. They would combine well with scripts.
- **Composite tools for each workflow**, like #4563. These suit fixed workflows, and a saved script is a way to write them in configuration instead of Go.
- **Keep it outside Toolbox.** Normal Form's design describes two ways to combine it with Toolbox that need no change to Toolbox, and one of them is built:
  1. *Import*, which works today. Normal Form reads an unchanged `tools.yaml`, connects to the sources with its own adapters, and lets a script call the file's tools as `tools.<name>(...)`. It supports `postgres` sources and `postgres-sql` tools so far.
  2. *Transport*, which is designed but not built. Normal Form would run beside the agent and send each `sql` call to a running Toolbox server's execute-sql tool. That would work against any Toolbox server, but only at the lowest conformance level, because Toolbox returns no column types and has no transactions, so describing a statement and proposing a change would be off. It would also depend on the execute-sql tools that the docs warn against.

  *Upstream*, which is this proposal, is the only form in which Toolbox itself enforces the sandbox and budgets, and in which the tool's own auth and parameter checks apply to every call a script makes.

## Additional Details

### What this would not change

- Existing sources, tools, toolsets, groups, prompts, resources and auth services keep their behaviour, and a `tools.yaml` without the new types loads exactly as before.
- No tool gains new rights. A script reaches only the tools and sources its configuration lists, through their existing checks.
- The execute-sql tools, their warnings and Toolbox's position that the identity and the engine's session lock are the boundary all stay as they are.
- The MCP protocol and the SDKs need no change, because both new types are ordinary tools to a client.

### Open questions

1. Should a script tool get access to other tools and sources through the primitive manager, or should the `Tool` interface change, or should the first step allow only tools that share one source? Where should the checks of `tools/call` move so that a script tool runs them too?
2. Should a script be able to call a tool with `secure` parameters, taking their values from the `secureArguments` of the `run_script` call, or should the first step leave such tools out?
3. Which engine: QuickJS-NG on `wazero`, `goja`, or another option? Who would maintain the WebAssembly build?
4. TypeScript with types stripped, or plain JavaScript only?
5. What form should the opt-in take: a server flag, an allowlist of tool types, or both?
6. Should direct `sql` be allowed at all, or should scripts call only configured tools? If it is allowed, should it be limited to sources with engine-enforced read-only mode?
7. Do the maintainers want `propose` and `apply` in Toolbox, given that they need a transaction path per source?
8. Does a saved script eventually deserve its own top-level kind, or is a tool type enough?
9. Should the budgets reuse the result caps of #3637 and PR #3711 where they overlap?

### Evidence and its limits

The project's first benchmark (5 December 2026, 581 questions from BIRD Mini-Dev and BEAVER, one model through three interfaces) found Normal Form the most accurate of the three, but it used more input tokens and more statements per question than one statement per tool call, partly because its instructions carry the script API. The claim that scripts save turns and tokens is therefore not yet shown, and a fuller benchmark is planned. No issue, pull request or SDK repository of Toolbox was found that proposes code mode, a `run_script` tool or an embedded JavaScript engine; the search was by keyword, so an issue worded differently could have been missed, and the Toolbox Discord was not searched.

### Spec draft

The draft specification of scripts, adapters, the bridge and the result envelope: **[link to the spec draft, to be filled in before sending]**.

---

## Gaps in the research behind this draft

- Who counts as a Toolbox maintainer was inferred from commit counts, the issue-routing file and who triages issues, because the membership of the code-owner teams is not public.
- The rendered pages on mcp-toolbox.dev were not fetched. Quotes come from the Markdown sources on `main`, which may be ahead of the published v1.19.0 site.
- The memory and interrupt APIs of `goja`, `buke/quickjs-go` and `modernc.org/quickjs`, and `goja`'s support for newer JavaScript, were read from their READMEs only.
- No maintainer has commented on #3510, so the team's position on running user-supplied code inside Toolbox is unknown. The only objection on record comes from a community contributor.
- The search for earlier code-mode proposals reviewed every hit for "code mode" but only the first 10 of 43 hits for "execute code", and one search batch hit GitHub's rate limit before it was rerun. An earlier proposal in other words could have been missed.