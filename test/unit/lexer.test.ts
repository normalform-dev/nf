// The guard's lexer and the guard itself: a routine name counts only where the engine would read it as
// a call, never inside a string literal, a quoted identifier, a comment or a dollar-quoted string.
import { describe, expect, it } from "vitest";
import type { DialectCard } from "../../spec/adapter.js";
import { guardRefusal } from "../../src/runtime/guard.js";
import { leadingKeywords, lex, routineCalls } from "../../src/runtime/lexer.js";

const PG = { quote: '"', dollarQuotes: true } as const;
/** The names of the routine calls in a statement, each as its parts joined by dots. */
const calls = (text: string, options: Parameters<typeof lex>[1] = PG) =>
  routineCalls(lex(text, options)).map((c) =>
    c.parts.map((p) => (p.quoted ? `"${p.text}"` : p.text)).join("."),
  );

const card = (
  guard: Partial<DialectCard["guard"]>,
  extra: Partial<DialectCard> = {},
): DialectCard => ({
  contract: "1.0",
  engine: "test",
  version: "1",
  level: 2,
  parameters: { style: "numbered" },
  identifiers: { quote: '"', unquotedFold: "lower" },
  limit: "limit",
  catalog: "none",
  features: {
    describe: true,
    describeExpressionTypes: true,
    exactDecimal: true,
    rowEstimate: true,
    returning: true,
    readOnly: "transaction",
    concurrentStatements: false,
  },
  guard: { sideEffectRoutines: [], sessionStatements: [], ...guard },
  notes: [],
  ...extra,
});
const sleepy = card({ sideEffectRoutines: ["pg_sleep"] });
const refuses = (c: DialectCard, text: string) =>
  guardRefusal(c, text)?.entry ?? null;

