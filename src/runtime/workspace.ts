// The run's workspace, `local`: an in-memory DuckDB that the run opens on the first `local` call and closes
// when the run ends, so that a run that never uses it never loads DuckDB. The bridge (run.ts) answers
// `local.sql` through the workspace's adapter like any source, and calls `load` here for `local.table`. This
// file decides a loaded table's columns and their types, and turns each value into the text DuckDB casts.
import type { Adapter, Column, PortableType } from "../../spec/adapter.js";
import type { LoadColumn, Loader } from "../adapters/duckdb/index.js";
import { UsageError } from "./errors.js";

/** The name scripts use for the workspace. A configured source may not take it. */
export const WORKSPACE = "local";

/** A table name the workspace accepts: a plain name, so that it reads the same quoted or not. */
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

/**
 * The type a loaded column gets in the workspace, from the portable type of the column it came from: a
 * decimal with a scale becomes DECIMAL(38, scale), an integer BIGINT, a date DATE and a timestamp TIMESTAMP.
 * Everything else, a decimal without a scale included, becomes VARCHAR, so the script casts it in SQL.
 */
export function workspaceType(col: Pick<Column, "type" | "scale">): {
  sqlType: string;
  type: PortableType;
  scale?: number;
} {
  if (
    col.type === "decimal" &&
    Number.isInteger(col.scale) &&
    col.scale! >= 0 &&
    col.scale! <= 38
  )
    return {
      sqlType: `DECIMAL(38, ${col.scale})`,
      type: "decimal",
      scale: col.scale!,
    };
  if (col.type === "integer") return { sqlType: "BIGINT", type: "integer" };
  if (col.type === "date") return { sqlType: "DATE", type: "date" };
  if (col.type === "timestamp")
    return { sqlType: "TIMESTAMP", type: "timestamp" };
  return { sqlType: "VARCHAR", type: "text" };
}

/**
 * The type of a column of rows the script built itself, read off its values: integer when every value that
 * is not null is a whole number, and text otherwise.
 */
function inferred(rows: Record<string, unknown>[], name: string): Column {
  const values = rows
    .map((r) => r[name])
    .filter((v) => v !== null && v !== undefined);
  return {
    name,
    type:
      values.length &&
      values.every((v) => typeof v === "number" && Number.isSafeInteger(v))
        ? "integer"
        : "text",
    nativeType: null,
    inferred: true,
  };
}

/** A timestamp's text as DuckDB's TIMESTAMP takes it: in UTC, with no zone. DuckDB's cast drops an offset rather than applying it. */
function utc(text: string): string {
  // A year before 1 as PostgreSQL writes it, with BC after the time. DuckDB's cast would read BC as a zone and drop
  // it, which gives the same date AD, so it is written as DuckDB writes such a value: (BC) after the date. With a
  // zone other than UTC the text stays as it is, and the cast refuses it.
  const bc =
    /^(\d{4,}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2}(?:\.\d+)?)(?:Z|[+-]00(?::?00)?)? BC$/.exec(
      text,
    );
  if (bc) return `${bc[1]} (BC) ${bc[2]}`;
  const m =
    /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-]\d{2}(?::?\d{2})?)$/.exec(
      text,
    );
  if (!m) return text;
  const [, date, hh, mm, ss, frac = "", zone] = m;
  if (zone === "Z" || /^[+-]00(?::?00)?$/.test(zone!))
    return `${date} ${hh}:${mm}:${ss}${frac}`;
  const sign = zone![0] === "-" ? -1 : 1;
  const z = zone!.slice(1).replace(":", "");
  const t =
    Date.parse(`${date}T${hh}:${mm}:${ss}Z`) -
    sign * (Number(z.slice(0, 2)) * 60 + Number(z.slice(2) || 0)) * 60_000;
  if (!Number.isFinite(t)) return text;
  return `${new Date(t).toISOString().slice(0, 19).replace("T", " ")}${frac}`;
}

