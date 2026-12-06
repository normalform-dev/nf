# Troubleshooting

This page covers the problems that a person fixes. An agent that meets one of them stops and tells you what the message says, so each entry is titled with what you see: a symptom, a message, or an error code. The errors that a script fixes, such as `UNKNOWN_COLUMN`, are in [the reference](reference.md#error-codes), and `nf guide <CODE>` explains any code.

## Setup and connection

### An MCP client shows no NormalForm tools

This happens when `nf mcp` stops at start. Run the client's command by hand:

```bash
node /path/to/nf/dist/src/cli/main.js mcp --config /path/to/nf.yaml
```

A working server prints `nf mcp: serving shop on stdio`; press Ctrl-D. Otherwise, fix the error it prints. Then list under the client's `env` each variable that `nf.yaml` reads as `${NAME}` with no default, since the client passes on few of yours, and restart the client.

### `no nf.yaml or nf.yml in this folder or its parents up to the repository root`

`nf` looks for `nf.yaml`, then `nf.yml`, in the current folder and each parent, and stops at the repository root, the nearest folder that holds `.git`. Outside a repository, it reads only the current folder. It reads your home folder only when it starts there. Run `nf` inside the project, or name the file with `--config` or `NF_CONFIG`.

### `no nf.yaml or nf.yml in this folder` from `nf mcp`

`nf mcp` never searches parent folders. Without `--config` or `NF_CONFIG`, it reads only the folder that the client starts it in, which is rarely your project. Register the server with `--config` and the absolute path of `nf.yaml`, as [Use nf from an MCP client](mcp.md#add-it-to-the-client) shows.

### `source shop: sign-on failed: ...`

`nf` could not connect as the reader or writer. The message's end gives the cause:

| Message ends with | Fix |
|---|---|
| `connect ECONNREFUSED 127.0.0.1:54399` | Start the database, or fix `host` and `port` |
| `password authentication failed for user "nf_reader"` | Set the variable that `password` reads |
| `database "nosuchdb" does not exist` | Fix `database` |
| `Hostname/IP does not match certificate's altnames` | On a Db2 for i source with `server`, set `host` to a name that the Mapepire server's certificate lists, which the message names after `DNS:` |
| `unable to verify the first certificate` or `self-signed certificate` | On a Db2 for i source with `server`, save the Mapepire server's certificate as a PEM file and set `server.ca` to its path |

With a wrong password, `nf sources --check` exits 5:

```json
      "check": {
        "ok": false,
        "error": {
          "code": "SIGN_ON_FAILED",
          "message": "source shop: sign-on failed: password authentication failed for user \"nf_reader\"",
          ...
```

### A run seems slow

`nf run` prints each call's rows and time on stderr as the call finishes:

```text
$ nf run examples/scripts/revenue.ts --config examples/nf.yaml --args '{"year":2025}' > /dev/null
▸ Aggregate
  q2 · shop · top 5 customers · 5 rows · 38 ms
  q1 · shop · revenue by region and month · 60 rows · 71 ms
```

Check the slow statement's plan with `.explain()`, then filter on an indexed column or aggregate in SQL. A statement stops with `TIMEOUT` after its source's `statementTimeoutMs` in `nf.yaml` (30 seconds by default), and a run with `TIME_EXCEEDED` after its `seconds` budget (120).

### `the Toolbox sidecar is not built`

A `type: toolbox` source needs the sidecar binary, which is not in the installed package. Build it once from a clone of `nf` with `npm run build:toolbox`, which needs Go 1.27.4 or newer, or set `NF_TOOLBOX_DIR` to the folder that holds `nf-toolbox-sidecar`. See [MCP Toolbox sources](dbs/toolbox.md#build-the-sidecar).

### `the default folder of field notes is now .nf/notes/ beside nf.yaml, but ... exists`

`nf` keeps field notes, saved scripts and runs in the `.nf/` folder beside `nf.yaml` by default. Your project still has a `notes/` or `scripts/` folder beside `nf.yaml` from before, so `nf` keeps using it and says so on stderr, or in the envelope's `warnings` for `nf run`. Either move the folder into `.nf/` (for example `mv notes .nf/notes`), or keep it by adding `notes: notes` or `scriptsDir: scripts` to `nf.yaml`. Either way the warning stops. When the warning says that both folders exist, move the files of the old folder into the new one and delete the old one, because `nf` reads only the old one until then.

If `.nf/.gitignore` holds only `*`, git ignores the moved notes and scripts too. Delete that file and let `nf` write the new one, which ignores everything in `.nf/` except notes and saved scripts, as [Where nf keeps its data](reference.md#where-nf-keeps-its-data) shows.

### `run ... is not in .../.nf/runs`

Runs made before `nf` kept them beside `nf.yaml` are still in `~/.nf/runs`. Pass `--runs-dir ~/.nf/runs` to `nf runs show`, `--resume`, `--replay` or `nf scripts save --from-run` to read one of them. Their ledger of applied tokens is still read: while the runs folder is the default, `apply()` refuses a token that `~/.nf/runs/ledger.jsonl` lists as applied, as it did before.

### `approved token chg_... was not proposed in this run, so nothing was applied for it`

A run in apply mode returned without proposing the token you passed with `--approve`, so it committed nothing for that token and still exited 0. Either the token is mistyped, or the data changed after the propose run, so that the same script now proposes a change with another token. Compare the token with the one in the envelope's `changes`. When they differ only because the data changed, read the new proposal's row count and sample before you approve its token.

## Error codes that a person fixes

Each entry gives what the code means and what has to change, outside the script. The source fields that some entries name, such as `allowWritableReader` and `allowSpecialAuthorities`, are described in the [nf.yaml reference](reference.md#nfyaml), and [Security](security.md) says when setting them is safe.

<!-- nf:gen troubleshooting-codes -->
<a id="denied"></a>

### `DENIED` (exit 4)

The identity lacks the privilege, or the workspace refused to read a file. The reading identity lacks a privilege, which only a person can grant. `nf guide DENIED` and [the reference](reference.md#denied) say more.

<a id="sign_on_failed"></a>

### `SIGN_ON_FAILED` (exit 5)

A source or its writer could not sign on, its url cannot be parsed, or a connector's connect threw. The source's url, credentials or network need fixing in `nf.yaml` or its environment, which a script cannot do. `nf guide SIGN_ON_FAILED` and [the reference](reference.md#sign_on_failed) say more.

<a id="bad_config"></a>

### `BAD_CONFIG` (exit 2)

`nf.yaml` or a file it names is invalid, or a variable it reads is unset or empty and has no default. `nf.yaml`, a file it names or an environment variable it reads needs fixing, which a script cannot do. `nf guide BAD_CONFIG` and [the reference](reference.md#bad_config) say more.

<a id="no_config"></a>

### `NO_CONFIG` (exit 2)

`nf` cannot find `nf.yaml`. `nf` reads the file that `--config` or `NF_CONFIG` names, or else the nearest `nf.yaml` or `nf.yml` from the current folder up to the repository root. `nf guide NO_CONFIG` and [the reference](reference.md#no_config) say more.

<a id="adapter_contract"></a>

### `ADAPTER_CONTRACT` (exit 2)

A source's adapter states no contract version, states one that is not MAJOR.MINOR, or implements a major version other than 1. The source's connector must implement version 1 of the adapter contract. `nf guide ADAPTER_CONTRACT` and [the reference](reference.md#adapter_contract) say more.

<a id="not_seeded"></a>

### `NOT_SEEDED` (exit 2)

`nf adapter test` found that the source's database does not hold the seeded shop, so it sent nothing that could write. `nf adapter test` needs a database that holds the seeded shop. `nf guide NOT_SEEDED` and [the reference](reference.md#not_seeded) say more.

<a id="identity_unsafe"></a>

### `IDENTITY_UNSAFE` (exit 5)

The reading identity can bypass read-only mode, such as a superuser, and the source does not set `allowSpecialAuthorities`. The source needs a reading identity without those authorities. `nf guide IDENTITY_UNSAFE` and [the reference](reference.md#identity_unsafe) say more.

<a id="auth_required"></a>

### `AUTH_REQUIRED` (exit 5)

A named tool needs a verified token that the run does not have, or a token of the run's identity failed verification. The run needs a valid token for the auth service the message names, which `nf` run takes with `--auth` and `nf` mcp from `NF_AUTH_<SERVICE>`. `nf guide AUTH_REQUIRED` and [the reference](reference.md#auth_required) say more.

<a id="identity_may_write"></a>

### `IDENTITY_MAY_WRITE` (exit 5)

The reading identity holds a write privilege, and the source does not set `allowWritableReader`. The source needs a reading identity that cannot write. `nf guide IDENTITY_MAY_WRITE` and [the reference](reference.md#identity_may_write) say more.

<a id="approval_required"></a>

### `APPROVAL_REQUIRED` (exit 7)

The change was not proposed in this run, its token is not approved, an `apply()` of the token already started in this run, or the ledger shows that an earlier run applied it or may have. Only a person approves a change's token, and `nf` applies each token at most once. `nf guide APPROVAL_REQUIRED` and [the reference](reference.md#approval_required) say more.

<a id="change_drifted"></a>

### `CHANGE_DRIFTED` (exit 7)

At apply, the change touched a different number of rows, or the rows held other values than when it was proposed, so it was rolled back. The data changed after the proposal, so the change needs a new proposal and a new approval. `nf guide CHANGE_DRIFTED` and [the reference](reference.md#change_drifted) say more.
<!-- /nf:gen -->