describe("the lexer finds routine calls", () => {
  it("finds a plain call, and a call with white space or a comment before its parenthesis", () => {
    expect(calls("SELECT pg_sleep(1)")).toEqual(["pg_sleep"]);
    expect(calls("SELECT pg_sleep (1)")).toEqual(["pg_sleep"]);
    expect(calls("SELECT pg_sleep /* wait */ (1)")).toEqual(["pg_sleep"]);
    expect(calls("SELECT pg_sleep -- wait\n(1)")).toEqual(["pg_sleep"]);
  });

  it("finds schema-qualified calls, with white space and comments around the dot", () => {
    expect(calls("SELECT pg_catalog.pg_sleep(1)")).toEqual([
      "pg_catalog.pg_sleep",
    ]);
    expect(calls("SELECT pg_catalog . /* x */ pg_sleep(1)")).toEqual([
      "pg_catalog.pg_sleep",
    ]);
    expect(calls('SELECT "pg_catalog"."pg_sleep"(1)')).toEqual([
      '"pg_catalog"."pg_sleep"',
    ]);
    // Every part after the first counts, so the middle part of a three-part name is read as well.
    expect(calls("SELECT shop.pg_catalog.pg_sleep(1)")).toEqual([
      "shop.pg_catalog",
      "shop.pg_catalog.pg_sleep",
    ]);
  });

  it("finds a call in attribute notation, (arg).fname, which has no parenthesis after the name", () => {
    expect(calls("SELECT 0, (777::bigint).pg_advisory_lock AS x")).toEqual([
      "pg_advisory_lock",
    ]);
    expect(calls('SELECT 0, ( 1 ) . /* x */ "pg_advisory_lock"')).toEqual([
      '"pg_advisory_lock"',
    ]);
    expect(calls("SELECT t.pg_advisory_lock FROM t")).toEqual([
      "t.pg_advisory_lock",
    ]);
    // A name before a dot is not a call on its own.
    expect(calls("SELECT pg_advisory_lock.x FROM t")).toEqual([
      "pg_advisory_lock.x",
    ]);
  });

  it("reads every character above U+007F as a name character, in a name and in a dollar quote's tag, and U+007F as none", () => {
    expect(lex("SELECT a\u007fb", PG).map((t) => t.kind)).toEqual([
      "word",
      "word",
      "punct",
      "word",
    ]);
    expect(calls("SELECT $\u007f$ pg_advisory_lock(1) $\u007f$")).toEqual([
      "pg_advisory_lock",
    ]);
    for (const c of ["\u0080", "\u00ff", "\ud7ff", "\uffff", "\u{1F600}"]) {
      expect(
        lex(`SELECT ${c}a${c}`, PG).map((t) => [t.kind, "text" in t && t.text]),
        JSON.stringify(c),
      ).toEqual([
        ["word", "SELECT"],
        ["word", `${c}a${c}`],
      ]);
      const tag = `$${c}$`;
      expect(
        calls(`SELECT ${tag} pg_advisory_lock(1) ${tag}`),
        JSON.stringify(c),
      ).toEqual([]);
    }
  });

  it("skips only PostgreSQL's white space, and reads other white space characters as name characters", () => {
    // PostgreSQL reads U+00A0$q$ and b$q$ as two names with a real call between them.
    expect(calls("SELECT 1 AS \u00a0$q$, pg_advisory_lock(1) AS b$q$")).toEqual(
      ["pg_advisory_lock"],
    );
    for (const ws of [
      "\u1680",
      "\u2000",
      "\u200a",
      "\u2028",
      "\u2029",
      "\u202f",
      "\u205f",
      "\u3000",
      "\ufeff",
    ])
      expect(
        calls(`SELECT 1 AS ${ws}$q$, pg_advisory_lock(1) AS b$q$`),
        JSON.stringify(ws),
      ).toEqual(["pg_advisory_lock"]);
    expect(lex("SELECT\t1\n,\r2\f,\v3", PG).map((t) => t.kind)).toEqual([
      "word",
      "number",
      "punct",
      "number",
      "punct",
      "number",
    ]);
  });

  it("skips single-quoted strings, with '' for a quote", () => {
    expect(calls("SELECT 'pg_sleep(1)'")).toEqual([]);
    expect(calls("SELECT 'it''s pg_sleep(1)'")).toEqual([]);
    expect(calls("SELECT 'a''', pg_sleep(1)")).toEqual(["pg_sleep"]);
    // A backslash is an ordinary character in a plain string, as with standard_conforming_strings on.
    expect(calls("SELECT 'a\\', pg_sleep(1)")).toEqual(["pg_sleep"]);
  });

  it("skips E'' strings, with backslash escapes", () => {
    expect(calls("SELECT E'a\\' pg_sleep(1) '")).toEqual([]);
    expect(calls("SELECT e'a\\\\', pg_sleep(1)")).toEqual(["pg_sleep"]);
    expect(calls("SELECT E'a''b', pg_sleep(1)")).toEqual(["pg_sleep"]);
    // A name that ends in e is not the E prefix: the string after it is a plain one.
    expect(calls("SELECT some'a\\', pg_sleep(1)")).toEqual(["pg_sleep"]);
  });

  it("skips B'', X'', N'' and U&'' strings", () => {
    expect(
      calls(
        "SELECT B'101', X'ff', N'pg_sleep(1)', U&'pg_sleep(1)', pg_sleep(1)",
      ),
    ).toEqual(["pg_sleep"]);
  });

  it("skips comments, and nested block comments to their outermost end", () => {
    expect(calls("SELECT 1 -- pg_sleep(1)")).toEqual([]);
    expect(calls("SELECT 1 -- note\npg_sleep(1)")).toEqual(["pg_sleep"]);
    expect(calls("SELECT /* a /* b */ pg_sleep(1) */ 1")).toEqual([]);
    expect(calls("SELECT /* a /* b */ c */ pg_sleep(1)")).toEqual(["pg_sleep"]);
    expect(calls("SELECT /* -- */ pg_sleep(1)")).toEqual(["pg_sleep"]);
    expect(calls("SELECT -- /*\npg_sleep(1)")).toEqual(["pg_sleep"]);
  });

  it("skips dollar-quoted strings, with and without tags", () => {
    expect(calls("SELECT $$pg_sleep(1)$$")).toEqual([]);
    expect(calls("SELECT $f$ pg_sleep(1) $f$, now()")).toEqual(["now"]);
    // A different tag inside does not end the string.
    expect(calls("SELECT $tag$ $$ pg_sleep(1) $$ $tag$")).toEqual([]);
    expect(calls("SELECT $a$x$a$, pg_sleep(1)")).toEqual(["pg_sleep"]);
    // A quote inside a dollar-quoted string opens nothing.
    expect(calls("SELECT $$ ' $$, pg_sleep(1), ' '")).toEqual(["pg_sleep"]);
  });

  it("reads dollar quotes only when asked, as on an engine without them", () => {
    expect(
      calls("SELECT $$pg_sleep(1)$$", { quote: '"', dollarQuotes: false }),
    ).toEqual(["pg_sleep"]);
  });

  it("reads $ inside a name as part of the name, not as a dollar quote", () => {
    expect(calls("SELECT foo$bar$, pg_sleep(1) -- $bar$")).toEqual([
      "pg_sleep",
    ]);
    expect(calls("SELECT a$$b, pg_sleep(1)")).toEqual(["pg_sleep"]);
  });

  it("reads $1 as a parameter", () => {
    expect(calls("SELECT $1, pg_sleep($2)")).toEqual(["pg_sleep"]);
    expect(lex("SELECT $12", PG).map((t) => t.kind)).toEqual(["word", "param"]);
  });

  it("reads quoted identifiers, with the closing quote doubled for itself", () => {
    expect(calls('SELECT "pg_sleep"(1)')).toEqual(['"pg_sleep"']);
    expect(calls('SELECT "pg_sleep(1)" FROM t')).toEqual([]);
    expect(calls('SELECT "a""(" , pg_sleep(1)')).toEqual(["pg_sleep"]);
    expect(
      calls("SELECT `pg_sleep(1)`, pg_sleep(1)", {
        quote: "`",
        dollarQuotes: false,
      }),
    ).toEqual(["pg_sleep"]);
    expect(
      calls("SELECT [pg_sleep(1)]], x], pg_sleep(1)", {
        quote: "[",
        dollarQuotes: false,
      }),
    ).toEqual(["pg_sleep"]);
  });

  it("reads a double-quoted string on an engine that quotes names otherwise", () => {
    expect(
      calls('SELECT "pg_sleep(1)", pg_sleep(1)', {
        quote: "`",
        dollarQuotes: false,
      }),
    ).toEqual(["pg_sleep"]);
  });

  it('decodes U&"" names, with and without UESCAPE', () => {
    expect(calls('SELECT U&"pg\\005fsleep"(1)')).toEqual(['"pg_sleep"']);
    expect(calls("SELECT U&\"pg!005fsleep\" UESCAPE '!' (1)")).toEqual([
      '"pg_sleep"',
    ]);
    expect(calls('SELECT U&"\\+00005fpg"(1)')).toEqual(['"_pg"']);
  });

  it("reads characters outside the BMP as name characters", () => {
    expect(calls("SELECT '😀', pg_sleep(1)")).toEqual(["pg_sleep"]);
    expect(calls("SELECT 😀pg_sleep(1)")).toEqual(["😀pg_sleep"]);
    expect(calls("SELECT $😀$ pg_sleep(1) $😀$")).toEqual([]);
  });

  it("does not read numbers as names", () => {
    expect(calls("SELECT 1.5e3, .5, 10, pg_sleep(1)")).toEqual(["pg_sleep"]);
  });

  it("runs an unterminated string or comment to the end of the text", () => {
    expect(calls("SELECT 'abc pg_sleep(1)")).toEqual([]);
    expect(calls("SELECT /* pg_sleep(1)")).toEqual([]);
    expect(calls("SELECT $$ pg_sleep(1)")).toEqual([]);
  });

  it("gives the leading keywords of each statement", () => {
    expect(
      leadingKeywords(lex("/* c */ set local work_mem = 1; select 1", PG)),
    ).toEqual([["SET", "LOCAL", "WORK_MEM"], ["SELECT"]]);
    expect(leadingKeywords(lex('"DO" $$x$$', PG))).toEqual([]);
  });
});

