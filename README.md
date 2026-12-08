# NormalForm (`nf`)

`nf` gives an AI agent one command for running SQL on any database you configure. The agent calls it from its own shell, so it can combine `nf` with everything the shell already offers.

```console
$ nf sql shop "SELECT name FROM regions ORDER BY name"
name
Central
East
North
South
West
-- 5 rows (12 ms)
```

## How it works

You describe each database once in `nf.yaml`. The agent runs `nf sql <source> "<SQL>"`, and `nf` connects, runs that one statement, prints the rows and exits.

```mermaid
flowchart LR
  A[Agent] -->|bash| N["nf sql shop '...'"]
  A -->|import| S["normalform client<br/>(TypeScript)"]
  N --> C[nf.yaml]
  S --> C
  C --> P[(PostgreSQL)]
  C --> I[(Db2 for i)]
  C --> X[(Any database<br/>with a CLI)]
```

Four terms come up in the rest of the docs:

| Term | Meaning |
|---|---|
| **Source** | A named database in `nf.yaml`, such as `shop` |
| **Driver** | How `nf` reaches a source: `postgres`, `db2i`, or `command` for any database with a command-line client |
| **Read-only** | Every source is read-only unless it sets `readOnly: false`; the database or its driver refuses writes |
| **Client** | The `normalform` package, which gives TypeScript and JavaScript scripts the same sources |

## Quickstart

You need Node.js 22.18 or later and a PostgreSQL database you can read.

1. Build and install `nf` from a clone. It isn't on npm yet.

   ```bash
   git clone https://github.com/normalform-dev/nf.git
   cd nf && npm ci && npm run build && npm link
   ```

2. Create `nf.yaml` in your project folder. `nf` also finds it from any subfolder, and falls back to `~/.config/nf/nf.yaml`. Change the URL to your database:

   ```yaml
   sources:
     shop:
       driver: postgres
       url: postgres://reader:${PGPASSWORD}@db.example.com:5432/shop
   ```

   `nf` fills `${PGPASSWORD}` from the environment, or from a `.env` file beside `nf.yaml`.

3. Check that `nf` sees the source and can query it:

   ```console
   $ nf sources
   name   driver    access
   shop   postgres  read-only
   $ nf sql shop "SELECT 1 AS ok"
   ok
   1
   -- 1 row (14 ms)
   ```

## Give it to an agent

The agent needs nothing beyond `nf --help`. Either add one line to its instructions, such as "Use `nf` (see `nf --help`) to query the databases", or install the `nf` skill, a 170-word note that tells the agent `nf` exists and where to look. This command installs it for Claude Code and other agents that read skills:

```bash
npx skills add normalform-dev/nf --skill nf -g
```

## The source model

`nf` logs every statement it runs, without row or parameter values, in `.nf/<source>/` beside `nf.yaml`. `nf learn <source>` reads the catalog and profiles the data into a graph of tables, columns and joins, and each later `nf about` or `nf path` adds the joins the logged statements used and the wrong names their errors reported. Every join that no foreign key declares is checked against the data for its cardinality and how many of its values match.

```console
$ nf learn shop
shop: 4 tables, 15 columns, 3 declared joins, 0 learned joins, 0 wrong names, from 0 log records (162 ms)
$ nf sql shop "SELECT o.customer FROM orders o"
nf: error: column o.customer does not exist at character 8 (hint: Perhaps you meant to reference the column "o.customer_id".) [SQLSTATE 42703]
$ nf about shop orders | tail -2
wrong names:
  orders.customer does not exist; orders.customer_id does (1x)
```

The graph is itself a source, so `nf sql shop.model "SELECT * FROM joins"` queries it. [The source model](docs/source-model.md) describes what is learned and how it is verified.

## Documentation

| Page | Read it to |
|---|---|
| [Databases](docs/databases.md) | Configure PostgreSQL, Db2 for i, or any database with a command-line client |
| [Scripts](docs/scripts.md) | Save multi-step queries as bash or TypeScript scripts |
| [Reference](docs/reference.md) | Look up every command, flag, config field, output format and client call |
| [Security](docs/security.md) | Understand what read-only protects and how to lock a source down |
| [Design](docs/DESIGN.md) | Learn why `nf` is this small and what was removed |
| [Source model](docs/source-model.md) | Learn what `nf learn`, `nf about` and `nf path` know about a source, and where it comes from |

To work on `nf` itself, see [CONTRIBUTING.md](CONTRIBUTING.md).
