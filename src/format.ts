// Turns columns and row batches into text in one of four formats. TSV is the default because it costs the
// fewest tokens to read; json and ndjson suit jq.
import type { Row } from "./drivers.js";

export type Format = "tsv" | "csv" | "json" | "ndjson";

export interface Writer {
  header(columns: string[]): string;
  rows(rows: Row[], first: boolean): string;
  end(any: boolean): string;
}

export function writer(format: Format, columns: string[]): Writer {
  const obj = rowObject(columns);
  switch (format) {
    case "tsv":
      return {
        header: (c) => (c.length ? `${c.map(tsv).join("\t")}\n` : ""),
        rows: (rs) =>
          rs
            .map(
              (r) =>
                `${r.map((v) => (v === null || v === undefined ? "\\N" : tsv(text(v)))).join("\t")}\n`,
            )
            .join(""),
        end: () => "",
      };
    case "csv":
      return {
        header: (c) => (c.length ? `${c.map(csv).join(",")}\n` : ""),
        rows: (rs) =>
          rs
            .map(
              (r) =>
                `${r.map((v) => (v === null || v === undefined ? "" : csv(text(v)))).join(",")}\n`,
            )
            .join(""),
        end: () => "",
      };
    case "ndjson":
      return {
        header: () => "",
        rows: (rs) => rs.map((r) => `${JSON.stringify(obj(r))}\n`).join(""),
        end: () => "",
      };
    case "json":
      return {
        header: () => "",
        rows: (rs, first) =>
          (first ? "[\n" : ",\n") +
          rs.map((r) => JSON.stringify(obj(r))).join(",\n"),
        end: (any) => (any ? "\n]\n" : "[]\n"),
      };
  }
}

/**
 * Turns an array row into the object that json and ndjson print, which is also what the SDK returns, so a script
 * sees exactly the rows that nf sql --json prints.
 */
export function rowObject(
  columns: string[],
): (r: Row) => Record<string, unknown> {
  const keys = uniqueKeys(columns);
  return (r) => Object.fromEntries(keys.map((k, i) => [k, jsonValue(r[i])]));
}

// Two columns with one name (SELECT a.id, b.id) would collide as object keys, so later ones get _2, _3.
function uniqueKeys(columns: string[]): string[] {
  const seen = new Map<string, number>();
  return columns.map((c) => {
    const n = (seen.get(c) ?? 0) + 1;
    seen.set(c, n);
    return n === 1 ? c : `${c}_${n}`;
  });
}

function jsonValue(v: unknown): unknown {
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "bigint") return v.toString();
  if (Buffer.isBuffer(v)) return `\\x${v.toString("hex")}`;
  return v ?? null;
}

function text(v: unknown): string {
  const j = jsonValue(v);
  return typeof j === "object" ? JSON.stringify(j) : String(j);
}

const tsv = (s: string) =>
  s
    .replace(/\\/g, "\\\\")
    .replace(/\t/g, "\\t")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r");
const csv = (s: string) =>
  /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
