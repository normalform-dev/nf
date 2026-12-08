# Design note: a Node SDK for nf

Status: proposed, for review. Nothing in this note is built yet.

## Summary

A Node SDK would let a program use nf the way the `nf` command does today: open a project's `nf.yaml`, run a script, a saved script or a single SQL statement, read the runs and field notes, and propose a change that a person then approves. Every database call still goes through an nf run, inside nf's sandbox, with its statement checks, budgets, evidence and run id. The program never holds a database connection of its own.

The SDK is a library, not a workflow engine. People build workflows around nf in whatever they already use: a Node script, a web server, a Claude Agent SDK loop, a Claude Managed Agent, or a durable workflow engine such as Temporal. Each database step in those workflows is one nf run. Durable workflow engines already exist, and what no other tool offers is nf's checked, evidence-producing run, so the SDK's job is to make that run easy to embed.

Most of the engine exists. `run()` in `src/runtime/run.ts` already executes one script with every check nf makes. The SDK adds a project object that reads `nf.yaml` the way the CLI does, a small set of calls on it, the exports a host program needs, and two additions to `run()`: an `onEvent` callback for progress and an `AbortSignal` for cancellation.

## Decisions from the discussion

1. **nf ships an SDK, not a workflow engine.** An earlier draft added `defineWorkflow` with steps, a workflow journal and built-in agent backends. That moves to examples of what a program builds with the SDK. Durable execution, retries and scheduling belong to the host's own tools.
2. **Only nf scripts touch the database.** The host decides what runs and when, and every database call happens inside a run, so the sandbox, the guard and the evidence apply to every one.
3. **An agent never applies a change.** This holds wherever nf is embedded. The tools the SDK gives an agent let it observe and propose, never apply. Applying is a call the host program makes with tokens a person approved, which is the rule `nf mcp` already follows.
4. **Saved scripts are the SDK's main callable surface.** An agent writes a one-off script, a person saves a good run as a saved script, and programs call the saved script by name with checked arguments.
5. **Custom SQL needs no file.** A program can run one statement through a tagged template, or a short script as text. Files and saved scripts are for work worth keeping.

## What exists today

The package `normalform` is private, and its exports map publishes `"."`, `"./spec/*"` and `"./package.json"` (`package.json:9-16`). The entry point, `src/index.ts`, exports these functions:

| Export | Where | What it does |
|---|---|---|
| `run(opts)` | `src/runtime/run.ts:684` | Runs one script and returns `{ exit, envelope }`. Its options are `RunOptions` at `run.ts:145` |
| `connectPostgres`, `connectMapepire` | `src/adapters/` | Sign on with one adapter |
| `loadConfig`, `resolveSource` | `src/cli/config.ts` | Read `nf.yaml` and fill in one source's `${NAME}` values |
| `runConformance` | `src/conformance/` | Run the conformance kit against an adapter |

It also exports the adapter contract types from `spec/adapter.d.ts` and the run types (`Envelope`, `RunOptions`, `SourceSpec`, `Mode`, `Limits` and others). `run()` already does everything one step needs: the guard, the budgets, the journal, resume and replay, field notes, and propose and apply with approval tokens.

### Gaps in what a program can import

