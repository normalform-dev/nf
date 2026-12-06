# Use an MCP Toolbox tools.yaml

If your team already describes its databases and SQL tools in a `tools.yaml` for [MCP Toolbox for Databases](https://mcp-toolbox.dev), `nf` can read that file as it is. At the end of this page, a script calls your Toolbox tools as `tools.<name>({ ... })`, each call runs under the same read-only checks, budgets and evidence as a `sql` call, and a tool whose parameter comes from a signed-in user's token gets that value from a token you pass to `nf`.

We'll do this in three steps: point `nf` at the file, call a tool from a script, and pass a token for the tools that need one.

On this page `nf` reads the file itself and signs on with its own PostgreSQL adapter. To have MCP Toolbox open the source and run its tools instead, which also serves Toolbox's prebuilt tools such as `postgres-list-tables`, name the file in a `type: toolbox` source, as [MCP Toolbox sources](dbs/toolbox.md) describes.

## How a tools.yaml maps

`nf` reads Toolbox's flat format, in which each resource is one YAML document with a `kind` and a `name`, separated by `---`:

| In `tools.yaml` | In `nf` |
|---|---|
| `kind: source` with `type: postgres` | A source that `nf`'s PostgreSQL adapter connects to, with the same host, port, database, user and password |
| `kind: tool` with `type: postgres-sql` | A named tool, which a script calls as `tools.<name>({ ... })` and which returns rows like `sql` |
| `kind: toolset` or `kind: group` | A set of tools, which `--toolset` uses to limit what a run offers |
| `kind: authService` with `type: generic` or `google` | A service whose tokens `nf` verifies before the run starts |
| `authServices` on a parameter, and `authRequired` on a tool | A parameter that `nf` fills from a claim of the verified token, and a tool that needs a token |

`nf` reports documents of other kinds, such as `prompt`, in the envelope's `warnings` and skips them. It refuses a file with `BAD_CONFIG` when it holds something that would change what a tool does and that `nf` cannot honour, such as a source type other than `postgres` or a statement that writes. The [reference](reference.md#mcp-toolbox-files) lists every such case.

## What you need

- `nf` built as the [quickstart](quickstart.md#build-nf) describes.
- A `tools.yaml` with at least one `postgres` source, whose `user` is a role that may only read, as [Security](security.md#set-up-the-identities) describes. `nf` refuses to read as a role that may write.
- The environment variables that the file refers to as `${NAME}`, set in your shell.

## Point nf at the file

This page uses a file like the following, which reads the sample shop from the README. Your own file works the same way:

```yaml
kind: source
name: shop-pg
type: postgres
host: ${PGHOST:127.0.0.1}
port: ${PGPORT:54329}
database: shop
user: nf_reader
password: ${NF_READER_PASSWORD}
---
kind: tool
name: revenue-by-region
type: postgres-sql
source: shop-pg
description: Revenue of one region in one year.
parameters:
  - name: region
    type: string
    description: The region's name, such as Central.
  - name: year
    type: integer
    description: The year, such as 2025.
statement: |
  SELECT r.name AS region, SUM(l.amount) AS revenue
  FROM order_lines l
  JOIN orders o ON o.id = l.order_id
  JOIN customers c ON c.id = o.customer_id
  JOIN regions r ON r.id = c.region_id
  WHERE r.name = $1 AND o.order_date >= make_date($2, 1, 1) AND o.order_date < make_date($2 + 1, 1, 1)
  GROUP BY r.name;
```

`nf` fills in `${NAME}` and `${NAME:default}` as Toolbox does. Pass the file to any `nf` command with `--tools-file`, which you can repeat for several files:

```bash
nf run question.ts --tools-file tools.yaml
```

When `nf` finds no `nf.yaml` in the current folder, or in a parent folder up to the repository root, the Toolbox file is the whole configuration, and the run uses its first source. When it finds one, it adds the Toolbox file's sources to those of that `nf.yaml`, and a Toolbox source with the name of a source in `nf.yaml` stops the command with `BAD_CONFIG`. When the Toolbox files are the whole configuration, `nf types` writes `.nf/types` beside the first Toolbox file by default, writes `.nf/.gitignore` there, and checks the saved scripts in `.nf/scripts/` beside that file. Such a configuration keeps its runs in `~/.nf/runs`, and it has no field notes folder unless `--notes-dir` or `NF_NOTES_DIR` names one, as [Where nf keeps its data](reference.md#where-nf-keeps-its-data) explains. To keep the file beside an `nf.yaml` instead, list it there, relative to `nf.yaml`:

```yaml
toolbox:
  - tools.yaml
```

The Toolbox sources then join the sources of `nf.yaml`, and `--source shop-pg` picks one, as for any source. A Toolbox source may not have the name of a source that `nf.yaml` already has.

## Call a tool from a script

A script calls a tool by its name and passes the parameters as one object. A name with a hyphen needs brackets. Write `question.ts`:

```ts
export const meta = { name: "central-revenue", description: "Revenue of the Central region in 2025" };

export default async function () {
  const rows = await tools["revenue-by-region"]({ region: "Central", year: 2025 });
  return rows[0].revenue;
}
```

Run it:

```bash
nf run question.ts --tools-file tools.yaml
```

The envelope's `result` is `"1463915.10"`, and its evidence has one entry of `kind: "tool"` that names the tool and holds the statement as sent and the values bound to `$1` and `$2`. `nf` checks each value against the type the file declares, and stops the run with `BAD_ARGS` before anything is sent when a value is missing, has the wrong type or breaks the parameter's `allowedValues`, `minValue` or `maxValue`.

A tool call takes `.opts({ label, phase, limit })` like `sql`, and works inside `parallel` and `pipeline`. A run offers the script only the tools whose source it has, so when the configuration has several sources, name the tools' source with `--source`.

## Act for a signed-in user

A Toolbox parameter can be filled from a claim of the caller's token instead of by the caller:

```yaml
kind: authService
name: shop-auth
type: generic
audience: nf-shop
authorizationServer: https://idp.example.com
---
kind: tool
name: my_orders
type: postgres-sql
source: shop-pg
description: The orders of the signed-in customer.
parameters:
  - name: customer_id
    type: integer
    description: From the caller's token.
    authServices:
      - name: shop-auth
        field: customer_id
statement: SELECT id, order_date, status FROM orders WHERE customer_id = $1
authRequired:
  - shop-auth
```

Replace `https://idp.example.com` and `nf-shop` with your identity provider and the audience its tokens carry. Put the user's token in a file, and pass it with `--auth`, naming the auth service:

```bash
nf run my-orders.ts --tools-file tools.yaml --auth shop-auth=token.jwt
```

Before the script starts, `nf` checks the token's signature against the keys that the provider's discovery document names, then its audience and expiry, as Toolbox does. In the script, `tools.my_orders()` takes no `customer_id`: `nf` binds the token's `customer_id` claim. A script that passes `customer_id` itself is stopped with `BAD_ARGS`, a call without a token for `shop-auth` is stopped with `AUTH_REQUIRED` (exit 5), and a token that fails a check stops the run with `AUTH_REQUIRED` before the script starts. [Security](security.md#tokens-and-claims) says what the script and the envelope learn about the token.

The token limits what `tools.my_orders` reads, but not what the script reads. The same script can also send `` sql`SELECT * FROM orders` `` on the same source, which returns every customer's orders that the reading identity may read. To keep a run to one user's rows, limit the reading identity itself, with grants or row-level security, as [Security](security.md#tokens-and-claims) explains.

A library caller passes the same tokens as `run({ ..., toolbox, identity: { "shop-auth": token } })`.

## Limit a run to a toolset

A toolset in the file limits which tools a run offers:

```bash
nf run my-orders.ts --tools-file tools.yaml --toolset customer --auth shop-auth=token.jwt
```

A script that reads a tool outside the toolset gets an error that lists the tools it may call. A toolset limits only the named tools: the script still has `sql` and `catalog` on the same sources, so the reading identity's grants are what limit the data a run can read.

## Next steps

- [Reference](reference.md#mcp-toolbox-files) lists what `nf` reads in a Toolbox file, what it refuses, and the options `--tools-file`, `--toolset` and `--auth`.
- [Security](security.md#tokens-and-claims) explains how tokens and claims are kept from the script.
- [Use nf from an MCP client](mcp.md) serves these tools to an MCP client with `nf mcp`, each as a tool of its own, with the token from `NF_AUTH_<SERVICE>`.