describe("the guard", () => {
  it("refuses a listed routine, folded to the engine's case", () => {
    expect(refuses(sleepy, "SELECT pg_sleep(1)")).toBe("pg_sleep");
    expect(refuses(sleepy, "SELECT PG_SLEEP(1)")).toBe("pg_sleep");
    expect(refuses(sleepy, "SELECT pg_catalog.pg_sleep(1)")).toBe("pg_sleep");
  });

  it("compares a quoted name exactly", () => {
    expect(refuses(sleepy, 'SELECT "pg_sleep"(1)')).toBe("pg_sleep");
    expect(refuses(sleepy, 'SELECT "PG_SLEEP"(1)')).toBeNull();
    expect(refuses(sleepy, 'SELECT U&"pg\\005fsleep"(1)')).toBe("pg_sleep");
  });

  it("does not refuse a listed name inside a string, a comment or a dollar quote, or a name that is not called", () => {
    expect(refuses(sleepy, "SELECT 'pg_sleep(1)' AS note")).toBeNull();
    expect(refuses(sleepy, "SELECT 1 /* pg_sleep(1) */")).toBeNull();
    expect(refuses(sleepy, "SELECT $$pg_sleep(1)$$")).toBeNull();
    expect(refuses(sleepy, "SELECT pg_sleep FROM t")).toBeNull();
    expect(refuses(sleepy, "SELECT pg_sleeping(1)")).toBeNull();
  });

  it("refuses a listed routine in attribute notation, and one hidden behind a $ after non-ASCII white space", () => {
    const locks = card({ sideEffectRoutines: ["pg_advisory_lock"] });
    expect(
      refuses(locks, "SELECT (777004::bigint).pg_advisory_lock AS x"),
    ).toBe("pg_advisory_lock");
    expect(
      refuses(locks, "SELECT 1 AS \u00a0$q$, pg_advisory_lock(777001) AS b$q$"),
    ).toBe("pg_advisory_lock");
  });

  it("matches a qualified entry only on that qualified call", () => {
    const c = card({ sideEffectRoutines: ["pg_catalog.pg_sleep"] });
    expect(refuses(c, "SELECT pg_sleep(1)")).toBeNull();
    expect(refuses(c, "SELECT other.pg_sleep(1)")).toBeNull();
    expect(refuses(c, "SELECT pg_catalog.pg_sleep(1)")).toBe(
      "pg_catalog.pg_sleep",
    );
    expect(refuses(c, "SELECT PG_CATALOG . pg_sleep (1)")).toBe(
      "pg_catalog.pg_sleep",
    );
    expect(refuses(c, "SELECT shop.pg_catalog.pg_sleep(1)")).toBe(
      "pg_catalog.pg_sleep",
    );
  });

  it("folds to upper case on an engine that does", () => {
    const c = card(
      { sideEffectRoutines: ["sleep"] },
      { identifiers: { quote: '"', unquotedFold: "upper" } },
    );
    expect(refuses(c, "SELECT sleep(1)")).toBe("sleep");
    expect(refuses(c, 'SELECT "SLEEP"(1)')).toBe("sleep");
    expect(refuses(c, 'SELECT "sleep"(1)')).toBeNull();
  });

  it("compares an unquoted name without regard to case on an engine that does not fold", () => {
    const c = card(
      { sideEffectRoutines: ["sleep"] },
      {
        identifiers: { quote: "`", unquotedFold: "none" },
        parameters: { style: "question" },
      },
    );
    expect(refuses(c, "SELECT SLEEP(1)")).toBe("sleep");
    expect(refuses(c, "SELECT `sleep`(1)")).toBe("sleep");
    expect(refuses(c, "SELECT `SLEEP`(1)")).toBeNull();
  });

  it("refuses a session statement by its leading keywords, after comments and after a semicolon", () => {
    const c = card({ sessionStatements: ["DO", "SET SESSION AUTHORIZATION"] });
    expect(refuses(c, "DO $$ BEGIN PERFORM pg_sleep(1); END $$")).toBe("DO");
    expect(refuses(c, "/* x */ -- y\n do $$ $$")).toBe("DO");
    expect(refuses(c, "SELECT 1; DO $$ $$")).toBe("DO");
    expect(refuses(c, "set session authorization nf")).toBe(
      "SET SESSION AUTHORIZATION",
    );
    expect(
      refuses(c, "SET SESSION characteristics AS TRANSACTION READ WRITE"),
    ).toBeNull();
    expect(refuses(c, "SELECT 'DO'")).toBeNull();
    expect(refuses(c, "SELECT do_this(1)")).toBeNull();
  });

  it("refuses nothing when the card's lists are empty", () => {
    expect(guardRefusal(card({}), "DO $$ $$; SELECT pg_sleep(1)")).toBeNull();
  });
});
