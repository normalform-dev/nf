#!/usr/bin/env node
// The nf command: run one SQL statement against a configured source and print its rows.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  type Config,
  findConfig,
  getSource,
  loadConfig,
  UsageError,
} from "./config.js";
import { connect, DbError } from "./drivers.js";
import { type Format, writer } from "./format.js";
import { learn, refresh } from "./learn.js";
import { loggedQuery } from "./log.js";
import { about, aboutJson, path, pathText } from "./model.js";

const VERSION = "0.2.0";

// This text is everything an agent is told about nf. Keep it short and keep it to facts, not advice.
const HELP = `nf runs SQL against the databases configured in nf.yaml and prints the rows.

Usage:
  nf sources                      list the sources: name, driver, read-only
  nf sql <source> [SQL]           run one statement; the SQL comes from the
                                  argument, from -f <file>, or from stdin
  nf learn <source>               build the source model (postgres, db2i)
  nf about <source> [table]       print the model: tables, rows, columns,
                                  joins with cardinality, wrong names seen
  nf path <source> <from> <to>    print the shortest known join path
Options:
  -p, --param <value>   bind a parameter, in order ($1, $2 on postgres; ? on db2i)
  --json                print a JSON array of row objects
  --ndjson              print one JSON object per row
  --csv                 print CSV with a header line (default: TSV)
  -f, --file <path>     read the SQL from a file
  --config <path>       nf.yaml to use (default: $NF_CONFIG, ./nf.yaml or a
                        parent's, then ~/.config/nf/nf.yaml)

Output: rows go to stdout. tsv prints a header line, escapes tab, newline and
backslash as \\t \\n \\\\, and prints NULL as \\N. One line on stderr reports the row
count and the time taken. Errors go to stderr with the database's SQLSTATE.
Exit codes: 0 ok, 1 the database refused or failed the statement, 2 usage or
configuration error.

Each call opens its own connection and runs one statement, so calls compose
in the shell: run them in parallel with & and wait, pipe json to jq, loop over
results, or save a sequence of calls as a bash script that takes arguments and
passes them with -p.

A read-only source runs each statement in a read-only transaction (postgres)
or with the driver's read-only access (db2i), which refuses every statement
other than a query; a write fails with an error.

A TypeScript or JavaScript script in a project that depends on the normalform
package uses the same sources and gets the rows that --json prints:
  import { source } from "normalform";
  const rows = await source("shop").sql\`SELECT * FROM t WHERE id = \${id}\`;

The source model is a graph in .nf/<source>/model.db beside nf.yaml. nf learn
builds it from the catalog and a profile of the data. nf logs every nf sql
call (SQL, ok or error, columns, row count, ms; no values) to
.nf/<source>/log.ndjson; nf about and nf path first add the joins those
statements used and the wrong names their errors reported. nf sql
<source>.model runs SQLite SQL on the graph: tables nodes(id, kind, name,
props) and edges(src, dst, kind, props), props as JSON; views tables, columns,
joins, misnames, top_values. Node kinds: table, column, value, misname. Edge
kinds: has_column, has_value, references (declared), joins (observed or
inferred), same_domain, resolves_to. A join's cardinality N:1 is many from-rows
per to-row; verified joins carry match fractions and their check SQL.

Values keep the driver's types, in --json and in the client alike. On postgres
a bigint such as COUNT(*) is a number when it fits exactly, a numeric such as
SUM of a numeric column is a string so it stays exact, and a date or time is
the text PostgreSQL sends. On db2i, DECIMAL and BIGINT values are strings.`;

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      param: { type: "string", short: "p", multiple: true },
      json: { type: "boolean" },
      ndjson: { type: "boolean" },
      csv: { type: "boolean" },
      file: { type: "string", short: "f" },
      config: { type: "string" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
  const [cmd, ...rest] = positionals;
  if (values.version) return out(`${VERSION}\n`);
  if (values.help || !cmd) return out(`${HELP}\n`);
  const cfg = () => loadConfig(findConfig(values.config));

  if (cmd === "sources") return out(sources(cfg()));
  if (cmd === "learn" || cmd === "about" || cmd === "path") {
    const [name, a, b, ...extra] = rest;
    const want = { learn: 0, about: 1, path: 2 }[cmd];
    if (!name || extra.length || (cmd === "path" ? !b : b !== undefined))
      throw new UsageError(
        `usage: nf ${cmd} <source>${["", " [table]", " <from> <to>"][want]}`,
      );
    const src = getSource(cfg(), name);
    if (src.driver === "model")
      throw new UsageError(
        `nf ${cmd} takes the source itself; ${name} is its model, which nf sql reads`,
      );
    if (cmd === "learn") {
      process.stderr.write(await learn(src));
      return 0;
    }
    const db = await refresh(src);
    try {
      if (cmd === "about")
        return out(
          values.json
            ? `${JSON.stringify(aboutJson(db, a), null, 1)}\n`
            : about(db, name, a),
        );
      const hops = path(db, a!, b!);
      return out(
        values.json ? `${JSON.stringify(hops)}\n` : pathText(hops, a!, b!),
      );
    } finally {
      db.close();
    }
  }
  if (cmd !== "sql")
    throw new UsageError(`unknown command "${cmd}"; run nf --help`);

  const [name, sqlArg, ...extra] = rest;
  if (!name) throw new UsageError("usage: nf sql <source> [SQL]");
  if (extra.length) throw new UsageError("quote the SQL as one argument");
  if (sqlArg !== undefined && values.file)
    throw new UsageError("give the SQL as an argument or with -f, not both");
  const picked = (["json", "ndjson", "csv"] as const).filter((f) => values[f]);
  if (picked.length > 1)
    throw new UsageError(
      `give one of --json, --ndjson and --csv, not ${picked.map((f) => `--${f}`).join(" and ")}`,
    );
  const format: Format = picked[0] ?? "tsv";
  const sql =
    sqlArg ??
    (values.file
      ? readFile(values.file)
      : process.stdin.isTTY
        ? ""
        : readFileSync(0, "utf8"));
  if (!sql.trim()) throw new UsageError("no SQL given");

  const src = getSource(cfg(), name);
  const started = performance.now();
  const conn = await connect(src);
  let rows = 0;
  try {
    const res = await loggedQuery(conn, src, sql, values.param ?? []);
    const w = writer(format, res.columns);
    let closed = false;
    const onError = (e: NodeJS.ErrnoException) => {
      if (e.code === "EPIPE") closed = true;
    };
    process.stdout.on("error", onError);
    await write(w.header(res.columns));
    for await (const batch of res.batches) {
      await write(w.rows(batch, rows === 0));
      rows += batch.length;
      if (closed) break;
    }
    if (!closed) await write(w.end(rows > 0));
    const ms = Math.round(performance.now() - started);
    const affected = res.affected();
    process.stderr.write(
      affected !== null && res.columns.length === 0
        ? `-- ${affected} row${affected === 1 ? "" : "s"} affected (${ms} ms)\n`
        : `-- ${rows} row${rows === 1 ? "" : "s"} (${ms} ms)\n`,
    );
  } finally {
    await conn.close().catch(() => {});
  }
  return 0;
}