- **The code that turns `nf.yaml` into sources is private.** `sourceSpecs` is a private function at `src/cli/main.ts:153`. `connectSource` (`src/cli/connector.ts:72`) is exported from its module but not from `src/index.ts`, and the exports map blocks deep imports. A program that follows the library pattern documented in `docs/reference.md:949` (`loadConfig`, then `resolveSource`, then `connectPostgres`) therefore loses the source's `block:` lists, its `restricted:` columns, its notes policy, module connectors and `type: toolbox` sources, and nothing warns it. This is the largest gap.
- **Some code is built but not exported.** The run store (`listRuns`, `showRun` in `src/cli/runs.ts`), field notes (`readNotes`, `acceptNote`, `rejectNote`, `checkNotes` in `src/notes/index.ts`), saved scripts (`listSavedScripts`, `runSavedScript`, `saveScriptFromRun` in `src/scripts/index.ts`), the Toolbox functions (`loadToolbox`, `listTools`, `invokeTool`, `identityFromEnv` in `src/toolbox/`) and the MCP server (`createMcpServer` in `src/mcp/server.ts`) all exist, and none can be imported.
- **One sentence in the docs is wrong.** `docs/reference.md:865` says "The library exports `loadToolbox`, `listTools`, …". It does not. The SDK work fixes either the exports or that sentence.
- **Some types a host needs cannot be imported.** The error classes in `src/runtime/errors.ts` (`UsageError`, `SignOnError`, `DbError`, `GuardError` and the others), which `loadConfig` and the adapters throw, are not exported, so a host cannot test an error with `instanceof`. Nor is the notes type `AcceptPolicy`, which the exported `SourceSpec.notesAccept` uses.

### Gaps in what `run()` offers a host

- Progress is plain text: `progress?: (line: string) => void` (`run.ts:181`). A host that wants to show or log what a run does has to parse lines.
- `run()` takes no `AbortSignal`, so a host can stop a run only through its seconds budget.
- `run()` takes script text only, so a host must read a file or a saved script itself before calling it.
- `envelope.result` is typed `unknown`, so a host gets no type for the result unless it checks the result itself.

## The proposed API

The SDK lives in the `normalform` package, behind a widened `src/index.ts`. Whether it later moves to its own package is an open question below.

```ts
import { openProject } from "normalform";

const nf = await openProject();   // finds nf.yaml as the CLI does, with every policy it enforces

nf.run(opts)        // run a script: { saved } | { file } | { script }, with args, mode, source, budget, returns, record, signal, onEvent
nf.sql`...`         // one statement that runs when awaited; every ${value} is a bound parameter
nf.query(text, p)   // run one statement given as a string, with bound parameters
nf.propose(opts)    // run in propose mode: the options of nf.run, or { sql }; returns the proposed changes and their tokens
nf.apply(p, opts)   // run the proposal's script again in apply mode with tokens a person approved
nf.runs             // list, show, replay
nf.notes            // list, accept, reject, check
nf.scripts          // list, save from a run
nf.tools(opts)      // tool definitions an agent framework can register; observe and propose only
nf.close()          // release connections
```

### `openProject`

`openProject({ config?, sources?, runsDir?, notesDir?, scriptsDir? })` is the public form of `sourceSpecs` and the folder rules in `src/cli/folders.ts`. With no arguments it finds `nf.yaml` exactly as the CLI does, from the current folder up to the repository root, and loads the nearest `.env` the same way. It keeps adapter connections open across calls and releases them in `close()`, so a program that runs many small scripts does not sign on each time. `openProject` accepts the same policy fields on inline `sources` as in `nf.yaml`, such as `block:`, `restricted:` and the notes policy, and enforces them the same way.

### Running a script

