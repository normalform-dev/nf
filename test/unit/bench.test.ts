// The benchmark's scorer (execution match between a model's answer and the gold SQL's rows), the filter
// that stands between the BIRD dump and psql, the load over a connection, the BEAVER gold fixes, and the nf
// arm's counts. No network, no database.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { countEvidence } from "../../bench/lib/arms.mjs";
import { filterDump, lex } from "../../bench/lib/dump.mjs";
import { applyGoldFixes } from "../../bench/lib/gold-fixes.mjs";
import { runSql, splitLines } from "../../bench/lib/run-sql.mjs";
import { hasTopLevelOrderBy, normalizeValue, sameRows, score } from "../../bench/lib/score.mjs";
import { run } from "../../src/runtime/run.js";
import { fakeAdapter, opts } from "./fake.js";

describe("hasTopLevelOrderBy", () => {
  it("finds ORDER BY at the top level", () => {
    expect(hasTopLevelOrderBy("SELECT a FROM t ORDER BY a")).toBe(true);
    expect(hasTopLevelOrderBy("select a from t order\n  by a desc limit 1")).toBe(true);
    expect(hasTopLevelOrderBy("SELECT a FROM t UNION SELECT b FROM u ORDER BY 1")).toBe(true);
    expect(hasTopLevelOrderBy("WITH x AS (SELECT 1 AS a) SELECT a FROM x ORDER BY a")).toBe(true);
    expect(hasTopLevelOrderBy("SELECT a FROM t ORDER /* c */ BY a")).toBe(true);
  });

  it("ignores ORDER BY inside a window, a subquery or a CTE", () => {
    expect(hasTopLevelOrderBy("SELECT RANK() OVER (ORDER BY a) FROM t")).toBe(false);
    expect(hasTopLevelOrderBy("SELECT * FROM (SELECT a FROM t ORDER BY a LIMIT 3) s")).toBe(false);
    expect(hasTopLevelOrderBy("WITH x AS (SELECT a FROM t ORDER BY a) SELECT a FROM x")).toBe(false);
    expect(hasTopLevelOrderBy("SELECT a FROM t WHERE a IN (SELECT b FROM u ORDER BY b)")).toBe(false);
  });

  it("ignores ORDER BY in strings, quoted names and comments", () => {
    expect(hasTopLevelOrderBy("SELECT 'order by' FROM t")).toBe(false);
    expect(hasTopLevelOrderBy("SELECT 'it''s' AS x, \"order by\" FROM t")).toBe(false);
    expect(hasTopLevelOrderBy("SELECT a FROM t -- ORDER BY a")).toBe(false);
    expect(hasTopLevelOrderBy("SELECT a FROM t /* ORDER BY /* nested */ a */")).toBe(false);
    expect(hasTopLevelOrderBy("SELECT $$ ORDER BY $$, $q$ order by $q$ FROM t")).toBe(false);
    expect(hasTopLevelOrderBy("SELECT E'\\' ORDER BY' FROM t")).toBe(false);
    expect(hasTopLevelOrderBy("SELECT `order by` FROM t")).toBe(false);
  });

  it("does not take a column named order_by, or ORDER and BY apart, for the clause", () => {
    expect(hasTopLevelOrderBy("SELECT order_by FROM t")).toBe(false);
    expect(hasTopLevelOrderBy("SELECT a AS \"order\", b AS by_x FROM t")).toBe(false);
  });
});

