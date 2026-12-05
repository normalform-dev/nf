# Adapter protocol: lessons from the Language Server Protocol

*This design note dates from 5 December 2026. It is not part of the design doc export in `guide.md` and `reference.md`. It records a discussion between Adam and Claude about how Normal Form adapters should be specified, and a second model reviewed its conclusions.*

## Background

An adapter is the only code Normal Form needs for each database. The contract it implements is `spec/adapter.d.ts`, and today every adapter is TypeScript that runs inside the runtime's own process. Two earlier decisions in [ROADMAP.md](../ROADMAP.md) shape this note. Phase 1 adds custom connectors that load with `type: module` and run in process as trusted code. Phase 2 reaches databases that have a JDBC driver through a fork of Mapepire, behind one `mapepire` adapter.

The Language Server Protocol (LSP) solved a problem with the same shape. Before LSP, every editor needed its own plugin for every language. LSP defined one protocol, so each editor implements a client once and each language implements a server once. About 50 editors and more than 300 language servers now use it. LSP runs on JSON-RPC 2.0, usually over standard input and output, with the editor starting the server as a child process. Its specification is written as TypeScript types, and since version 3.17 it also publishes a generated `metaModel.json` from which SDKs in other languages are built. Normal Form has the same structure: agent hosts on one side, databases on the other, and the adapter in the place of the language server.

## Current State

```
agent ─► script ─► sandbox (QuickJS)
                      │  boundary A: script ↔ runtime, bridge.schema.json (planned, phase 1)
                      ▼
                   runtime (Node)
                      │  boundary B: runtime ↔ database, spec/adapter.d.ts (TypeScript interface)
        ┌─────────────┼──────────────────────────┐
  postgres adapter    mapepire adapter            type: module connector
  in process ✅        phase 2, not built          phase 1, not built
                      └─► Mapepire fork, --single over stdio ─► JDBC driver
                          (being prototyped; repository name not settled)
```

The contract has four properties that bear on this note. All of them were read from `spec/adapter.d.ts` on 5 December 2026:

- `transaction(fn, options)` takes a callback, and `fragments.bucket` and `fragments.decimal` are functions. Neither a callback nor a function can cross a process boundary.
- `cancel()` takes no argument and stops every statement the adapter has in flight. The design doc's table writes it as `cancel(call)`, but no call carries an id the adapter could match: `ExecuteOptions` holds only `maxRows` and `timeoutMs`. The runtime does give each call an evidence ref (`q1`, `q2` and so on) in `src/runtime/run.ts`, and the adapter never sees it.
- The dialect card carries the engine's `version`, but nothing records which version of the adapter contract an adapter implements.
- `AdapterError.position` is documented as a "1-based character position" without saying whether a character is a byte, a UTF-16 code unit or a Unicode code point.

## Problem Statement

Normal Form means to be a standard that many databases implement, as LSP is for languages, but its adapter boundary is defined only as a TypeScript interface for code in the same process. This note decides which of LSP's design choices Normal Form should adopt now, which it should define now and build later, and which it should not adopt.

## Analysis

| LSP choice | Normal Form today | What Normal Form should do |
|---|---|---|
| The standard is the wire messages, and TypeScript is only the notation | `adapter.d.ts` is an in-process interface | Read it as message definitions, and generate their schemas |
| Client and server exchange capabilities in `initialize` | The card states the adapter's features, and the runtime states nothing | Add the runtime's capabilities later, as a proposal |
| Additions are optional and labelled with the version that introduced them | No contract version | Add a contract version to the card now |
| The protocol was extracted from working implementations | PostgreSQL, then Db2 for i, then a spec draft in phase 5 | Keep this order |
| Positions in UTF-16 code units leaked from JavaScript into every server | Decimals as strings avoid one such leak; the unit of `position` is unstated | Name the unit now |
| Cancel by request id, `$/progress`, and partial results | `cancel()` stops everything, and `execute` returns all rows at once | Cancel by request id now, and page results when the wire protocol is built |
| Server-specific methods outside the core | No rule | Namespace engine-specific calls now |
| No official conformance suite, only community tools such as `lsp-test` and `pytest-lsp` | A conformance kit is planned for phase 1 | Test behaviour, and record whether a level was proven or only declared |

The last row is the clearest lesson. LSP servers that claim the same capability can behave very differently, because Microsoft publishes the specification and a list of implementations but no test suite. Normal Form's conformance kit addresses this, provided that it tests what an adapter does rather than trusting what its card says.

### Two boundaries

Normal Form has two boundaries that could each become a protocol, and the lessons apply to them differently. Boundary A, between a script and the runtime, is already named in the design doc as the core that does not depend on a programming language, and `bridge.schema.json` will define it in phase 1. Only the lessons about wire-first definition and versioning apply there. Boundary B, between the runtime and a database, is the adapter contract, and every row of the table applies to it. The rest of this note is about boundary B.

