// Rendering of a statement: the parts a script built with the sql tag become the engine's own text,
// its parameters, and a canonical form that is the same on every engine.
import type { Adapter, DialectCard } from "../../spec/adapter.js";
import { UsageError } from "./errors.js";

/** A part of a statement as it crosses the bridge: text, a bound value, or a portable fragment. */
export type Part = string | { p: unknown } | { f: string; args: unknown[] };

export interface Rendered {
  /** The statement in the engine's dialect, with its parameter markers. */
  text: string;
  /** Fragments as {name ...}, parameters as ?. The same on every engine. */
  canonical: string;
  params: unknown[];
}

const PLAIN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const UNITS = new Set(["year", "month", "day"]);
type Dialect = Pick<Adapter, "card" | "fragments">;

function bad(message: string): never {
  throw new UsageError(message, "SCRIPT_BAD_STATEMENT");
}

function identifier(card: DialectCard, names: unknown[]): string {
  const q = card.identifiers.quote;
  const end = q === "[" ? "]" : q;
  return names
    .map((n) => {
      if (typeof n !== "string" || n === "" || n.includes("\0")) bad(`sql.id: ${JSON.stringify(n)} is not a name`);
      return PLAIN.test(n) ? n : q + n.replaceAll(end, end + end) + end;
    })
    .join(".");
}

function checkParts(parts: unknown): Part[] {
  if (!Array.isArray(parts)) bad("a statement must be built with the sql tag");
  return parts as Part[];
}

/**
 * Render parts for one engine. With no dialect, only the canonical form is computed: a replay
 * needs the journal key and has no engine to ask.
 */
export function render(dialect: Dialect | null, parts: unknown): Rendered {
  const params: unknown[] = [];
  let n = 0;
  const walk = (ps: unknown): [string, string] => {
    let nat = "";
    let can = "";
    for (const part of checkParts(ps)) {
      if (typeof part === "string") {
        nat += part;
        can += part;
      } else if (part !== null && typeof part === "object" && "p" in part) {
        params.push(part.p);
        n++;
        nat += dialect ? (dialect.card.parameters.style === "numbered" ? `$${n}` : "?") : "";
        can += "?";
      } else if (part !== null && typeof part === "object" && "f" in part && Array.isArray(part.args)) {
        const { f, args } = part;
        if (f === "id") {
          if (!args.length) bad("sql.id: give at least one name");
          nat += dialect ? identifier(dialect.card, args) : "";
          can += `{id ${args.join(".")}}`;
        } else if (f === "limit") {
          const k = args[0];
          if (typeof k !== "number" || !Number.isSafeInteger(k) || k < 0) bad("sql.limit: a whole number of rows");
          if (dialect) nat += dialect.card.limit === "fetch-first" ? `FETCH FIRST ${k} ROWS ONLY` : dialect.card.limit === "top" ? `TOP (${k})` : `LIMIT ${k}`;
          can += `{limit ${k}}`;
        } else if (f === "bucket") {
          const unit = args[0];
          if (typeof unit !== "string" || !UNITS.has(unit)) bad(`sql.bucket: unit ${JSON.stringify(unit)} is not year, month or day`);
          const [a, b] = walk(args[1]);
          if (dialect) nat += dialect.fragments.bucket(unit as "year" | "month" | "day", a);
          can += `{bucket ${unit} ${b}}`;
        } else if (f === "decimal") {
          const scale = args[1];
          if (typeof scale !== "number" || !Number.isInteger(scale) || scale < 0 || scale > 38) bad("sql.decimal: scale is a whole number from 0 to 38");
          const [a, b] = walk(args[0]);
          if (dialect) nat += dialect.fragments.decimal(a, scale);
          can += `{decimal ${b} ${scale}}`;
        } else bad(`unknown fragment ${JSON.stringify(f)}`);
      } else bad("a statement part is neither text, a value nor a fragment");
    }
    return [nat, can];
  };
  const [nat, can] = walk(parts);
  // Leading and trailing white space only: white space inside a statement can be inside a string literal.
  return { text: nat.trim(), canonical: can.trim(), params };
}
