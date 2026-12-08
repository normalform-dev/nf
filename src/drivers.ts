// The three ways nf reaches a database. Each driver opens one connection, runs one statement, streams its
// rows in batches, and closes. Read-only is enforced by the database or its driver, never by parsing SQL.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import mapepire from "@ibm/mapepire-js";
import pg from "pg";
import Cursor from "pg-cursor";
import { type Source, UsageError } from "./config.js";
import { modelConnection } from "./model.js";

export type Row = unknown[];

export interface Result {
  columns: string[];
  /** Row batches, in order. Stopping early (a closed pipe) is allowed. */
  batches: AsyncIterable<Row[]>;
  /** Rows a write changed, known once the batches are done; null when the driver does not say. */
  affected(): number | null;
}

export interface Connection {
  query(sql: string, params: unknown[]): Promise<Result>;
  close(): Promise<void>;
}

/** An error the database raised, with its SQLSTATE when it gives one. */
export class DbError extends Error {
  constructor(
    message: string,
    readonly sqlstate?: string,
  ) {
    super(message);
  }
}

const BATCH = 500;

export function connect(src: Source): Promise<Connection> {
  switch (src.driver) {
    case "postgres":
      return postgres(src);
    case "db2i":
      return db2i(src);
    case "command":
      return Promise.resolve(command(src));
    case "model":
      return modelConnection(src);
  }
}

// PostgreSQL. Each statement goes over the extended protocol, which refuses more than one statement, so a
// stacked "COMMIT; DELETE ..." cannot end the read-only transaction and run a write after it.
// Date and time values stay as the text PostgreSQL sends, so no time zone is applied to them. A bigint, such
// as every COUNT(*), becomes a number when it fits exactly in one; numeric stays text, so it stays exact.
const TEXT_TYPES = new Set([1082, 1083, 1114, 1184, 1266]);
const int8 = (v: string) => (Number.isSafeInteger(Number(v)) ? Number(v) : v);
const types = {
  getTypeParser: (oid: number, format?: "text" | "binary") =>
    oid === 20
      ? int8
      : TEXT_TYPES.has(oid)
        ? (v: string) => v
        : pg.types.getTypeParser(oid, format ?? "text"),
};

async function postgres(src: Source): Promise<Connection> {
  const { url, options, ...rest } = src.conn as {
    url?: string;
    options?: Record<string, unknown>;
  };
  const client = new pg.Client({
    ...(url ? { connectionString: url } : {}),
    ...rest,
    ...options,
    types,
  } as pg.ClientConfig);
  client.on("error", () => {});
  try {
    await client.connect();
  } catch (e) {
    throw pgError(e);
  }
  return {
    async query(sql, params) {
      if (src.readOnly) await client.query("BEGIN TRANSACTION READ ONLY");
      const cursor = client.query(
        new Cursor(sql, params, { rowMode: "array" }),
      );
      const read = (n: number) =>
        new Promise<Row[]>((ok, fail) =>
          cursor.read(n, (err, rows) =>
            err ? fail(pgError(err)) : ok(rows as Row[]),
          ),
        );
      // A failed statement aborts the read-only transaction; end it, so the connection can run another statement.
      const first = await read(BATCH).catch(async (e) => {
        if (src.readOnly) await client.query("ROLLBACK").catch(() => {});
        throw e;
      });
      // pg-cursor keeps the statement's fields and command result on its private _result.
      const meta = (
        cursor as unknown as {
          _result: {
            fields: { name: string }[];
            rowCount: number | null;
            command: string;
          };
        }
      )._result;
      return {
        columns: meta.fields.map((f) => f.name),
        affected: () =>
          meta.command && meta.command !== "SELECT" ? meta.rowCount : null,
        batches: (async function* () {
          try {
            let rows = first;
            while (rows.length) {
              yield rows;
              if (rows.length < BATCH) break;
              rows = await read(BATCH);
            }
          } finally {
            await new Promise<void>((ok) => cursor.close(() => ok()));
            if (src.readOnly) await client.query("ROLLBACK").catch(() => {});
          }
        })(),
      };
    },
    close: () => client.end(),
  };
}

function pgError(e: unknown): Error {
  const err = e as {
    message?: string;
    code?: string;
    hint?: string;
    position?: string;
  };
  const hint = err.hint ? ` (hint: ${err.hint})` : "";
  const pos = err.position ? ` at character ${err.position}` : "";
  return new DbError(`${err.message ?? String(e)}${pos}${hint}`, err.code);
}