An earlier step of this discussion said that the adapter's JSON-RPC methods would be written into `bridge.schema.json`. This note corrects that. `bridge.schema.json` belongs to boundary A, and the adapter messages would go in a separate `adapter.schema.json`, generated from `spec/adapter.d.ts`.

### Where Mapepire sits

Mapepire's protocol is the driver layer underneath the `mapepire` adapter, in the way that the PostgreSQL wire protocol sits underneath node-postgres. It is not Normal Form's adapter protocol. Defining the adapter standard as wire messages therefore does not reopen the decision to generalize Mapepire, and Mapepire's own messages do not enter the adapter contract. An engine-specific feature can still reach a script through a namespaced call that the adapter offers, as the recommendation describes. Db2 for i's Visual Explain, which Mapepire serves as `dove`, could be offered that way. Mapepire's `cl` message runs CL commands, so it stays out entirely, because the read path must not be able to run commands.

### What cannot cross a wire today

Three parts of the contract would need a new shape before its schemas could be generated. These are proposals, because the MVP session is editing `spec/adapter.d.ts`:

- **Transactions.** `transaction(fn)` would become `begin`, `execute` with a transaction id, and `commit` or `rollback`. A single call that receives a list of statements would not work, because the runtime decides what to run next from earlier results inside the transaction. For an `UPDATE` it sets a savepoint, runs the change, rolls back to the savepoint, reads the affected rows as they were, and runs the change again (see `src/runtime/run.ts`).
- **Fragments.** `bucket` and `decimal` would become templates carried in the card, such as `to_char({expr}, 'YYYY-MM')`, so that the runtime fills them in.
- **Cancel.** `ExecuteOptions` would gain a `callId`, filled with the runtime's evidence ref, and `cancel()` would become `cancel(callId?)`, where no argument keeps today's meaning of stopping everything.

### Why the wire protocol can wait

LSP paid off because there were many editors to share one protocol. Normal Form has one runtime, and its first-party adapters are either TypeScript or reach their databases through Mapepire, so none of them needs a Normal Form wire protocol. The protocol starts to matter when someone writes an adapter in another language, such as Python or Go, for a database that has neither a usable Node driver nor a JDBC driver. Until then, defining the messages costs little and keeps the standard independent of any one language, while building the transport would serve no adapter.

### Out of process is not a trust boundary

An earlier version of this discussion argued that third-party connectors should run out of process by default, because a separate process would protect the runtime's credentials. That argument is wrong. A child process runs as the same operating-system user as the runtime, so it can read `nf.yaml`, the `.env` file and every inherited environment variable. Running out of process isolates crashes and memory, not credentials. Language servers are not a trust boundary either, which is why VS Code, for example, asks the user to trust a workspace before it runs that workspace's extensions and their language servers. Real credential isolation would need the runtime to pass each connector only its own source's credentials, and an operating-system sandbox around the process. Without those, a connector is trusted code wherever it runs, which matches the custom connectors section of phase 1.

The honest reasons to run an adapter out of process are adapters written in other languages and isolation from crashes. Neither is needed by any adapter planned today.

### Where the analogy stops

A language server reads code. An adapter holds credentials, signs on as an identity and must guarantee that a read cannot write. LSP has nothing like the identity record, the separate writer or the read-only layers, so the adapter protocol has to carry them explicitly rather than leave them to each implementation. Calls also run in one direction: LSP servers send requests to the editor, but adapters only answer the runtime, apart from notifications such as progress.

## Recommendation

Adopt four small changes to the contract now, because each costs little and avoids a migration later. First, the card gains a field naming the version of the adapter contract it implements, and the runtime refuses an adapter whose version it does not support. Second, `AdapterError.position` counts Unicode code points, and each adapter converts whatever unit its engine reports. A byte offset would depend on the encoding, and a UTF-16 offset would repeat the mistake LSP had to undo in 3.17. Third, `ExecuteOptions` carries a `callId` and `cancel` takes an optional call id. Fourth, calls that only one engine offers live under a namespace, such as `ibmi/visualExplain`, are offered through the card, and are never required.

Define the adapter calls as JSON-RPC messages generated from `adapter.d.ts` once transactions and fragments have a shape that can cross a wire, and build the transport only when the first adapter outside Node and JDBC needs it. Keep Mapepire as the driver layer under the `mapepire` adapter, and keep connectors in process as trusted code.

## Open Questions

- Should an adapter's conformance level be computed from its features and its last conformance run, instead of declared in its card? The roadmap's gates currently say that an adapter passes "at the level its card states", so this would change their wording.
- Should the runtime declare capabilities of its own, such as accepting Arrow or paged results, so that a newer adapter can tell what an older runtime accepts?
- Which user would need a connector to run out of process, and would they also need the operating-system sandbox that credential isolation requires?