`nf.run()` takes one of `saved` (a saved script's name), `file` (a path) or `script` (text), plus `args`, `mode`, `source`, `budget`, `returns`, `record`, `signal` and `onEvent`. It resolves to `{ ok, result, envelope, runId, error }`, where `error` is the envelope's error with its `code`, `message` and `next`.

`returns` takes a Zod schema or a JSON Schema. The SDK checks the result against either one, and a Zod schema also gives `result` its TypeScript type. This check is in addition to the script's own `meta.returns`, which nf checks inside the run.

There is deliberately no form that takes a JavaScript function, such as `nf.run(async () => …)`. A function looks as if it can use the program's variables, but the SDK would have to send its source text into the sandbox, where those variables do not exist. Accepting only text, files and saved scripts keeps the sandbox boundary visible in the code.

`record: false` runs with `runsDir: null`, so nf keeps no run folder. The result still carries every check and all the evidence, but the program can no longer resume or replay the run, save a saved script from it, or apply its proposed changes by run id (gap 8 under "Gaps the implementation must close").

### Progress and cancellation

`onEvent` receives structured events, such as `{ type: "statement", ref, source, rows, ms }`, `{ type: "phase", title }`, `{ type: "change.proposed", token, table, affected }` and `{ type: "note.proposed", id }`. `signal` takes an `AbortSignal`. When the host aborts, nf ends the run the way it ends one whose seconds budget is spent, and the envelope's error carries a code of its own, such as `ABORTED`, so the host can tell a cancelled run from a timed-out one. Both need changes to `run()`: an event callback beside the text `progress` callback, which becomes an adapter over the events, and a signal checked wherever the seconds budget is.

### Changes and approval

```ts
const p = await nf.propose({ saved: "close-stale-orders", args: { days: 30 } });
// p.changes: [{ token, table, verb, affected, sample: { before, after } }]; nf has committed nothing

// later, with the tokens a person approved:
const tokens = p.changes.map((c) => c.token);
const done = await nf.apply(p, { approve: tokens, by: "adam@example.com" });   // or nf.apply(p.runId, …)
```

`nf.propose` resolves to the same object as `nf.run`, plus `changes`, and `nf.apply` resolves to the same object as `nf.run`. `nf.apply` runs the proposal's script again, with the same arguments, in apply mode with `approve` set to the tokens. This is how nf applies a change today. Given the proposal object, the SDK already holds the script and the arguments. Given only a run id, which is what a web app or a workflow stores between the proposal and the approval, it needs both from the run's folder, and today a run folder keeps `script.ts` but not the arguments (gap 8 under "Gaps the implementation must close"). nf's ledger guarantees that a token applies at most once, and a change whose rows moved since the proposal fails with `CHANGE_DRIFTED`. Who may approve is the host's decision. The ledger does not record who approved today, so `by` needs a field in the ledger line, which is also gap 8.

### Runs, notes and saved scripts

```ts
await nf.runs.list({ since: "1d" });      // listRuns, plus a since filter it does not have today
await nf.runs.show(runId);                // showRun
await nf.runs.replay(runId);              // run({ replay: runId }): answers every call from the journal
await nf.notes.list({ source: "shop" });  // readNotes
await nf.notes.accept(noteId, { by: "adam@example.com" });
await nf.notes.check();                   // checkNotes: marks notes stale when their columns changed
await nf.scripts.list();                  // listSavedScripts, with each one's inputSchema
await nf.scripts.save("revenue-by-region", runId);   // saveScriptFromRun
```

## Saved scripts and the SDK

A saved script and the SDK are two layers of one system. A saved script is the unit of work. It is a file `<name>.ts` in `.nf/scripts/` that runs inside the sandbox, and its opening comment gives a description and one `@param` line per argument. The SDK is how a program outside the sandbox calls those units. The closest analogy is a stored procedure and a database driver.

Saved scripts already have what a callable function needs. nf builds a JSON Schema of the inputs from the `@param` lines and checks every call against it before anything is sent, and `nf mcp` already offers each saved script as an MCP tool of its own. The SDK reuses both:

| SDK call | What it does with saved scripts |
|---|---|
| `nf.run({ saved, args })` | Calls one by name; the arguments are checked against its `@param` schema |
| `nf.scripts.list()` | Gives each one's name, description and input schema, the list `nf mcp` builds its tools from |
| `nf.scripts.save(name, runId)` | Turns a good run into a saved script, as `nf scripts save --from-run` does |
| `nf.tools()` | Gives an agent the general tools, such as `run_script` for new questions, and, depending on open question 3, one tool per saved script |
| `nf.propose()` and `nf.apply()` | Propose with a saved script, and apply by running it again with the approved tokens |

The lifecycle that ties them together:

1. An agent answers a new question with a one-off script, and nf records the run.
2. A person saves a run worth keeping as a saved script, after reading it, as they review code.
3. Programs, workflows and other agents call the saved script through the SDK, with checked inputs and fresh evidence on every run.

A typed client generated from the saved scripts, modeled on the `emit-ts` command of mcporter (an MCP client toolkit, see Related work), would give a program one typed function per saved script:

```ts
// generated by: nf emit-ts --out nf-client.ts
const shop = await createNfClient();
const rows = await shop.revenueByRegion({ year: 2025, region: "North" });
```

The same metadata could generate a CLI with one command per saved script, modeled on mcporter's `generate-cli` command ([#93](https://github.com/normalform-dev/nf/issues/93)). A generated CLI must reference `nf.yaml` or environment variables, never embed credentials.

## Running SQL without a script file

A program does not have to write a file to run custom SQL. Every nf run takes its script as text, so the SDK writes the script for it.

**One statement, from a tagged template.**

```ts
const year = 2025;
const r = await nf.sql`
  SELECT r.name AS region, SUM(l.amount) AS revenue
  FROM order_lines l JOIN orders o ON o.id = l.order_id
  JOIN customers c ON c.id = o.customer_id JOIN regions r ON r.id = c.region_id
  WHERE EXTRACT(YEAR FROM o.order_date) = ${year}
  GROUP BY 1 ORDER BY 2 DESC`;
r.result;   // the rows
r.runId;    // the run, with the statement in its evidence

// nf.sql returns a statement that runs only when awaited, so nf.propose can take it unrun.
const p = await nf.propose({ sql: nf.sql`UPDATE orders SET status = 'shipped' WHERE customer_id = ${5} AND status = 'open'` });
```

`nf.sql` is a tagged template like the `sql` inside a script. Each `${value}` becomes a bound parameter, and, as in a script, the statement runs only when it is awaited, so `nf.propose({ sql })` can take it before it runs. The SDK passes the template's pieces and values to a small built-in script, which rebuilds the same `sql` call inside the sandbox, so the guard reads the statement exactly as it reads one in a script.

**One statement, from a string.** `nf.query(text, params)` runs SQL that arrives as a string, such as from an agent or a configuration file, with its values bound. The sandbox's `sql` is only a tagged template today, deliberately, so that every value is bound; `nf.query` is the first way to run SQL that arrives as text, and it must pass every check a script's statement passes.

**A few statements, as script text.** `nf.run({ script })` takes any script, so a program can run several queries, check them against each other and return one result without a file.

**Files and saved scripts** are for work worth keeping, because they give a name, checked arguments, review, an MCP tool and, later, a typed client.

## nf inside agents

`nf.tools()` returns framework-neutral definitions, `{ name, description, inputSchema, zodShape, handler }`, where `inputSchema` is a JSON Schema and `zodShape` is the same input as a Zod shape for frameworks whose tool helper needs one, such as the Claude Agent SDK. The definitions cover a general `run_script` tool in observe mode, a `propose_change` tool, a `catalog` tool that lists the source's tables and columns, tools to read and propose field notes, and, depending on open question 3, one tool per saved script. There is no apply tool.

With the Claude Agent SDK, the definitions become an in-process MCP server, and the agent gets no shell or file tools, so it can reach the database only through nf:

```ts
import { query, createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";

const server = createSdkMcpServer({
  name: "nf",
  tools: nf.tools().map((t) => tool(t.name, t.description, t.zodShape, async (input) => ({
    content: [{ type: "text", text: JSON.stringify(await t.handler(input)) }],
  }))),
});

for await (const msg of query({
  prompt: "Which customers ordered in 2025 but had nothing shipped? Propose closing their open orders.",
  options: { mcpServers: { nf: server }, tools: [], allowedTools: ["mcp__nf__*"], permissionMode: "dontAsk", maxTurns: 20 },
})) {
  if (msg.type === "result" && msg.subtype === "success") console.log(msg.result);
}
```

With a Claude Managed Agent, the host program declares the same definitions as custom tools when it creates the agent, and then answers each `agent.custom_tool_use` event by running nf on its own machine. The agent runs in Anthropic's sandbox and never sees the database credentials:

```ts
const tools = Object.fromEntries(nf.tools().map((t) => [t.name, t]));
// The agent was created with these tools declared as custom tools; stream is the session's event stream.
for await (const event of stream) {
  if (event.type === "agent.custom_tool_use" && tools[event.name]) {
    const out = await tools[event.name].handler(event.input);
    await client.beta.sessions.events.send(session.id, {
      events: [{ type: "user.custom_tool_result", custom_tool_use_id: event.id,
                 content: [{ type: "text", text: JSON.stringify(out) }] }],
    });
  }
}
```

The same definitions serve any framework that takes a name, a description, a JSON Schema and a handler, such as the OpenAI Agents SDK or the Vercel AI SDK, and `nf mcp` remains the route for clients that speak MCP.

An agent that should write a script rather than call tools one by one fits the same API: the program gives the agent the `run_script` tool, or asks it for script text and runs that with `nf.run({ script })`, then checks the result with `returns`. When a run fails, the envelope's `error.next` is advice the program can send back to the agent.

## Examples

**A scheduled report** that reruns saved scripts and keeps the run ids, so `nf runs show <id>` shows exactly what ran:

```ts
import { writeFile } from "node:fs/promises";
const month = process.argv[2];   // such as 2025-11
const nf = await openProject({ config: "/srv/reports/nf.yaml" });
const [revenue, status] = await Promise.all([
  nf.run({ saved: "monthly-revenue", args: { month } }),
  nf.run({ saved: "orders-by-status", args: { month } }),
]);
await writeFile(`out/${month}.json`, JSON.stringify({ revenue: revenue.result, status: status.result, runs: [revenue.runId, status.runId] }));
await nf.close();
```

**A change a person approves, in a web app:**

```ts
app.post("/proposals/close-stale-orders", async (req, res) => {
  const p = await nf.propose({ saved: "close-stale-orders", args: { days: req.body.days } });
  res.json({ runId: p.runId, changes: p.changes });
});
app.post("/proposals/:runId/approve", async (req, res) => {
  // Applying by run id needs gap 8 under "Gaps the implementation must close".
  const done = await nf.apply(req.params.runId, { approve: req.body.tokens, by: req.user.email });
  res.json({ ok: done.ok });
});
```

**One step of a durable workflow.** With Temporal, each database step is an activity that makes one nf run and returns the run id and a small summary rather than the rows, which keeps the workflow's history small. The example shows one such activity. A workflow that changes data would call a propose activity, wait on a signal for a person's approval, and then call an apply activity.

```ts
export async function reconcile(month: string) {
  const r = await nf.run({ saved: "orders-vs-payments", args: { month }, returns: z.object({ gap: z.number() }) });
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
  return { gap: r.result.gap, runId: r.runId };
}
```

**Progress and cancellation:**

```ts
const ac = new AbortController();
setTimeout(() => ac.abort(), 30_000);
await nf.run({ file: "scripts/cohorts.ts", signal: ac.signal, onEvent: (e) => e.type === "statement" && console.log(e.ref, e.rows) });
```

## Gaps the implementation must close

1. **Exports.** Export the run store, notes, saved scripts, Toolbox functions and the error and policy types, and fix `docs/reference.md:865`.
2. **`openProject`.** Make the `nf.yaml`-to-sources code public, so a program keeps every policy the CLI enforces, and test that `block:`, `restricted:` and the notes policy survive.
3. **Structured events and cancellation in `run()`.** Add an event callback and an `AbortSignal`, and keep the text `progress` callback as an adapter over the events.
4. **Typed results.** `@param` lines describe only inputs. A typed client needs a result schema, from `meta.returns` or a new `@returns` line, and saved scripts rarely declare one today.
5. **Stability of saved scripts.** A program that depends on a saved script breaks when someone edits the file. The envelope already records the script's SHA-256 (`script.sha256`), so the SDK can warn when a script changed, or let a caller pin a script to a hash.
6. **SQL from a string.** `nf.query(text, params)` is the first way to run SQL that is not a tagged template. It must pass every check a script's statement passes, and refuse what a script could not run.
7. **The cost of a run per call.** Every call is a full run, with a run folder and a journal, which is what makes it auditable, but a program that runs many small queries piles up runs. `record: false` keeps the checks and evidence without the folder. Each call also starts a sandbox; that cost is small beside a database round trip, as long as `openProject` keeps connections open.
8. **Applying from a run id, and who approved.** `nf.apply(runId)` needs the proposal's script and arguments from the run's folder. A run folder keeps `script.ts` (`src/runtime/run.ts:976`), `result.json` (`:872`), `sources.json` (`:1069`), `journal.jsonl` (`src/runtime/journal.ts:42`) and any artifacts the script saved, but not the arguments or the name of the saved script it ran, so nf must start recording both. A proposal made with `record: false` cannot be applied by id at all. The ledger line (`src/runtime/ledger.ts`) records the token, run, source, state and time, but not who approved, so `by` needs a new field.
9. **Checking notes against the data.** `nf.notes.check()` today marks a note stale when its table's columns changed (`checkNotes`, `src/notes/index.ts:821`). Rechecking a note by running its evidence again is the subject of [#92](https://github.com/normalform-dev/nf/issues/92).
10. **Composition.** A saved script cannot call another inside the sandbox, so composition happens in the host through the SDK. That is consistent with nf being a library, and it should be stated in the docs.
11. **One list of callables.** A Toolbox tool is one parameterized SQL statement, while a saved script is TypeScript that can run many. Because `nf mcp` already offers both as tools, `nf.tools()` and a typed client should present them as one list of named functions.

## Related work

Nothing found combines agent-written scripts, checks on every statement, per-run evidence, field notes and token-based approval with a client SDK. The closest projects each have part of it:

- **Cloudflare Code Mode** runs agent-written TypeScript in a sandbox, logs every call, pauses calls that need approval and replays the script from the log. It knows nothing about databases and runs only on Workers or in a browser frame.
- **Windmill** has TypeScript workflows with approval steps, run history and database resources, but people write the scripts, nothing checks the SQL, and it is a server platform rather than a library.
- **AskDB** runs agent-written TypeScript in QuickJS against PostgreSQL and MongoDB with read-only validation, nf's execution model, without workflows, approvals, replay or an SDK.
- **mcporter** and MCP Toolbox's JavaScript SDK are client SDKs that call predefined tools. mcporter's `createRuntime`, `emit-ts` and `generate-cli` are the models for `openProject`, a typed client and a generated CLI.
- **Airflow's common-ai provider** runs a Claude Agent SDK loop with SQL tools inside a database workflow, in Python, with no sandbox or evidence.

Durable workflow engines, such as Temporal, DBOS, Vercel Workflow and Mastra, solve execution, retries and scheduling, which is why nf stays a library and lets them call it.

## Open questions

1. Does the SDK stay in the `normalform` package, or move to its own package with the agent helpers as optional dependencies?
2. Should `nf.query(text)` exist at all, or should SQL from a string go through the agent's `run_script` tool only?
3. Should `nf.tools()` include one tool per saved script by default, or only when asked, given that a large folder of saved scripts makes a long tool list?
4. Where do pending proposals live so that a person can approve one from another machine or process, and does the SDK need a list of open proposals?
5. Should the SDK pin saved scripts by hash by default, or only warn?
6. Should `record: false` be the default for `nf.sql`, which is meant for small queries, or should every call leave a run?
7. Should the result schema of a saved script come from `meta.returns` alone, or should `@returns` exist so that it sits beside the `@param` lines?

## A first slice

1. Widen the exports and fix `docs/reference.md:865`.
2. Add `openProject()`, built from `sourceSpecs` and `src/cli/folders.ts`, with tests that the source policies survive.
3. Add structured events and an `AbortSignal` to `run()`.
4. Add `nf.run`, `nf.sql`, `nf.propose`, and `nf.apply` given a proposal object, with typed results through `returns`.
5. Add `nf.tools()` with one worked example that plugs nf into a Claude Agent SDK loop.

`nf.runs`, `nf.notes` and `nf.scripts`, applying by run id, a typed client, a generated CLI, `nf.query` and the Managed Agents example come after.
