// Restricted columns: a source lists them in nf.yaml, and their values leave the host only as keyed tokens.
//
// The runtime finds a restricted column in a result by its origin (Column.origin, contract 1.1). A statement
// is exposed when its text names a table that holds a restricted column, names any view of the source or a
// relation on the card's `exposing.relations`, or calls a routine on `exposing.routines`. In an exposed
// statement every result column must have an origin, or the statement is refused with RESTRICTED; in any
// statement, a column whose origin is restricted is tokenized. The rule is keyed on tables, not on the
// column's name, so an expression over the column, a whole row and a count are refused, while a plain
// reference to it, however it is aliased, returns tokens. docs/security.md says what this does not prevent.
import { createHmac, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type {
  Adapter,
  Column,
  DialectCard,
  ExecuteResult,
} from "../../spec/adapter.js";
import { RestrictedError, UsageError } from "./errors.js";
import { cutName, lexOptions, listedCall, sameName } from "./guard.js";
import { leadingKeywords, lex } from "./lexer.js";
import { writeNfGitignore } from "./nf-dir.js";

/** A column as the catalog stores its names. */
export interface ColumnRef {
  schema: string;
  table: string;
  column: string;
}

/** What makes a statement exposed. Each list is empty when that reason does not apply. */
export interface Exposure {
  tables: string[];
  views: string[];
  relations: string[];
  routines: string[];
  statements: string[];
}

/** The shape of every token: tok_ and 26 characters of lower-case base32. */
export const TOKEN = /^tok_[a-z2-7]{26}$/;
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** An entry of `restricted:`, "schema.table.column" with three plain parts, or null when it is not one. */
export function parseRestricted(entry: unknown): ColumnRef | null {
  if (typeof entry !== "string") return null;
  const parts = entry.split(".");
  if (parts.length !== 3 || parts.some((p) => !p.trim() || p !== p.trim()))
    return null;
  return { schema: parts[0]!, table: parts[1]!, column: parts[2]! };
}

/** Lower-case base32 of the bytes, without padding (RFC 4648's alphabet). */
function base32(bytes: Buffer): string {
  let out = "";
  let bits = 0;
  let value = 0;
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

/**
 * The token of a value: tok_ and the first 16 bytes, in base32, of HMAC-SHA256 over the value's wire form.
 * The wire form is the JSON text of the value as it crosses from the adapter (spec/adapter.d.ts), so the
 * text "42" and the integer 42 get different tokens, and equal values get equal tokens on every source.
 */
export function tokenOf(key: Buffer, value: unknown): string {
  return (
    "tok_" +
    base32(
      createHmac("sha256", key)
        .update(JSON.stringify(value))
        .digest()
        .subarray(0, 16),
    )
  );
}

/**
 * The project's token key, read from `file`, or created there with mode 600 the first time it is needed.
 * The file holds 32 random bytes as 64 hexadecimal digits. Its content is never logged or put in a message.
 * When the key's folder is named .nf, as nf's own .nf/token.key beside nf.yaml is, the folder gets its .gitignore
 * whenever the key is loaded, so that a project whose key predates the file gets it too.
 */
export function loadTokenKey(file: string): Buffer {
  const key = readOrCreateKey(file);
  writeNfGitignore(dirname(file));
  return key;
}

function readOrCreateKey(file: string): Buffer {
  const read = () => {
    const text = readFileSync(file, "utf8").trim();
    if (!/^[0-9a-f]{64}$/i.test(text))
      throw new UsageError(
        `the token key ${file} is not 64 hexadecimal digits: restore it, or delete it to start a new key, which changes every token`,
        "BAD_CONFIG",
      );
    return Buffer.from(text, "hex");
  };
  try {
    return read();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT")
      throw e instanceof UsageError
        ? e
        : new UsageError(
            `cannot read the token key ${file}: ${(e as Error).message}`,
            "BAD_CONFIG",
          );
  }
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    // wx: another process that creates the key first wins, and this one reads its key below.
    writeFileSync(file, randomBytes(32).toString("hex") + "\n", {
      flag: "wx",
      mode: 0o600,
    });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST")
      throw new UsageError(
        `cannot create the token key ${file}: ${(e as Error).message}`,
        "BAD_CONFIG",
      );
  }
  return read();
}

/** The restricted columns of one source, the names that make its statements exposed, and the key. */
export class Restricted {
  private readonly restricted: Set<string>;
  private readonly tables: string[];
  constructor(
    private readonly card: DialectCard,
    readonly columns: ColumnRef[],
    private readonly views: string[],
    private readonly key: Buffer,
  ) {
    this.restricted = new Set(
      columns.map((c) => JSON.stringify([c.schema, c.table, c.column])),
    );
    this.tables = [...new Set(columns.map((c) => c.table))];
  }

  /** Whether a column's origin is a restricted column. */
  isRestricted(origin: Column["origin"]): boolean {
    return (
      !!origin &&
      this.restricted.has(
        JSON.stringify([origin.schema, origin.table, origin.column]),
      )
    );
  }

  /**
   * Why a statement is exposed, or null when it is not. A table or view counts wherever its name appears
   * outside string literals and comments, qualified or not and in any letter case, which refuses more
   * rather than less: a column that shares a restricted table's name also exposes the statement. Each name is
   * cut first as the engine cuts a long one (the card's identifiers.maxBytes), so that a 63-byte table's name
   * with a suffix, which PostgreSQL resolves to that table, counts as its name.
   */
  exposure(text: string): Exposure | null {
    const tokens = lex(text, lexOptions(this.card));
    const words = new Set<string>();
    for (const t of tokens)
      if (t.kind === "word")
        words.add(cutName(this.card, t.text).toLowerCase());
    const named = (list: string[]) =>
      list.filter((n) => words.has(n.toLowerCase()));
    const relations = (this.card.exposing?.relations ?? []).filter((r) =>
      tokens.some((t) => t.kind === "word" && sameName(this.card, t, r)),
    );
    const routine = listedCall(
      this.card,
      tokens,
      this.card.exposing?.routines ?? [],
    );
    // A listed statement counts wherever its keywords stand together among a statement's leading keywords,
    // so that EXPLAIN ANALYZE EXECUTE counts as EXECUTE does.
    const leads = leadingKeywords(tokens);
    const statements = (this.card.exposing?.statements ?? []).filter(
      (entry) => {
        const w = entry.trim().toUpperCase().split(/\s+/);
        return leads.some((lead) =>
          lead.some((_, i) => w.every((x, j) => lead[i + j] === x)),
        );
      },
    );
    const e: Exposure = {
      tables: named(this.tables),
      views: named(this.views),
      relations,
      routines: routine ? [routine] : [],
      statements,
    };
    return e.tables.length ||
      e.views.length ||
      e.relations.length ||
      e.routines.length ||
      e.statements.length
      ? e
      : null;
  }

  /**
   * The token of one value. NULL stays NULL. In a result read back from a journal, a value that is already a
   * token is kept, so that a result an earlier run tokenized is not tokenized twice.
   */
  token(value: unknown, journaled = false): unknown {
    if (value === null || value === undefined) return null;
    if (journaled && typeof value === "string" && TOKEN.test(value))
      return value;
    return tokenOf(this.key, value);
  }

  /**
   * A result as it may leave the host. In an exposed statement, a column with no origin refuses the whole
   * result with RESTRICTED. A column whose origin is restricted holds tokens, and its type becomes text.
   * `journaled` is true for a result read back from a journal, whose values may already be tokens.
   */
  result<T extends Pick<ExecuteResult, "rows" | "columns">>(
    text: string,
    res: T,
    journaled = false,
  ): T {
    const exposed = this.exposure(text);
    if (exposed) {
      const bare = res.columns.filter((c) => !c.origin).map((c) => c.name);
      if (bare.length)
        throw new RestrictedError(
          `the statement ${describeExposure(exposed)}, so every column it returns must be a plain reference to a table's column, and ${bare.join(", ")} ${bare.length === 1 ? "is" : "are"} not. ` +
            "Select the restricted column itself to get tokens, or load the table into the workspace to count, group or join on them",
        );
    }
    const hidden = res.columns
      .filter((c) => this.isRestricted(c.origin))
      .map((c) => c.name);
    if (!hidden.length) return res;
    return {
      ...res,
      columns: res.columns.map((c) =>
        hidden.includes(c.name)
          ? {
              name: c.name,
              type: "text",
              nativeType: c.nativeType,
              ...(c.origin ? { origin: c.origin } : {}),
            }
          : c,
      ),
      rows: res.rows.map((row) => this.tokenizeRow(row, hidden, journaled)),
    };
  }

  /** A row with the named columns' values replaced by their tokens. */
  tokenizeRow(
    row: Record<string, unknown>,
    names: string[],
    journaled = false,
  ): Record<string, unknown> {
    const out = { ...row };
    for (const n of names) if (n in out) out[n] = this.token(out[n], journaled);
    return out;
  }

  /**
   * The before and after samples of a proposed change, each with the columns the engine returned them with. A
   * column whose origin is restricted is tokenized, as in a read's result, whatever name the statement gave the
   * table it wrote. A sample with a column that has no origin is withheld, because that column may show a
   * restricted value under another name. Such a column is one of a view the change wrote through, or one of a
   * table with rules, which may replace the write and what it returns, so the PostgreSQL writer reports no origins
   * for it. The after sample of
   * an exposed statement is withheld too, because the write may have copied a restricted value into another
   * column, where no origin marks it.
   */
  samples(
    text: string,
    before: Pick<ExecuteResult, "rows" | "columns">,
    after: Pick<ExecuteResult, "rows" | "columns">,
  ) {
    const one = (
      s: Pick<ExecuteResult, "rows" | "columns">,
      exposed: boolean,
    ) => {
      if (!s.rows.length) return { rows: s.rows, withheld: false };
      if (exposed || s.columns.some((c) => !c.origin))
        return { rows: [], withheld: true };
      const hidden = s.columns
        .filter((c) => this.isRestricted(c.origin))
        .map((c) => c.name);
      return {
        rows: s.rows.map((r) => this.tokenizeRow(r, hidden)),
        withheld: false,
      };
    };
    const b = one(before, false);
    const a = one(after, !!this.exposure(text));
    return {
      before: b.rows,
      after: a.rows,
      withheldBefore: b.withheld,
      withheldAfter: a.withheld,
    };
  }

  /**
   * A digest keyed with the project's token key, as hexadecimal HMAC-SHA256 over the JSON text of `x`. A
   * proposed change's token is this digest on a source with restricted columns, because the token binds the
   * change's raw rows, and an unkeyed digest of them would let anyone who holds the token and the rest of a
   * row confirm a guessed restricted value offline.
   */
  digest(x: unknown): string {
    return createHmac("sha256", this.key)
      .update(JSON.stringify(x))
      .digest("hex");
  }

  /** The message that replaces an engine's own message on an exposed statement, which may quote a value. */
  withheldMessage(code: string, sqlstate: string | undefined): string {
    return `${code}${sqlstate ? ` (SQLSTATE ${sqlstate})` : ""}: the engine's message is withheld, because the statement is exposed to a restricted column and the message may quote a value`;
  }
}

function describeExposure(e: Exposure): string {
  const why = [
    ...e.tables.map((t) => `names ${t}, which holds a restricted column`),
    ...e.views.map((v) => `names the view ${v}`),
    ...e.relations.map((r) => `names ${r}, which shows stored values`),
    ...e.routines.map(
      (r) => `calls ${r}, which runs SQL text or reads a whole row`,
    ),
    ...e.statements.map(
      (s) => `is ${s}, which runs SQL that its text does not show`,
    ),
  ];
  return why.join(" and ");
}

/**
 * Set up restricted columns for a source that has just connected: check that its card states
 * features.columnOrigin and that every listed column exists, find every view of the source, and read or
 * create the token key. Each failure is BAD_CONFIG, so that a column that is misspelled, and so protects
 * nothing, stops the run before the script starts.
 */
export async function restrictSource(
  source: string,
  adapter: Adapter,
  entries: unknown[],
  keyFile: string | undefined,
): Promise<Restricted> {
  const bad = (m: string) =>
    new UsageError(`source ${source}: ${m}`, "BAD_CONFIG");
  if (!adapter.card.features.columnOrigin)
    throw bad(
      `restricted columns need an adapter that reports each result column's origin, and the ${adapter.card.engine} adapter's card does not state features.columnOrigin`,
    );
  const columns: ColumnRef[] = [];
  for (const e of entries) {
    const c = parseRestricted(e);
    if (!c)
      throw bad(
        `restricted entry ${JSON.stringify(e)} is not schema.table.column`,
      );
    columns.push(c);
  }
  for (const table of new Set(columns.map((c) => `${c.schema}.${c.table}`))) {
    const have = new Set(
      (await adapter.catalog.columns(table)).map((c) => c.name),
    );
    for (const c of columns.filter((x) => `${x.schema}.${x.table}` === table))
      if (!have.has(c.column))
        throw bad(
          `restricted column ${c.schema}.${c.table}.${c.column} is not in the catalog; write each part as the catalog stores it`,
        );
  }
  const views: string[] = [];
  for (const s of await adapter.catalog.schemas())
    for (const t of await adapter.catalog.tables(s.schema))
      if (t.kind === "view") views.push(t.name);
  if (!keyFile)
    throw bad(
      "restricted columns need a token key file, which nf keeps in .nf/token.key beside nf.yaml",
    );
  return new Restricted(
    adapter.card,
    columns,
    [...new Set(views)],
    loadTokenKey(keyFile),
  );
}

/**
 * Tokenize a result of a statement on a source, as every consumer must before it holds the rows: the
 * journal, the evidence, the sandbox and the workspace. A source with no restricted columns passes its
 * result through unchanged. Throws RESTRICTED as Restricted.result does.
 */
export function restrictResult<
  T extends Pick<ExecuteResult, "rows" | "columns">,
>(
  restricted: Restricted | undefined,
  text: string,
  res: T,
  journaled = false,
): T {
  return restricted ? restricted.result(text, res, journaled) : res;
}
