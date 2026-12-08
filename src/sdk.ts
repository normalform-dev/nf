// The client SDK: the same sources, drivers and read-only behaviour as the nf command, for a TypeScript or
// JavaScript script that would rather loop and join in code than in bash. A project adds normalform as a
// dependency and runs its scripts however it likes: node script.ts, npx tsx script.ts, or an npm script.
//
//   import { source } from "normalform";
//   const shop = source("shop");
//   const rows = await shop.sql`SELECT id, name FROM customers WHERE region_id = ${3}`;
//
// Each statement opens its own connection and closes it, as `nf sql` does, so statements run in parallel with
// Promise.all and a script never has to close anything.
import {
  type Config,
  type DriverName,
  findConfig,
  getSource,
  loadConfig,
  UsageError,
} from "./config.js";
import { connect, DbError, type Row } from "./drivers.js";
import { rowObject } from "./format.js";
import { loggedQuery } from "./log.js";

export { DbError, UsageError };

export interface Options {
  /** The nf.yaml to use. Default: the one nf sql would find, from $NF_CONFIG, this folder up, or ~/.config/nf. */
  config?: string;
}

export interface SourceInfo {
  name: string;
  driver: DriverName;
  /** null for a command source, whose read-only mode is set in its command. */
  readOnly: boolean | null;
}

export interface Result<T> {
  columns: string[];
  /** The rows as objects, exactly as `nf sql --json` prints them. A bigint is a number when it fits exactly; numeric is a string. */
  rows: T[];
  /** Rows a write changed; null for a query or when the driver does not say. */
  affected: number | null;
}

export interface Source {
  readonly name: string;
  /** "model" for <source>.model, the source model nf learn builds, which takes SQLite SQL and ? markers. */
  readonly driver: DriverName | "model";
  /** Run one statement written as a template; each ${value} is sent as a bound parameter. Resolves to the rows. T is not checked against the result: it names the shape you expect, so declare a numeric column as string. */
  sql<T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]>;
  /** Run one statement with $1 (postgres) or ? (db2i) markers and their values. Resolves to the rows. T is not checked against the result. */
  query<T = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<T[]>;
  /** Like query, with the column names and the count of rows a write changed. */
  run<T = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<Result<T>>;
}

const configs = new Map<string, Config>();
function config(opts: Options): Config {
  const path = findConfig(opts.config);
  let cfg = configs.get(path);
  if (!cfg) {
    cfg = loadConfig(path);
    configs.set(path, cfg);
  }
  return cfg;
}

/** The configured sources. */
export function sources(opts: Options = {}): SourceInfo[] {
  const cfg = config(opts);
  return Object.keys(cfg.raw).map((name) => {
    const s = getSource(cfg, name);
    return {
      name,
      driver: s.driver as DriverName,
      readOnly: s.driver === "command" ? null : s.readOnly,
    };
  });
}

/** A configured source by name. The config is read now, so a missing source or variable throws here. */
export function source(name: string, opts: Options = {}): Source {
  const src = getSource(config(opts), name);
  const run = async <T>(
    text: string,
    params: unknown[] = [],
  ): Promise<Result<T>> => {
    const conn = await connect(src);
    try {
      const res = await loggedQuery(conn, src, text, params);
      const all: Row[] = [];
      for await (const batch of res.batches) all.push(...batch);
      const toObject = rowObject(res.columns);
      return {
        columns: res.columns,
        rows: all.map(toObject) as T[],
        affected: res.affected(),
      };
    } finally {
      await conn.close().catch(() => {});
    }
  };
  return {
    name,
    driver: src.driver,
    run,
    query: async (text, params) => (await run(text, params)).rows as never,
    sql: async (strings, ...values) =>
      (await run(placeholders(src.driver, strings), values)).rows as never,
  };
}

/** Join a template's strings with the driver's parameter marker. A command source cannot bind, so it gets none. */
export function placeholders(
  driver: DriverName | "model",
  strings: readonly string[],
): string {
  return strings.reduce((text, s, i) => {
    if (i === 0) return s;
    if (driver === "command")
      throw new UsageError(
        "a command source cannot bind parameters, so its sql template cannot hold ${...} values; build the text yourself and call query()",
      );
    return text + (driver === "postgres" ? `$${i}` : "?") + s;
  }, "");
}