// Db2 for i, through the standard Mapepire server running on the IBM i. options are JDBC properties of the
// IBM Toolbox for Java driver; readOnly sets its "access" property to "read only", which the driver enforces.
async function db2i(src: Source): Promise<Connection> {
  const { host, port, user, password, ca, options } = src.conn as {
    host?: string;
    port?: number;
    user?: string;
    password?: string;
    ca?: string;
    options?: Record<string, unknown>;
  };
  if (!host) throw new UsageError(`sources.${src.name}.host is required`);
  const props = {
    ...options,
    ...(src.readOnly ? { access: "read only" } : {}),
  };
  const job = new mapepire.SQLJob(
    props as ConstructorParameters<typeof mapepire.SQLJob>[0],
  );
  try {
    await job.connect(
      {
        host,
        port: port ?? 8076,
        user,
        password,
        rejectUnauthorized: true,
        ...(ca ? { ca: readFileSync(ca, "utf8") } : {}),
      },
      "nf",
    );
  } catch (e) {
    throw new DbError(
      `cannot connect to ${host}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  // The server puts the SQLSTATE and SQLCODE at the end of the message: "text, 42704, -204".
  const fail = (e: {
    error?: string;
    sql_state?: string;
    message?: string;
  }): never => {
    let msg = e.error ?? e.message ?? String(e);
    let state = e.sql_state;
    const m = /^(.*), ([0-9A-Z]{5}), (-?\d+)$/s.exec(msg);
    if (m) [msg, state] = [`${m[1]} (SQLCODE ${m[3]})`, state ?? m[2]];
    // jt400 refuses a write under access=read only as an authorization failure, which reads as a sign-on problem.
    if (src.readOnly && state === "42505")
      msg += "; the source is read-only, so the driver refuses writes and CALL";
    throw new DbError(msg, state);
  };
  return {
    async query(sql, params) {
      const q = job.query<Record<string, unknown>>(
        sql,
        params.length
          ? {
              parameters: params as Parameters<typeof job.query>[1] extends {
                parameters?: infer P;
              }
                ? P
                : never,
            }
          : {},
      );
      const check = <
        T extends { success: boolean; error?: string; sql_state?: string },
      >(
        r: T,
      ) => {
        if (!r.success) fail(r);
        return r;
      };
      let r = check(await q.execute(BATCH).catch(fail));
      const columns = (r.metadata?.columns ?? []).map((c) => c.name);
      const toRow = (o: Record<string, unknown>) =>
        columns.map((c) => o[c] ?? null);
      return {
        columns,
        affected: () => (r.has_results ? null : r.update_count),
        batches: (async function* () {
          try {
            if (r.data?.length) yield r.data.map(toRow);
            while (r.has_results && !r.is_done) {
              r = check(await q.fetchMore(BATCH).catch(fail));
              if (r.data?.length) yield r.data.map(toRow);
            }
          } finally {
            await q.close().catch(() => {});
          }
        })(),
      };
    },
    close: () => job.close(),
  };
}

// Any database through its own command-line tool. nf writes the SQL to the command's stdin and reads the rows
// it prints in the format named by `output`, so the agent sees the same formats whatever the tool prints.
function command(src: Source): Connection {
  const { command: argv, output = "json" } = src.conn as {
    command?: string[];
    output?: string;
  };
  if (!Array.isArray(argv) || !argv.length)
    throw new UsageError(
      `sources.${src.name}.command must be a list, such as [sqlite3, -json, shop.db]`,
    );
  if (!["json", "ndjson", "csv", "tsv"].includes(output))
    throw new UsageError(
      `sources.${src.name}.output must be json, ndjson, csv or tsv`,
    );
  return {
    async query(sql, params) {
      if (params.length)
        throw new UsageError(
          `source ${src.name} runs a command, which cannot bind -p parameters; put the values in the SQL`,
        );
      const text = await run(argv, sql);
      const { columns, rows } = parseOutput(text, output);
      return {
        columns,
        affected: () => null,
        batches: (async function* () {
          if (rows.length) yield rows;
        })(),
      };
    },
    close: async () => {},
  };
}

function run(argv: string[], input: string): Promise<string> {
  return new Promise((ok, fail) => {
    const child = spawn(argv[0]!, argv.slice(1), {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (b) => out.push(b));
    child.stderr.on("data", (b) => err.push(b));
    child.on("error", (e) =>
      fail(new UsageError(`cannot run ${argv[0]}: ${e.message}`)),
    );
    child.on("close", (code) => {
      const stderr = Buffer.concat(err).toString().trim();
      if (code !== 0)
        fail(new DbError(stderr || `${argv[0]} exited with code ${code}`));
      else ok(Buffer.concat(out).toString());
    });
    child.stdin.on("error", () => {});
    child.stdin.end(
      input.trimEnd().endsWith(";") ? `${input}\n` : `${input};\n`,
    );
  });
}

export function parseOutput(
  text: string,
  format: string,
): { columns: string[]; rows: Row[] } {
  if (format === "json" || format === "ndjson") {
    const trimmed = text.trim();
    const objs: Record<string, unknown>[] = !trimmed
      ? []
      : format === "json"
        ? JSON.parse(trimmed)
        : trimmed
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l));
    const columns = objs.length ? Object.keys(objs[0]!) : [];
    return { columns, rows: objs.map((o) => columns.map((c) => o[c] ?? null)) };
  }
  const table =
    format === "csv"
      ? parseCsv(text)
      : text
          .split("\n")
          .filter((l) => l !== "")
          .map((l) => l.split("\t"));
  const [columns = [], ...rows] = table;
  return { columns, rows };
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const endRow = () => {
    row.push(field);
    rows.push(row);
    row = [];
    field = "";
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      endRow();
    } else field += c;
  }
  if (field !== "" || row.length) endRow();
  return rows;
}
