// The filter between the BIRD pg_dump and psql. fetch.mjs pipes what it passes into psql as bench_owner,
// so the filter must agree with psql about where every statement ends and where COPY data begins and ends.
// Otherwise a line the filter takes for COPY data could reach psql as SQL or as a meta-command such as \!.

// The settings pg_dump writes, word for word. A setting with another value is refused: psql itself follows
// client_encoding, and under an encoding such as SJIS it reads a quote after some bytes as part of a
// character, so it would no longer agree with lex() about where a string ends.
const SETTINGS = new Set([
  "SET statement_timeout = 0;",
  "SET lock_timeout = 0;",
  "SET idle_in_transaction_session_timeout = 0;",
  "SET transaction_timeout = 0;",
  "SET client_encoding = 'UTF8';",
  "SET standard_conforming_strings = on;",
  "SET check_function_bodies = false;",
  "SET xmloption = content;",
  "SET client_min_messages = warning;",
  "SET row_security = off;",
  "SET default_tablespace = '';",
  "SET default_table_access_method = heap;",
]);

// The other statements a plain pg_dump of tables writes. Anything else stops the load. Each pattern is
// checked only after lex() has accepted the statement, so no pattern needs to guard against a second statement.
const ALLOWED = [
  /^SELECT pg_catalog\.set_config\('search_path', '', false\);$/,
  /^SELECT pg_catalog\.setval\('public\.[\w"]+', \d+, (true|false)\);$/,
  /^CREATE TABLE public\.[\w"]+ \([^\\]*\);$/s,
  /^CREATE SEQUENCE public\.[\w"]+[^\\;]*;$/s,
  /^CREATE (UNIQUE )?INDEX [\w"]+ ON public\.[\w"]+ USING btree \([^\\;]*\);$/,
  /^ALTER TABLE (ONLY )?public\.[\w"]+ ALTER COLUMN [\w"]+ SET DEFAULT nextval\('public\.[\w"]+'::regclass\);$/,
  /^ALTER TABLE (ONLY )?public\.[\w"]+\s+ADD CONSTRAINT [\w"]+ (PRIMARY KEY|UNIQUE|FOREIGN KEY) \([^\\;]*;$/s,
  /^ALTER SEQUENCE public\.[\w"]+ OWNED BY public\.[\w".]+;$/,
];
const OWNER = /^ALTER (TABLE|SEQUENCE) [\w".]+ OWNER TO [\w"]+;$/;
const COPY = /^COPY public\.[\w"]+ \([^\\;]*\) FROM stdin;$/;
const MAX_STATEMENT = 100_000;

/**
 * Scan the text of a statement as psql's lexer would, and return why psql might read it differently from
 * this filter, or null when it reads it the same way. The text is one or more whole lines, and lex() keeps
 * to the part of psql's grammar where the two agree:
 *
 * - A backslash is refused anywhere, even inside quotes. Outside quotes psql runs it as a meta-command, and
 *   inside quotes it is an escape or not depending on E'' and standard_conforming_strings, which a SET in
 *   the dump could change. Without backslashes, '...' and "..." with doubled quotes mean the same to both.
 * - Outside quotes, $ (dollar quoting), -- and /* (comments) are refused, because psql skips what they
 *   enclose, and so is a : that is not part of ::, because psql replaces :name, :'name' and :"name" with
 *   the value of a variable.
 * - psql ends a statement at a ; only outside quotes and outside parentheses. The statement must hold
 *   exactly one ; outside quotes, as its last character, with every quote closed and every parenthesis
 *   matched. Otherwise psql would go on reading the next lines as part of the same statement.
 *
 * open is true when the text so far is a valid start whose quote or parenthesis is still open, so that
 * the caller should read another line.
 */
export function lex(text) {
  let quote = null;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") return { error: "a backslash" };
    if (quote) {
      if (ch === quote) {
        if (text[i + 1] === quote) i++;
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")") {
      if (--depth < 0) return { error: "a ) with no (" };
    } else if (ch === "$") return { error: "a $ outside quotes" };
    else if (ch === "-" && text[i + 1] === "-") return { error: "a -- comment inside a statement" };
    else if (ch === "/" && text[i + 1] === "*") return { error: "a /* comment */" };
    else if (ch === ":") {
      if (text[i + 1] !== ":") return { error: "a : that is not part of ::" };
      i++;
    } else if (ch === ";") {
      if (i !== text.length - 1) return { error: "a ; before the end of the statement" };
      if (depth) return { error: "a ; inside parentheses" };
    }
  }
  if (quote || depth) return { open: true };
  return text.endsWith(";") ? { end: true } : { open: true };
}

/** The table a dump statement is about, in lower case, or null for one that is about no table. */
export function tableOf(text) {
  const m =
    /^ALTER SEQUENCE \S+ OWNED BY public\.("?)(\w+)\1\./.exec(text) ??
    /^CREATE (?:UNIQUE )?INDEX \S+ ON public\.("?)(\w+)\1/.exec(text) ??
    /^(?:CREATE TABLE|ALTER TABLE(?: ONLY)?|COPY) public\.("?)(\w+)\1/.exec(text);
  return m ? m[2].toLowerCase() : null;
}

/**
 * Filter the lines of a pg_dump: pass whitelisted statements and COPY data, drop OWNER TO, and refuse
 * everything else. With keep, statements about other tables, and their rows, are left out. Blank lines
 * and -- comment lines between statements are dropped, so psql never sees them.
 */
export async function* filterDump(lines, keep) {
  let inCopy = false;
  let skipping = false;
  let stmt = [];
  let n = 0;
  const refuse = (why, text) => {
    throw new Error(`line ${n}: the dump holds a statement this loader does not allow (${why}): ${text.slice(0, 200)}`);
  };
  for await (const line of lines) {
    n++;
    // psql reads its input as C strings, so it would drop the rest of a line after a NUL and see a quote
    // or a line end where this filter does not. PostgreSQL text holds no NUL, so a dump never needs one.
    if (line.includes("\0")) refuse("a NUL character", line);
    if (inCopy) {
      // psql also ends COPY data at \. followed by a carriage return, which this filter would not.
      if (line === "\\.\r") refuse("a COPY terminator with a carriage return", line);
      if (!skipping) yield line + "\n";
      if (line === "\\.") inCopy = false;
      continue;
    }
    if (!stmt.length && (line === "" || line.startsWith("--"))) continue;
    stmt.push(line);
    const text = stmt.join("\n");
    // pg_dump's longest statement is a CREATE TABLE of a few kilobytes; a quote left open would read on to the end.
    if (text.length > MAX_STATEMENT) refuse(`a statement longer than ${MAX_STATEMENT} characters`, text);
    const scan = lex(text);
    if (scan.error) refuse(scan.error, text);
    if (scan.open) continue;
    stmt = [];
    if (OWNER.test(text)) continue;
    const table = tableOf(text);
    const wanted = !keep || table === null || keep.has(table);
    if (COPY.test(text)) {
      inCopy = true;
      skipping = !wanted;
      if (wanted) yield text + "\n";
      continue;
    }
    if (!SETTINGS.has(text) && !ALLOWED.some((re) => re.test(text))) refuse("not a statement pg_dump writes for a table", text);
    if (wanted) yield text + "\n";
  }
  if (inCopy || stmt.length) throw new Error("the dump ends inside a statement");
}