/** A value as the text DuckDB casts to the column's type, or null. */
function textOf(v: unknown, sqlType: string): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") return sqlType === "TIMESTAMP" ? utc(v) : v;
  if (typeof v === "number" || typeof v === "boolean" || typeof v === "bigint")
    return String(v);
  return JSON.stringify(v);
}

/** What a load needs to know about the rows: their columns in the workspace and the values as text. */
export interface Planned {
  columns: Column[];
  load: LoadColumn[];
  values: (string | null)[][];
}

export class Workspace {
  private opening?: Promise<{ adapter: Adapter; load: Loader }>;
  /** The tables loaded or being loaded, by their lower-case name: DuckDB compares names without regard to case. */
  private readonly names = new Set<string>();

  /** Open DuckDB on first use. The adapter module is imported only here, so that a run without `local` never loads it. */
  open(): Promise<Adapter> {
    this.opening ??= import("../adapters/duckdb/index.js").then((m) =>
      m.openDuckdb(WORKSPACE),
    );
    return this.opening.then((o) => o.adapter);
  }

  /**
   * Claim a table name before the load's first await, so that two loads started at once cannot both take it.
   * Refuses a name that is not a plain name, or one that is already taken, with BAD_ARGS.
   */
  claim(name: unknown): string {
    if (typeof name !== "string" || !NAME.test(name))
      throw new UsageError(
        `local.table: ${JSON.stringify(name) ?? typeof name} is not a table name. Use letters, digits and _, starting with a letter or _, at most 63 characters`,
        "BAD_ARGS",
      );
    if (this.names.has(name.toLowerCase()))
      throw new UsageError(
        `local.table: the workspace already has a table named ${name}`,
        "BAD_ARGS",
      );
    this.names.add(name.toLowerCase());
    return name;
  }

  /** Whether the script loaded, or is loading, a table of this name. */
  holds(name: string): boolean {
    return this.names.has(name.toLowerCase());
  }

  /** Give a name back after a load that failed before its table was created, so that the script may try again. */
  release(name: string): void {
    this.names.delete(name.toLowerCase());
  }

  /**
   * Decide the table's columns and turn the rows into text. `columns` are the columns the rows came with, from
   * a statement's result or a script's Rows; a column that is not among them gets a type read off its values.
   * The column set is every key of every row, in the order the keys first appear.
   */
  plan(given: Column[] | undefined, rows: Record<string, unknown>[]): Planned {
    const keys: string[] = given?.length ? given.map((c) => c.name) : [];
    const seen = new Set(keys);
    for (const row of rows)
      for (const k of Object.keys(row))
        if (!seen.has(k)) {
          seen.add(k);
          keys.push(k);
        }
    const lower = new Set<string>();
    for (const k of keys) {
      if (lower.has(k.toLowerCase()))
        throw new UsageError(
          `local.table: two columns are named ${k} (the workspace compares names without regard to case). Give one of them an alias`,
          "BAD_ARGS",
        );
      lower.add(k.toLowerCase());
    }
    if (!keys.length)
      throw new UsageError(
        "local.table: the rows have no columns, so the workspace cannot make a table of them",
        "BAD_ARGS",
      );
    const byName = new Map((given ?? []).map((c) => [c.name, c]));
    const columns: Column[] = [];
    const load: LoadColumn[] = [];
    for (const k of keys) {
      const source = byName.get(k) ?? inferred(rows, k);
      const t = workspaceType(source);
      load.push({ name: k, sqlType: t.sqlType });
      columns.push({
        name: k,
        type: t.type,
        nativeType: t.sqlType,
        ...(t.scale !== undefined ? { scale: t.scale } : {}),
      });
    }
    const values = rows.map((row) =>
      load.map((c) => textOf(row[c.name], c.sqlType)),
    );
    return { columns, load, values };
  }

  /** Create the table and fill it. The bridge opens the workspace first, so that the run closes it with the sources. */
  async fill(name: string, planned: Planned): Promise<void> {
    await this.open();
    const o = await this.opening!;
    await o.load(name, planned.load, planned.values);
  }
}