describe("normalizeValue", () => {
  it("makes a number and its decimal text one value", () => {
    expect(normalizeValue(3)).toBe(normalizeValue("3"));
    expect(normalizeValue("3.0")).toBe(normalizeValue(3));
    expect(normalizeValue("1463915.10")).toBe(normalizeValue(1463915.1));
    expect(normalizeValue(10n)).toBe(normalizeValue("10"));
  });

  it("agrees to 10 significant digits", () => {
    expect(normalizeValue(1 / 3)).toBe(normalizeValue("0.33333333333333333333"));
    expect(normalizeValue(0.1 + 0.2)).toBe(normalizeValue("0.3"));
    expect(normalizeValue(0.3334)).not.toBe(normalizeValue(0.3333));
  });

  it("keeps the digits of an integer beyond 2^53", () => {
    expect(normalizeValue("9007199254740993")).not.toBe(normalizeValue("9007199254740992"));
  });

  it("makes one instant of the ways a timestamp is written", () => {
    expect(normalizeValue("2012-04-04 23:27:26+08")).toBe(normalizeValue("2012-04-04T15:27:26.000Z"));
    expect(normalizeValue("2012-04-04 15:27:26")).toBe(normalizeValue("2012-04-04T15:27:26Z"));
    expect(normalizeValue(new Date("2012-04-04T15:27:26Z"))).toBe(normalizeValue("2012-04-04 15:27:26+00:00"));
    expect(normalizeValue("2012-04-04")).not.toBe(normalizeValue("2012-04-04 00:00:00"));
  });

  it("keeps text, null and booleans apart", () => {
    expect(normalizeValue(null)).toBe(null);
    expect(normalizeValue(undefined)).toBe(null);
    expect(normalizeValue("null")).not.toBe(null);
    expect(normalizeValue(true)).toBe(true);
    expect(normalizeValue("true")).not.toBe(true);
    expect(normalizeValue("Abc")).not.toBe(normalizeValue("abc"));
    expect(normalizeValue(" a")).not.toBe(normalizeValue("a"));
  });
});

describe("sameRows and score", () => {
  const gold = [
    [1, "a"],
    [2, "b"],
  ];

  it("ignores order and duplicates when unordered, as BIRD does", () => {
    expect(sameRows([[2, "b"], [1, "a"]], gold, false)).toBe(true);
    expect(sameRows([[1, "a"], [2, "b"], [2, "b"]], gold, false)).toBe(true);
    expect(sameRows([[1, "a"]], gold, false)).toBe(false);
    expect(sameRows([[1, "a"], [2, "b"], [3, "c"]], gold, false)).toBe(false);
  });

  it("needs the same rows one for one, in order, when ordered", () => {
    expect(sameRows([[1, "a"], [2, "b"]], gold, true)).toBe(true);
    expect(sameRows([[2, "b"], [1, "a"]], gold, true)).toBe(false);
    expect(sameRows([[1, "a"], [2, "b"], [2, "b"]], gold, true)).toBe(false);
  });

  it("compares columns by position and ignores their names", () => {
    expect(sameRows([["a", 1]], [[1, "a"]], false)).toBe(false);
    expect(sameRows([[1]], [[1, null]], false)).toBe(false);
  });

  it("compares empty results", () => {
    expect(sameRows([], [], true)).toBe(true);
    expect(sameRows([], [[1]], false)).toBe(false);
  });

  it("scores by the gold's ORDER BY, and reports the set score beside it", () => {
    const reversed = [[2, "b"], [1, "a"]];
    expect(score(reversed, gold, "SELECT id, name FROM t ORDER BY id")).toEqual({ correct: false, correctSet: true, ordered: true });
    expect(score(reversed, gold, "SELECT id, name FROM t")).toEqual({ correct: true, correctSet: true, ordered: false });
    expect(score([[1, "a"], [2, "b"]], [[1, "a"], [2, "b"]], "SELECT RANK() OVER (ORDER BY x), y FROM t")).toEqual({
      correct: true,
      correctSet: true,
      ordered: false,
    });
  });

  it("compares as sets when the gold's ORDER BY leaves ties", () => {
    const reversed = [[2, "b"], [1, "a"]];
    expect(score(reversed, gold, "SELECT id, name FROM t ORDER BY grp", { orderDetermined: false })).toEqual({ correct: true, correctSet: true, ordered: false });
    expect(score(reversed, gold, "SELECT id, name FROM t ORDER BY id", { orderDetermined: true })).toEqual({ correct: false, correctSet: true, ordered: true });
    expect(score([[1, "a"]], gold, "SELECT id, name FROM t ORDER BY grp", { orderDetermined: false }).correct).toBe(false);
  });

  it("matches an answer typed by the model against the server's text", () => {
    expect(score([["Central", 1463915.1]], [["Central", "1463915.10"]], "SELECT region, sum(total) FROM o GROUP BY 1").correct).toBe(true);
  });
});