function sources(cfg: Config): string {
  const lines = Object.keys(cfg.raw).map((name) => {
    try {
      const s = getSource(cfg, name);
      const ro =
        s.driver === "command"
          ? "set by the command"
          : s.readOnly
            ? "read-only"
            : "read-write";
      return `${name}\t${s.driver}\t${ro}`;
    } catch (e) {
      return `${name}\terror\t${(e as Error).message}`;
    }
  });
  return `name\tdriver\taccess\n${lines.join("\n")}\n`;
}

function readFile(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    throw new UsageError(`cannot read ${path}`);
  }
}

// Wait for the pipe to take each chunk, so a large result is not cut off when the process ends.
function write(s: string): Promise<void> {
  if (!s) return Promise.resolve();
  // The callback runs once the chunk is flushed or the write failed (a closed pipe), so no listener piles up.
  return new Promise((ok) => process.stdout.write(s, () => ok()));
}

function out(s: string): number {
  process.stdout.write(s);
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    if (e instanceof DbError) {
      process.stderr.write(
        `nf: error: ${e.message}${e.sqlstate ? ` [SQLSTATE ${e.sqlstate}]` : ""}\n`,
      );
      process.exitCode = 1;
    } else if (
      e instanceof UsageError ||
      (e as { code?: string }).code?.startsWith("ERR_PARSE_ARGS")
    ) {
      process.stderr.write(`nf: ${e.message}\n`);
      process.exitCode = 2;
    } else {
      process.stderr.write(
        `nf: ${e instanceof Error ? e.message : String(e)}\n`,
      );
      process.exitCode = 1;
    }
  },
);
