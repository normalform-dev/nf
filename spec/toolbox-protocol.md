# The Toolbox sidecar protocol

Version 1. This is the contract between `nf` and a Toolbox sidecar, the MCP server that serves one MCP Toolbox source to `nf`. A `type: toolbox` source in `nf.yaml` starts one. The protocol is MCP itself, over standard input and output; this page fixes what `nf` relies on beyond MCP: the start command, the source description in the `initialize` result, and the four query tools. The shapes it names (Column, DialectCard, Identity, the catalog rows and the error) are those of [adapter.d.ts](adapter.d.ts).

## Start

```
nf-toolbox-sidecar --tools-file <path> [--source <name>]
```

The file is a Toolbox `tools.yaml` in Toolbox's flat format, one document per resource with `kind` and `name`. The sidecar fills in `${NAME}` and `${NAME:default}` from its environment, as Toolbox does: a variable that is set but empty counts as unset. `--source` names the source and may be left out when the file has exactly one. The sidecar decodes the source and the tools whose `source` is that source with Toolbox's own decoders, and it opens the source with Toolbox's own code before it reads its first message.

When it cannot start, the sidecar exits before the MCP session begins and writes the reason as its last line on standard error:

| Exit code | Meaning | What `nf` reports |
|---|---|---|
| 2 | The file, the source or a tool cannot be used, such as a missing variable, an unknown source, a source type the sidecar does not serve, or a tool named like a query tool | `BAD_CONFIG` |
| 3 | The source's connection or sign-on failed | A failed sign-on (`SIGN_ON_FAILED`) |

The sidecar exits when its standard input closes.

## The source description

The `initialize` result carries `_meta["nf/source"]`:

| Field | What it holds |
|---|---|
| `card` | The source's DialectCard. Its `level` is 2: the read path only |
| `identity` | The Identity the source signed on as |
| `readOnly` | Toolbox's own `IsReadOnly()` answer for the source |
| `source` | The source's name |
| `warnings` | Attached tools that were left out, each with the reason |

## The query tools

`tools/list` lists these four tools beside the attached Toolbox tools. Each returns its result in `structuredContent`. A database error is a result with `isError` set, whose `structuredContent` is the contract's AdapterError: `code`, and where the engine gives them `sqlstate`, `message`, `position` and `candidates`.

### execute

Runs one statement on the read path. The sidecar runs it alone in the engine's read-only transaction, on a connection it takes from the source's pool for that statement, and rolls the transaction back. It refuses a statement whose data does not arrive as rows, such as PostgreSQL's `COPY` to STDOUT or from STDIN, with `OTHER`.

| Argument | Meaning |
|---|---|
| `sql` | One statement, with parameters in the card's style |
| `params` | The parameters' values, in order |
| `maxRows` | At most this many rows; null or absent for every row |
| `timeoutMs` | The statement's deadline; the sidecar cancels it after that and reports `TIMEOUT` |

The result is `{ columns, rows, truncated }`: `columns` are Columns, with `origin` filled where the card states `features.columnOrigin`; `rows` are arrays of wire values in column order; `truncated` is true when the statement had more than `maxRows` rows.

### describe

`{ sql }` returns `{ columns }`, the statement's Columns, without running it.

### explain

`{ sql, params }` returns `{ estimatedRows, plan }`: the optimizer's estimate, or null when the engine gives none, and the plan as text.

### catalog

`{ kind, schema, table }` returns `{ rows }`. `kind` is `schemas`, `tables` (of `schema`, or the default schema), `columns` or `keys` (of `table`, written as `table` or `schema.table`). The rows are CatalogSchema, CatalogTable, CatalogColumn and CatalogKey.

## Cancel

`notifications/cancelled` with the id of a `tools/call` request stops that statement. The sidecar keeps reading messages while a statement runs, so a cancel reaches it.

## Attached tools

Every other tool in `tools/list` is a Toolbox tool attached to the source, with the input schema Toolbox's own MCP server would give it. A call runs it with Toolbox's own `Invoke`, and its result is `{ result }`, the value Toolbox returns, which carries no column types. A tool that needs an `authService` or an embedding model is left out and named in `warnings`.