describe("filterDump", () => {
  const filter = async (text: string) => {
    let out = "";
    for await (const chunk of filterDump(text.split("\n"))) out += chunk;
    return out;
  };
  const DUMP = [
    "--",
    "-- PostgreSQL database dump",
    "--",
    "SET statement_timeout = 0;",
    "SET client_encoding = 'UTF8';",
    "SELECT pg_catalog.set_config('search_path', '', false);",
    "",
    "CREATE TABLE public.t (",
    "    id integer NOT NULL,",
    "    name text DEFAULT 'it''s; a \"name\"'::text,",
    '    "Odd (col)" numeric(10,2)',
    ");",
    "ALTER TABLE public.t OWNER TO someone;",
    'COPY public.t (id, name, "Odd (col)") FROM stdin;',
    "1\ta \\! b\t1.50",
    "2\t\\N\t\\N",
    "\\.",
    "ALTER TABLE ONLY public.t",
    "    ADD CONSTRAINT t_pkey PRIMARY KEY (id);",
  ].join("\n");

  it("passes the statements pg_dump writes, with COPY data unchanged, and drops OWNER TO", async () => {
    const out = await filter(DUMP);
    expect(out).toContain("CREATE TABLE public.t (\n    id integer NOT NULL,");
    expect(out).toContain("1\ta \\! b\t1.50\n2\t\\N\t\\N\n\\.\n");
    expect(out).toContain("ADD CONSTRAINT t_pkey PRIMARY KEY (id);");
    expect(out).not.toContain("OWNER TO");
    expect(out).not.toContain("PostgreSQL database dump");
  });

  // Each of these dumps once reached psql with a line psql would run as a meta-command or as SQL that is not on the list.
  it.each([
    ["a second statement on one line", "CREATE TABLE public.t4 (a int); CREATE TABLE public.injected AS SELECT current_user; SELECT (1);"],
    ["a quote left open before COPY", "CREATE TABLE public.t5 (a text DEFAULT 'q);\nCOPY public.t6 (a) FROM stdin;\n');\n\\! id\n\\."],
    ["a double quote left open before COPY", 'CREATE TABLE public.t5 ("a);\nCOPY public.t6 (a) FROM stdin;\n" int);\n\\echo x\n\\.'],
    ["a parenthesis left open before COPY", "CREATE TABLE public.t5 ((a int);\nCOPY public.t6 (a) FROM stdin;\n);\n\\echo x\n\\."],
    ["a quote left open in SET", "SET search_path = 'x;\nCOPY public.t6 (a) FROM stdin;\n';\n\\echo x\n\\."],
    ["a quote left open in the COPY header", 'COPY public.t ("a) FROM stdin;\n") FROM stdin;\n\\echo x\n\\.'],
    ["a dollar quote", "CREATE TABLE public.t (a text DEFAULT $$;$$);"],
    ["a comment inside a statement", "CREATE TABLE public.t (a int -- ');\n);"],
    ["a block comment", "CREATE TABLE public.t (a int /* ' */);"],
    ["a psql variable", "CREATE TABLE public.t (a text DEFAULT :'DBNAME');"],
    ["a backslash inside quotes", "CREATE TABLE public.t (a text DEFAULT E'\\'');"],
    ["a meta-command between statements", "SET statement_timeout = 0;\n\\! id"],
    ["a COPY terminator with a carriage return", "COPY public.t (a) FROM stdin;\n1\n\\.\r\n\\! id\n\\."],
    ["a NUL, which ends a line early in psql", "SET default_tablespace = '\0';\nCOPY public.t (a) FROM stdin;\n';\n\\echo x\n\\."],
    ["a client encoding that psql would lex differently", "SET client_encoding = 'SJIS';\nSET default_tablespace = 'x\u00c1';\nCOPY public.t (a) FROM stdin;\n' \\echo x\n\\."],
    ["a setting pg_dump does not write", "SET application_name = 'x';"],
    ["a statement not on the list", "DROP TABLE public.t;"],
    ["a dump that ends inside a statement", "CREATE TABLE public.t (a text DEFAULT 'q);"],
  ])("refuses %s", async (_why, dump) => {
    await expect(filter(dump)).rejects.toThrow(/does not allow|ends inside a statement/);
  });

  it("agrees with psql about where a statement ends", () => {
    expect(lex("SELECT pg_catalog.setval('public.s', 3, true);")).toEqual({ end: true });
    expect(lex("ALTER TABLE ONLY public.t ALTER COLUMN id SET DEFAULT nextval('public.s'::regclass);")).toEqual({ end: true });
    expect(lex("CREATE TABLE public.t (")).toEqual({ open: true });
    expect(lex("CREATE TABLE public.t (a text DEFAULT ';')")).toEqual({ open: true });
    expect(lex("CREATE TABLE public.t (a text DEFAULT ';');")).toEqual({ end: true });
    expect(lex('CREATE TABLE public.t ("a;" int);')).toEqual({ end: true });
    expect(lex("CREATE TABLE public.t (a int);)")).toHaveProperty("error");
  });
});

describe("the nf arm's counts", () => {
  const stats = () => ({ statements: 0, refused: 0, errors: 0, toolCalls: 0 });

  it("counts a write the bridge refuses in observe mode as a refused statement", async () => {
    const db = fakeAdapter("db", [{ match: /orders/, rows: [{ id: 1 }] }], { writer: true });
    const { envelope } = await run(opts("export default async () => await propose(sql`UPDATE orders SET id = id`)", db, { mode: "observe" }));
    expect(envelope.error?.code).toBe("REFUSED");
    const s = stats();
    countEvidence(s, envelope);
    expect(s).toMatchObject({ statements: 1, refused: 1, errors: 0 });
  });

  it("counts statements, refusals and errors from the evidence", () => {
    const s = stats();
    countEvidence(s, {
      evidence: [
        { kind: "sql" },
        { kind: "sql", error: { code: "READ_ONLY" } },
        { kind: "describe", error: { code: "SYNTAX" } },
        { kind: "catalog" },
        { kind: "apply", error: { code: "REFUSED" } },
        { kind: "save" },
      ],
    });
    expect(s).toMatchObject({ statements: 5, refused: 2, errors: 1 });
  });
});

describe("runSql, the load over a connection", () => {
  // A client that records each statement, and plays the server's side of COPY FROM STDIN for a
  // pg-copy-streams query: it answers CopyInResponse, keeps each CopyData payload, and finishes on CopyDone.
  const fakeClient = () => {
    const calls: { text: string; mode?: string; data?: string }[] = [];
    return {
      calls,
      query(q: unknown) {
        const sub = q as {
          text: string;
          queryMode?: string;
          submit?: (c: unknown) => void;
          handleCopyInResponse?: (c: unknown) => void;
          handleCommandComplete?: (m: unknown) => void;
          handleReadyForQuery?: () => void;
          handleError?: (e: Error) => void;
        };
        if (!sub.submit) {
          calls.push({ text: sub.text, mode: sub.queryMode });
          return Promise.resolve({ rows: [] });
        }
        const call = { text: "", data: "" };
        calls.push(call);
        let payload = false;
        const stream = {
          once() {},
          write(buf: Buffer) {
            if (payload) call.data += buf.toString();
            payload = buf.length === 5 && buf[0] === 0x64; // a CopyData header: the next write is its payload
            if (buf.length === 5 && buf[0] === 0x63)
              // CopyDone
              setImmediate(() => {
                sub.handleCommandComplete?.({ text: "COPY 2" });
                sub.handleReadyForQuery?.();
              });
            return true;
          },
        };
        // CopyFail: the server answers with an error, which ends the COPY.
        const connection = { stream, query: (text: string) => (call.text = text), sendCopyFail: (m: string) => setImmediate(() => sub.handleError?.(new Error(m))) };
        sub.submit(connection);
        setImmediate(() => sub.handleCopyInResponse?.(connection));
        return q;
      },
    };
  };
  // The text in chunks of n characters, so that lines and statements cross chunk boundaries.
  const chunks = (text: string, n = 3) => Array.from({ length: Math.ceil(text.length / n) }, (_, i) => text.slice(i * n, i * n + n));

  it("sends each statement on its own in the extended protocol, and the data of a COPY through the COPY protocol", async () => {
    const c = fakeClient();
    const text = "CREATE TABLE public.t (\n  a int,\n  b text\n);\n\nCOPY public.t (a, b) FROM stdin;\n1\tx;y\n2\t\\N\n\\.\n\nGRANT SELECT ON public.t TO r;\n";
    await runSql(c, chunks(text));
    expect(c.calls).toEqual([
      { text: "CREATE TABLE public.t (\n  a int,\n  b text\n);", mode: "extended" },
      { text: "COPY public.t (a, b) FROM stdin", data: "1\tx;y\n2\t\\N\n" },
      { text: "GRANT SELECT ON public.t TO r;", mode: "extended" },
    ]);
  });

  it("sends nothing of a statement that lex refuses", async () => {
    const c = fakeClient();
    await expect(runSql(c, ["SELECT 1;\n", "SELECT 2; SELECT 3;\n"])).rejects.toThrow("a ; before the end of the statement");
    expect(c.calls.map((x) => x.text)).toEqual(["SELECT 1;"]);
    await expect(runSql(fakeClient(), ["\\! rm -rf /\n"])).rejects.toThrow("a backslash");
  });

  it("refuses text that ends inside a statement, inside COPY data or inside a line", async () => {
    await expect(runSql(fakeClient(), ["CREATE TABLE public.t (\n"])).rejects.toThrow("ends inside a statement");
    await expect(runSql(fakeClient(), ["COPY public.t (a) FROM stdin;\n1\n"])).rejects.toThrow("ends inside COPY data");
    await expect(runSql(fakeClient(), ["SELECT 1;"])).rejects.toThrow("ends inside a line");
  });

  it("splits lines at \\n only", async () => {
    const lines: string[] = [];
    for await (const line of splitLines(["a\r", "\nb\n", "\n"])) lines.push(line);
    expect(lines).toEqual(["a\r", "b", ""]);
  });
});

describe("the BEAVER gold fixes", () => {
  const raw = [{ sql: "SELECT 1" }, { sql: "SELECT 2" }, { sql: "SELECT 3" }, { sql: "SELECT 4" }];
  const questions = raw.map((q, i) => ({ id: `q${i}`, gold: q.sql }));

  it("replaces a ported gold, marks a dropped one and passes the order flag through", () => {
    const out = applyGoldFixes(raw, questions, {
      questions: [
        { index: 0, action: "port", original_sql: "SELECT 1", sql: "SELECT 10" },
        { index: 1, action: "drop", original_sql: "SELECT 2", reason: "ties" },
        { index: 2, action: "keep", original_sql: "SELECT 3", gold_order: "undetermined" },
      ],
    });
    expect(out).toEqual([
      { id: "q0", gold: "SELECT 10", gold_fix: "port" },
      { id: "q1", gold: "SELECT 2", dropped: "ties" },
      { id: "q2", gold: "SELECT 3", gold_order: "undetermined" },
      { id: "q3", gold: "SELECT 4" },
    ]);
    expect(questions[0]).toEqual({ id: "q0", gold: "SELECT 1" });
  });

  it("refuses a fix written for another gold, and an entry that is not well formed", () => {
    const one = (f: object) => () => applyGoldFixes(raw, questions, { questions: [f as never] });
    expect(one({ index: 0, action: "port", original_sql: "SELECT 9", sql: "SELECT 10" })).toThrow("not the one the fix was written for");
    expect(one({ index: 0, action: "fix", original_sql: "SELECT 1" })).toThrow("needs sql");
    expect(one({ index: 0, action: "drop", original_sql: "SELECT 1", sql: "SELECT 10" })).toThrow("takes no sql");
    expect(one({ index: 9, action: "keep", original_sql: "SELECT 1" })).toThrow("no question 9");
    expect(one({ index: 0, action: "rewrite", original_sql: "SELECT 1" })).toThrow("unknown action");
    const twice = { index: 0, action: "keep" as const, original_sql: "SELECT 1" };
    expect(() => applyGoldFixes(raw, questions, { questions: [twice, twice] })).toThrow("listed twice");
  });

  it("gives every committed change a reason, and every port or fix PostgreSQL text", () => {
    const fixes = JSON.parse(readFileSync(new URL("../../bench/data-fixes/beaver-gold.json", import.meta.url), "utf8")) as {
      questions: { index: number; id: string; action: string; reason?: string; sql?: string; original_sql: string; gold_order?: string; order_reason?: string }[];
    };
    expect(fixes.questions.length).toBeGreaterThan(0);
    for (const f of fixes.questions) {
      expect(f.id).toBe(`beaver-dw-${f.index}`);
      expect(f.original_sql.length).toBeGreaterThan(0);
      if (f.action !== "keep") expect(f.reason?.length).toBeGreaterThan(0);
      if (f.gold_order) expect(f.order_reason?.length).toBeGreaterThan(0);
      if (f.action === "port" || f.action === "fix") expect(f.sql).not.toMatch(/`|\bWITH ROLLUP\b|\bSTR_TO_DATE\b|\bIFNULL\b|\bCONCAT\(|\bFORMAT\(/i);
    }
  });
});
