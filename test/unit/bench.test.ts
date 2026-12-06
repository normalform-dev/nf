// The benchmark's scorer (execution match between a model's answer and the gold SQL's rows), the filter
// that stands between the BIRD dump and psql, the load over a connection, the BEAVER gold fixes, the nf
// arm's counts, and the full benchmark's warm-up split, reuse of the baseline, notes policy, kill criterion
// and arm C, and the comparison of a rerun with the original and the harness version a results file records. No
// network, no database.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  C_CALLS,
  countEvidence,
  createArm,
  missingCatalogCalls,
} from "../../bench/lib/arms.mjs";
import {
  compareResults,
  formatComparison,
  verdict,
} from "../../bench/lib/compare.mjs";
import { filterDump, lex } from "../../bench/lib/dump.mjs";
import {
  applyPolicy,
  type BenchRecord,
  binomialUpperTail,
  changedIds,
  freshCounts,
  killCriterion,
  killSentence,
  POLICY_BY,
  policyDecision,
  reusePlan,
  reuseRecord,
  splitWarmup,
  unansweredWarmup,
} from "../../bench/lib/full.mjs";
import { applyGoldFixes } from "../../bench/lib/gold-fixes.mjs";
import { runSql, splitLines } from "../../bench/lib/run-sql.mjs";
import {
  hasTopLevelOrderBy,
  normalizeValue,
  sameRows,
  score,
} from "../../bench/lib/score.mjs";
import { harnessVersion } from "../../bench/lib/version.mjs";
import type { CatalogColumn } from "../../spec/adapter.js";
import { acceptNote, type Note, readNotes } from "../../src/notes/index.js";
import { run } from "../../src/runtime/run.js";
import { fakeAdapter, opts } from "./fake.js";

describe("hasTopLevelOrderBy", () => {
  it("finds ORDER BY at the top level", () => {
    expect(hasTopLevelOrderBy("SELECT a FROM t ORDER BY a")).toBe(true);
    expect(
      hasTopLevelOrderBy("select a from t order\n  by a desc limit 1"),
    ).toBe(true);
    expect(
      hasTopLevelOrderBy("SELECT a FROM t UNION SELECT b FROM u ORDER BY 1"),
    ).toBe(true);
    expect(
      hasTopLevelOrderBy(
        "WITH x AS (SELECT 1 AS a) SELECT a FROM x ORDER BY a",
      ),
    ).toBe(true);
    expect(hasTopLevelOrderBy("SELECT a FROM t ORDER /* c */ BY a")).toBe(true);
  });

  it("ignores ORDER BY inside a window, a subquery or a CTE", () => {
    expect(hasTopLevelOrderBy("SELECT RANK() OVER (ORDER BY a) FROM t")).toBe(
      false,
    );
    expect(
      hasTopLevelOrderBy(
        "SELECT * FROM (SELECT a FROM t ORDER BY a LIMIT 3) s",
      ),
    ).toBe(false);
    expect(
      hasTopLevelOrderBy(
        "WITH x AS (SELECT a FROM t ORDER BY a) SELECT a FROM x",
      ),
    ).toBe(false);
    expect(
      hasTopLevelOrderBy(
        "SELECT a FROM t WHERE a IN (SELECT b FROM u ORDER BY b)",
      ),
    ).toBe(false);
  });

  it("ignores ORDER BY in strings, quoted names and comments", () => {
    expect(hasTopLevelOrderBy("SELECT 'order by' FROM t")).toBe(false);
    expect(hasTopLevelOrderBy("SELECT 'it''s' AS x, \"order by\" FROM t")).toBe(
      false,
    );
    expect(hasTopLevelOrderBy("SELECT a FROM t -- ORDER BY a")).toBe(false);
    expect(
      hasTopLevelOrderBy("SELECT a FROM t /* ORDER BY /* nested */ a */"),
    ).toBe(false);
    expect(
      hasTopLevelOrderBy("SELECT $$ ORDER BY $$, $q$ order by $q$ FROM t"),
    ).toBe(false);
    expect(hasTopLevelOrderBy("SELECT E'\\' ORDER BY' FROM t")).toBe(false);
    expect(hasTopLevelOrderBy("SELECT `order by` FROM t")).toBe(false);
  });

  it("does not take a column named order_by, or ORDER and BY apart, for the clause", () => {
    expect(hasTopLevelOrderBy("SELECT order_by FROM t")).toBe(false);
    expect(hasTopLevelOrderBy('SELECT a AS "order", b AS by_x FROM t')).toBe(
      false,
    );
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
    expect(normalizeValue(1 / 3)).toBe(
      normalizeValue("0.33333333333333333333"),
    );
    expect(normalizeValue(0.1 + 0.2)).toBe(normalizeValue("0.3"));
    expect(normalizeValue(0.3334)).not.toBe(normalizeValue(0.3333));
  });

  it("keeps the digits of an integer beyond 2^53", () => {
    expect(normalizeValue("9007199254740993")).not.toBe(
      normalizeValue("9007199254740992"),
    );
  });

  it("makes one instant of the ways a timestamp is written", () => {
    expect(normalizeValue("2012-04-04 23:27:26+08")).toBe(
      normalizeValue("2012-04-04T15:27:26.000Z"),
    );
    expect(normalizeValue("2012-04-04 15:27:26")).toBe(
      normalizeValue("2012-04-04T15:27:26Z"),
    );
    expect(normalizeValue(new Date("2012-04-04T15:27:26Z"))).toBe(
      normalizeValue("2012-04-04 15:27:26+00:00"),
    );
    expect(normalizeValue("2012-04-04")).not.toBe(
      normalizeValue("2012-04-04 00:00:00"),
    );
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
    expect(
      sameRows(
        [
          [2, "b"],
          [1, "a"],
        ],
        gold,
        false,
      ),
    ).toBe(true);
    expect(
      sameRows(
        [
          [1, "a"],
          [2, "b"],
          [2, "b"],
        ],
        gold,
        false,
      ),
    ).toBe(true);
    expect(sameRows([[1, "a"]], gold, false)).toBe(false);
    expect(
      sameRows(
        [
          [1, "a"],
          [2, "b"],
          [3, "c"],
        ],
        gold,
        false,
      ),
    ).toBe(false);
  });

  it("needs the same rows one for one, in order, when ordered", () => {
    expect(
      sameRows(
        [
          [1, "a"],
          [2, "b"],
        ],
        gold,
        true,
      ),
    ).toBe(true);
    expect(
      sameRows(
        [
          [2, "b"],
          [1, "a"],
        ],
        gold,
        true,
      ),
    ).toBe(false);
    expect(
      sameRows(
        [
          [1, "a"],
          [2, "b"],
          [2, "b"],
        ],
        gold,
        true,
      ),
    ).toBe(false);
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
    const reversed = [
      [2, "b"],
      [1, "a"],
    ];
    expect(score(reversed, gold, "SELECT id, name FROM t ORDER BY id")).toEqual(
      { correct: false, correctSet: true, ordered: true },
    );
    expect(score(reversed, gold, "SELECT id, name FROM t")).toEqual({
      correct: true,
      correctSet: true,
      ordered: false,
    });
    expect(
      score(
        [
          [1, "a"],
          [2, "b"],
        ],
        [
          [1, "a"],
          [2, "b"],
        ],
        "SELECT RANK() OVER (ORDER BY x), y FROM t",
      ),
    ).toEqual({
      correct: true,
      correctSet: true,
      ordered: false,
    });
  });

  it("compares as sets when the gold's ORDER BY leaves ties", () => {
    const reversed = [
      [2, "b"],
      [1, "a"],
    ];
    expect(
      score(reversed, gold, "SELECT id, name FROM t ORDER BY grp", {
        orderDetermined: false,
      }),
    ).toEqual({ correct: true, correctSet: true, ordered: false });
    expect(
      score(reversed, gold, "SELECT id, name FROM t ORDER BY id", {
        orderDetermined: true,
      }),
    ).toEqual({ correct: false, correctSet: true, ordered: true });
    expect(
      score([[1, "a"]], gold, "SELECT id, name FROM t ORDER BY grp", {
        orderDetermined: false,
      }).correct,
    ).toBe(false);
  });

  it("matches an answer typed by the model against the server's text", () => {
    expect(
      score(
        [["Central", 1463915.1]],
        [["Central", "1463915.10"]],
        "SELECT region, sum(total) FROM o GROUP BY 1",
      ).correct,
    ).toBe(true);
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
    [
      "a second statement on one line",
      "CREATE TABLE public.t4 (a int); CREATE TABLE public.injected AS SELECT current_user; SELECT (1);",
    ],
    [
      "a quote left open before COPY",
      "CREATE TABLE public.t5 (a text DEFAULT 'q);\nCOPY public.t6 (a) FROM stdin;\n');\n\\! id\n\\.",
    ],
    [
      "a double quote left open before COPY",
      'CREATE TABLE public.t5 ("a);\nCOPY public.t6 (a) FROM stdin;\n" int);\n\\echo x\n\\.',
    ],
    [
      "a parenthesis left open before COPY",
      "CREATE TABLE public.t5 ((a int);\nCOPY public.t6 (a) FROM stdin;\n);\n\\echo x\n\\.",
    ],
    [
      "a quote left open in SET",
      "SET search_path = 'x;\nCOPY public.t6 (a) FROM stdin;\n';\n\\echo x\n\\.",
    ],
    [
      "a quote left open in the COPY header",
      'COPY public.t ("a) FROM stdin;\n") FROM stdin;\n\\echo x\n\\.',
    ],
    ["a dollar quote", "CREATE TABLE public.t (a text DEFAULT $$;$$);"],
    ["a comment inside a statement", "CREATE TABLE public.t (a int -- ');\n);"],
    ["a block comment", "CREATE TABLE public.t (a int /* ' */);"],
    ["a psql variable", "CREATE TABLE public.t (a text DEFAULT :'DBNAME');"],
    [
      "a backslash inside quotes",
      "CREATE TABLE public.t (a text DEFAULT E'\\'');",
    ],
    ["a meta-command between statements", "SET statement_timeout = 0;\n\\! id"],
    [
      "a COPY terminator with a carriage return",
      "COPY public.t (a) FROM stdin;\n1\n\\.\r\n\\! id\n\\.",
    ],
    [
      "a NUL, which ends a line early in psql",
      "SET default_tablespace = '\0';\nCOPY public.t (a) FROM stdin;\n';\n\\echo x\n\\.",
    ],
    [
      "a client encoding that psql would lex differently",
      "SET client_encoding = 'SJIS';\nSET default_tablespace = 'x\u00c1';\nCOPY public.t (a) FROM stdin;\n' \\echo x\n\\.",
    ],
    ["a setting pg_dump does not write", "SET application_name = 'x';"],
    ["a statement not on the list", "DROP TABLE public.t;"],
    [
      "a dump that ends inside a statement",
      "CREATE TABLE public.t (a text DEFAULT 'q);",
    ],
  ])("refuses %s", async (_why, dump) => {
    await expect(filter(dump)).rejects.toThrow(
      /does not allow|ends inside a statement/,
    );
  });

  it("agrees with psql about where a statement ends", () => {
    expect(lex("SELECT pg_catalog.setval('public.s', 3, true);")).toEqual({
      end: true,
    });
    expect(
      lex(
        "ALTER TABLE ONLY public.t ALTER COLUMN id SET DEFAULT nextval('public.s'::regclass);",
      ),
    ).toEqual({ end: true });
    expect(lex("CREATE TABLE public.t (")).toEqual({ open: true });
    expect(lex("CREATE TABLE public.t (a text DEFAULT ';')")).toEqual({
      open: true,
    });
    expect(lex("CREATE TABLE public.t (a text DEFAULT ';');")).toEqual({
      end: true,
    });
    expect(lex('CREATE TABLE public.t ("a;" int);')).toEqual({ end: true });
    expect(lex("CREATE TABLE public.t (a int);)")).toHaveProperty("error");
  });
});

describe("the nf arm's counts", () => {
  const stats = () => ({ statements: 0, refused: 0, errors: 0, toolCalls: 0 });

  it("counts a write the bridge refuses in observe mode as a refused statement", async () => {
    const db = fakeAdapter("db", [{ match: /orders/, rows: [{ id: 1 }] }], {
      writer: true,
    });
    const { envelope } = await run(
      opts(
        "export default async () => await propose(sql`UPDATE orders SET id = id`)",
        db,
        { mode: "observe" },
      ),
    );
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
        const connection = {
          stream,
          query: (text: string) => (call.text = text),
          sendCopyFail: (m: string) =>
            setImmediate(() => sub.handleError?.(new Error(m))),
        };
        sub.submit(connection);
        setImmediate(() => sub.handleCopyInResponse?.(connection));
        return q;
      },
    };
  };
  // The text in chunks of n characters, so that lines and statements cross chunk boundaries.
  const chunks = (text: string, n = 3) =>
    Array.from({ length: Math.ceil(text.length / n) }, (_, i) =>
      text.slice(i * n, i * n + n),
    );

  it("sends each statement on its own in the extended protocol, and the data of a COPY through the COPY protocol", async () => {
    const c = fakeClient();
    const text =
      "CREATE TABLE public.t (\n  a int,\n  b text\n);\n\nCOPY public.t (a, b) FROM stdin;\n1\tx;y\n2\t\\N\n\\.\n\nGRANT SELECT ON public.t TO r;\n";
    await runSql(c, chunks(text));
    expect(c.calls).toEqual([
      {
        text: "CREATE TABLE public.t (\n  a int,\n  b text\n);",
        mode: "extended",
      },
      { text: "COPY public.t (a, b) FROM stdin", data: "1\tx;y\n2\t\\N\n" },
      { text: "GRANT SELECT ON public.t TO r;", mode: "extended" },
    ]);
  });

  it("sends nothing of a statement that lex refuses", async () => {
    const c = fakeClient();
    await expect(
      runSql(c, ["SELECT 1;\n", "SELECT 2; SELECT 3;\n"]),
    ).rejects.toThrow("a ; before the end of the statement");
    expect(c.calls.map((x) => x.text)).toEqual(["SELECT 1;"]);
    await expect(runSql(fakeClient(), ["\\! rm -rf /\n"])).rejects.toThrow(
      "a backslash",
    );
  });

  it("refuses text that ends inside a statement, inside COPY data or inside a line", async () => {
    await expect(
      runSql(fakeClient(), ["CREATE TABLE public.t (\n"]),
    ).rejects.toThrow("ends inside a statement");
    await expect(
      runSql(fakeClient(), ["COPY public.t (a) FROM stdin;\n1\n"]),
    ).rejects.toThrow("ends inside COPY data");
    await expect(runSql(fakeClient(), ["SELECT 1;"])).rejects.toThrow(
      "ends inside a line",
    );
  });

  it("splits lines at \\n only", async () => {
    const lines: string[] = [];
    for await (const line of splitLines(["a\r", "\nb\n", "\n"]))
      lines.push(line);
    expect(lines).toEqual(["a\r", "b", ""]);
  });
});

describe("the BEAVER gold fixes", () => {
  const raw = [
    { sql: "SELECT 1" },
    { sql: "SELECT 2" },
    { sql: "SELECT 3" },
    { sql: "SELECT 4" },
  ];
  const questions = raw.map((q, i) => ({ id: `q${i}`, gold: q.sql }));

  it("replaces a ported gold, marks a dropped one and passes the order flag through", () => {
    const out = applyGoldFixes(raw, questions, {
      questions: [
        {
          index: 0,
          action: "port",
          original_sql: "SELECT 1",
          sql: "SELECT 10",
        },
        { index: 1, action: "drop", original_sql: "SELECT 2", reason: "ties" },
        {
          index: 2,
          action: "keep",
          original_sql: "SELECT 3",
          gold_order: "undetermined",
        },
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
    const one = (f: object) => () =>
      applyGoldFixes(raw, questions, { questions: [f as never] });
    expect(
      one({
        index: 0,
        action: "port",
        original_sql: "SELECT 9",
        sql: "SELECT 10",
      }),
    ).toThrow("not the one the fix was written for");
    expect(one({ index: 0, action: "fix", original_sql: "SELECT 1" })).toThrow(
      "needs sql",
    );
    expect(
      one({
        index: 0,
        action: "drop",
        original_sql: "SELECT 1",
        sql: "SELECT 10",
      }),
    ).toThrow("takes no sql");
    expect(one({ index: 9, action: "keep", original_sql: "SELECT 1" })).toThrow(
      "no question 9",
    );
    expect(
      one({ index: 0, action: "rewrite", original_sql: "SELECT 1" }),
    ).toThrow("unknown action");
    const twice = {
      index: 0,
      action: "keep" as const,
      original_sql: "SELECT 1",
    };
    expect(() =>
      applyGoldFixes(raw, questions, { questions: [twice, twice] }),
    ).toThrow("listed twice");
  });

  it("gives every committed change a reason, and every port or fix PostgreSQL text", () => {
    const fixes = JSON.parse(
      readFileSync(
        new URL("../../bench/data-fixes/beaver-gold.json", import.meta.url),
        "utf8",
      ),
    ) as {
      questions: {
        index: number;
        id: string;
        action: string;
        reason?: string;
        sql?: string;
        original_sql: string;
        gold_order?: string;
        order_reason?: string;
      }[];
    };
    expect(fixes.questions.length).toBeGreaterThan(0);
    for (const f of fixes.questions) {
      expect(f.id).toBe(`beaver-dw-${f.index}`);
      expect(f.original_sql.length).toBeGreaterThan(0);
      if (f.action !== "keep") expect(f.reason?.length).toBeGreaterThan(0);
      if (f.gold_order) expect(f.order_reason?.length).toBeGreaterThan(0);
      if (f.action === "port" || f.action === "fix")
        expect(f.sql).not.toMatch(
          /`|\bWITH ROLLUP\b|\bSTR_TO_DATE\b|\bIFNULL\b|\bCONCAT\(|\bFORMAT\(/i,
        );
    }
  });
});

// ------------------------------------------------------------------ the full benchmark of phase 3

const tmp = mkdtempSync(join(tmpdir(), "nf-bench-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/** Questions of three databases: 50 of a, 7 of b and 99 of dw, in two datasets. */
const QUESTIONS = [
  ...Array.from({ length: 50 }, (_, i) => ({
    id: `bird-${i}`,
    dataset: "bird",
    db_id: "a",
  })),
  ...Array.from({ length: 7 }, (_, i) => ({
    id: `bird-${50 + i}`,
    dataset: "bird",
    db_id: "b",
  })),
  ...Array.from({ length: 99 }, (_, i) => ({
    id: `beaver-dw-${i}`,
    dataset: "beaver",
    db_id: "dw",
  })),
];

describe("the warm-up split", () => {
  it("lists the warm-up questions without a finished arm C record, so a narrowed warm-up supplies no notes", () => {
    const { warmup } = splitWarmup(QUESTIONS, 1);
    const rec = (id: string, arm: string, stop: string): BenchRecord => ({
      id,
      dataset: "x",
      arm,
      stop,
      correct: false,
    });
    const all = warmup.map((q) => rec(q.id, "C", "answered"));
    expect(unansweredWarmup(warmup, all)).toEqual([]);
    // A --limit 1 warm-up: one question answered.
    expect(unansweredWarmup(warmup, all.slice(0, 1))).toHaveLength(
      warmup.length - 1,
    );
    // A run that ended in a harness or API error, and a record of another arm, do not count.
    const [first, second] = warmup;
    const mixed = [
      ...all.slice(2),
      rec(first!.id, "C", "api_error"),
      rec(second!.id, "B", "answered"),
    ];
    expect(unansweredWarmup(warmup, mixed).map((q) => q.id)).toEqual([
      first!.id,
      second!.id,
    ]);
  });

  it("is the same for the same seed, whatever the input order, and changes with the seed", () => {
    const one = splitWarmup(QUESTIONS, 1).warmup.map((q) => q.id);
    expect(splitWarmup(QUESTIONS, 1).warmup.map((q) => q.id)).toEqual(one);
    expect(
      splitWarmup([...QUESTIONS].reverse(), 1)
        .warmup.map((q) => q.id)
        .sort(),
    ).toEqual([...one].sort());
    expect(splitWarmup(QUESTIONS, 2).warmup.map((q) => q.id)).not.toEqual(one);
  });

  it("keeps the warm-up and the measured questions apart, and together they are every question", () => {
    const { warmup, measure } = splitWarmup(QUESTIONS, 7);
    const w = new Set(warmup.map((q) => q.id));
    expect(measure.some((q) => w.has(q.id))).toBe(false);
    expect(warmup.length + measure.length).toBe(QUESTIONS.length);
  });

  it("sets aside 30% of each database's questions, rounded, and measures the other 70%", () => {
    const { warmup, measure, counts } = splitWarmup(QUESTIONS, 3);
    expect(counts).toEqual({
      a: { usable: 50, warmup: 15, measure: 35 },
      b: { usable: 7, warmup: 2, measure: 5 },
      dw: { usable: 99, warmup: 30, measure: 69 },
    });
    for (const db of ["a", "b", "dw"]) {
      expect(warmup.filter((q) => q.db_id === db)).toHaveLength(
        counts[db]!.warmup,
      );
      expect(measure.filter((q) => q.db_id === db)).toHaveLength(
        counts[db]!.measure,
      );
    }
  });

  it("splits each database on its own, so dropping one leaves the others' splits as they were", () => {
    const all = splitWarmup(QUESTIONS, 5)
      .warmup.filter((q) => q.db_id === "dw")
      .map((q) => q.id);
    const alone = splitWarmup(
      QUESTIONS.filter((q) => q.db_id === "dw"),
      5,
    ).warmup.map((q) => q.id);
    expect(alone).toEqual(all);
  });
});

describe("reuse of the baseline", () => {
  const check = {
    gold_changed: {
      ported: { ids: ["beaver-dw-7"] },
      fixed_previously_usable: { ids: ["beaver-dw-36"] },
    },
  };
  const rec = (
    id: string,
    arm: string,
    extra: Partial<BenchRecord> = {},
  ): BenchRecord => ({
    id,
    dataset: id.startsWith("bird") ? "bird" : "beaver",
    arm,
    stop: "answered",
    correct: false,
    correct_set: false,
    cost_usd: 0.02,
    ...extra,
  });
  const baseline = {
    name: "baseline-2026-12-05",
    model: "claude-sonnet-5-5",
    effort: "medium",
    max_turns: 20,
    results: [
      rec("bird-1", "A", { correct: true, correct_set: true }),
      rec("bird-1", "B", { stop: "harness_error" }),
      rec("bird-1", "nf", { stop: "max_turns" }),
      rec("beaver-dw-36", "A"),
      rec("beaver-dw-113", "nf", { correct: false, correct_set: true }),
      rec("beaver-dw-113", "B", { correct: true, correct_set: true }),
    ],
  };
  const settings = {
    model: "claude-sonnet-5-5",
    effort: "medium",
    max_turns: 20,
  };
  const questions = [
    { id: "bird-1", dataset: "bird", db_id: "x" },
    { id: "beaver-dw-7", dataset: "beaver", db_id: "dw" },
    { id: "beaver-dw-36", dataset: "beaver", db_id: "dw" },
    {
      id: "beaver-dw-113",
      dataset: "beaver",
      db_id: "dw",
      gold_order: "undetermined",
    },
  ];

  it("lists every gold the BEAVER check changed", () => {
    expect([...changedIds(check)].sort()).toEqual([
      "beaver-dw-36",
      "beaver-dw-7",
    ]);
  });

  it("reuses an unchanged question's record, marked, and asks again a changed gold, an error, a missing record and arm C", () => {
    const plan = reusePlan({
      baseline,
      check,
      questions,
      arms: ["A", "B", "nf", "C"],
      settings,
    });
    expect([...plan.keys()].sort()).toEqual([
      "beaver-dw-113|B",
      "beaver-dw-113|nf",
      "bird-1|A",
      "bird-1|nf",
    ]);
    expect(plan.get("bird-1|A")).toMatchObject({
      correct: true,
      reused: "baseline-2026-12-05",
    });
    // The turn limit is the model's own outcome, so that record is reused; a harness error is not.
    expect(plan.get("bird-1|nf")).toMatchObject({
      stop: "max_turns",
      reused: "baseline-2026-12-05",
    });
    expect(plan.has("bird-1|B")).toBe(false);
    // dw-36's gold changed after the baseline, which kept no answer to score against the new gold.
    expect(plan.has("beaver-dw-36|A")).toBe(false);
    expect(freshCounts(questions, ["A", "B", "nf", "C"], plan)).toEqual({
      A: { beaver: 3 },
      B: { bird: 1, beaver: 2 },
      nf: { beaver: 2 },
      C: { bird: 1, beaver: 3 },
    });
  });

  it("scores a gold whose order is undetermined again as sets, and keeps the baseline's verdict beside it", () => {
    const r = reuseRecord(
      rec("beaver-dw-113", "nf", { correct: false, correct_set: true }),
      questions[3]!,
      new Set(),
      "baseline-2026-12-05",
    );
    expect(r).toMatchObject({
      correct: true,
      baseline_correct: false,
      reused: "baseline-2026-12-05",
    });
    const same = reuseRecord(
      rec("beaver-dw-113", "B", { correct: true, correct_set: true }),
      questions[3]!,
      new Set(),
      "baseline-2026-12-05",
    );
    expect(same).not.toHaveProperty("baseline_correct");
  });

  it("refuses to reuse a baseline that ran with other settings", () => {
    expect(() =>
      reusePlan({
        baseline,
        check,
        questions,
        arms: ["A"],
        settings: { ...settings, effort: "high" },
      }),
    ).toThrow(/effort medium/);
  });

  it("reuses the committed baseline only where the BEAVER check left the gold alone", () => {
    const real = JSON.parse(
      readFileSync(
        new URL(
          "../../bench/results/baseline-2026-12-05.json",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    const realCheck = JSON.parse(
      readFileSync(
        new URL(
          "../../bench/results/beaver-check-2026-12-05.json",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    const changed = changedIds(realCheck);
    expect(changed.size).toBe(37);
    const qs = [...new Set(real.results.map((r: BenchRecord) => r.id))].map(
      (id) => ({ id: id as string, dataset: "x", db_id: "x" }),
    );
    const plan = reusePlan({
      baseline: real,
      check: realCheck,
      questions: qs,
      arms: ["A", "B", "nf"],
      settings,
    });
    expect(plan.size).toBeGreaterThan(1500);
    for (const key of plan.keys())
      expect(changed.has(key.split("|")[0]!)).toBe(false);
  });
});

describe("the notes policy", () => {
  const col = (name: string, position: number): CatalogColumn => ({
    schema: "public",
    table: "orders",
    name,
    position,
    type: "integer",
    nativeType: "integer",
    scale: null,
    nullable: false,
    default: null,
    primaryKey: position === 1,
  });
  const columns = [col("id", 1), col("status", 2)];
  const connect = async () => ({
    columns: async (t: string) => (t === "public.orders" ? columns : []),
    close: async () => {},
  });
  const note = (extra: Partial<Note>) => ({
    id: "note_1",
    run: "run_a",
    status: "proposed",
    evidence: ["q1"],
    ...extra,
  });
  /** A fake source whose catalog knows one table, orders. */
  const source = () => {
    const a = fakeAdapter("db", [
      { match: /SELECT status/, rows: [{ status: "open" }] },
    ]);
    Object.assign(a.catalog, {
      columns: async (t: string) =>
        t === "orders" || t === "public.orders" ? columns : [],
    });
    return a;
  };

  it("accepts a proposed note whose evidence refs are entries of the run that proposed it", () => {
    const runs = new Map([["run_a", new Set(["q1", "q2"])]]);
    expect(policyDecision(note({ evidence: ["q1", "q2"] }), runs)).toEqual({
      accept: true,
    });
    expect(policyDecision(note({ evidence: ["q3"] }), runs)).toMatchObject({
      accept: false,
      reason: expect.stringMatching(/q3/),
    });
    expect(policyDecision(note({ evidence: [] }), runs).accept).toBe(false);
    expect(policyDecision(note({ run: "run_b" }), runs).accept).toBe(false);
    expect(policyDecision(note({ status: "rejected" }), runs).accept).toBe(
      false,
    );
  });

  it("turns arm C's warm-up proposals into notes accepted by bench-policy, which arm C's measured runs are served", async () => {
    const dir = join(tmp, "policy");
    // A warm-up run of arm C proposes two notes through the runtime and the database's notes folder.
    const arm = await createArm("C", {
      database: "db",
      notesDir: dir,
      propose: true,
      runtime: { run, connectPostgres: async () => source() },
    });
    expect(arm.system).toMatch(/propose at least one field note/);
    const proposed = await arm.handle("run_script", {
      script: `export const meta = { name: "t", description: "t" };
export default async () => {
  const rows = await sql\`SELECT status FROM orders GROUP BY status\`;
  const a = await notes.propose({ table: "orders", text: "status is open or shipped", evidence: [rows.ref] });
  const b = await notes.propose({ table: "orders", column: "status", text: "open means unpaid", evidence: [rows.ref] });
  return [[a.id], [b.id]];
}`,
    });
    expect(proposed.isError, proposed.text).toBeFalsy();
    expect(arm.proposals).toHaveLength(1);
    expect(arm.proposals[0]).toMatchObject({ refs: ["q1"] });
    const [idA, idB] = (JSON.parse(proposed.text!).result as [string][]).map(
      (r) => r[0],
    ) as [string, string];
    // A note that a run outside the warm-up's records left in the folder: the policy does not count or accept it.
    const stray0 = opts(
      `export default async () => { const r = await sql\`SELECT status FROM orders\`; return (await notes.propose({ table: "orders", text: "from elsewhere", evidence: [r.ref] })).id; }`,
      source(),
      { notesDir: dir },
    );
    // The run writes it as proposed, as the benchmark's runs do.
    const other = await run({
      ...stray0,
      sources: { db: { ...stray0.sources.db!, notesAccept: "manual" } },
    });
    const stray = other.envelope.result as string;
    // A note whose evidence names a ref the run's envelope does not hold is declined.
    const b = readNotes(dir, "db").notes.find((f) => f.note.id === idB)!;
    writeFileSync(
      b.path,
      JSON.stringify({ ...b.note, evidence: ["q9"] }, null, 2),
    );
    const records: BenchRecord[] = [
      {
        id: "q-1",
        dataset: "bird",
        arm: "C",
        stop: "answered",
        correct: false,
        proposals: arm.proposals,
      },
    ];

    const out = await applyPolicy({
      dir,
      source: "db",
      records,
      notes: { readNotes, acceptNote },
      connect,
    });
    expect(out).toMatchObject({
      proposed: 2,
      accepted: 1,
      declined: [{ id: idB, reason: expect.stringMatching(/q9/) }],
    });
    const byId = new Map(
      readNotes(dir, "db").notes.map((f) => [f.note.id, f.note]),
    );
    expect(byId.get(idA)).toMatchObject({
      status: "accepted",
      accepted_by: POLICY_BY,
    });
    expect(byId.get(idB)!.status).toBe("proposed");
    expect(byId.get(stray)!.status).toBe("proposed");
    // Run again, as after --resume: the accepted note still counts, and nothing changes.
    expect(
      await applyPolicy({
        dir,
        source: "db",
        records,
        notes: { readNotes, acceptNote },
        connect,
      }),
    ).toMatchObject({ proposed: 2, accepted: 1 });

    // In the measure phase arm C is not asked for notes, and its runs are served the accepted one only.
    const measured = await createArm("C", {
      database: "db",
      notesDir: dir,
      runtime: { run, connectPostgres: async () => source() },
    });
    expect(measured.system).toMatch(/catalog\.search/);
    expect(measured.system).not.toMatch(/propose at least one field note/);
    const read = await measured.handle("run_script", {
      script: `export const meta = { name: "t", description: "t" };\nexport default async () => (await catalog.notes("orders")).map((n) => [n.text, n.accepted_by]);`,
    });
    expect(JSON.parse(read.text!).result).toEqual([
      ["status is open or shipped", POLICY_BY],
    ]);
  });
});

describe("arm C and the nf arm", () => {
  it("shows the nf arm the baseline's script API, and arm C the full benchmark's, with the same tools", async () => {
    const runtime = { run, connectPostgres: async () => fakeAdapter("db", []) };
    const nf = await createArm("nf", { database: "db", runtime });
    const c = await createArm("C", {
      database: "db",
      notesDir: join(tmp, "c"),
      runtime,
    });
    // Arm C keeps spec/script.d.ts as the full benchmark saw it, so later comments in the contract do not change its prompt.
    const today = readFileSync(
      new URL("../../bench/lib/script-api-full.d.ts", import.meta.url),
      "utf8",
    );
    const then = readFileSync(
      new URL("../../bench/lib/script-api-baseline.d.ts", import.meta.url),
      "utf8",
    );
    expect(nf.system).toContain(then);
    expect(nf.system).not.toContain("declare const local");
    expect(c.system).toContain(today);
    expect(c.tools.map((t) => t.name)).toEqual(nf.tools.map((t) => t.name));
  });

  it("refuses arm C without a notes folder", async () => {
    await expect(
      createArm("C", {
        database: "db",
        runtime: { run, connectPostgres: async () => fakeAdapter("db", []) },
      }),
    ).rejects.toThrow(/notes folder/);
  });

  it("does not count a workspace statement or a catalog search as a statement sent to the database", () => {
    const s = { statements: 0, refused: 0, errors: 0, toolCalls: 0 };
    countEvidence(s, {
      evidence: [
        { kind: "sql", source: "db" },
        { kind: "sql", source: "local" },
        { kind: "load", source: "local" },
        {
          kind: "catalog",
          source: "db",
          statement: 'catalog.search("building")',
        },
      ],
    });
    expect(s.statements).toBe(1);
  });

  it("counts a profile's statements per column, and not the catalog entry of the profile as a whole", () => {
    // The shape of a catalog.profile envelope on a two-column table: one catalog entry, then one sql entry per column.
    const s = { statements: 0, refused: 0, errors: 0, toolCalls: 0 };
    countEvidence(s, {
      evidence: [
        {
          kind: "catalog",
          source: "db",
          statement: 'catalog.profile("public.regions")',
        },
        { kind: "sql", source: "db", statement: "SELECT ... regions.id" },
        { kind: "sql", source: "db", statement: "SELECT ... regions.name" },
      ],
    });
    expect(s.statements).toBe(2);
  });

  it("finds the catalog calls a build lacks, and fails loudly when the probe itself fails", async () => {
    const answering = (result: unknown) => ({
      run: async () => ({ envelope: { ok: true, result } }),
      connectPostgres: async () => fakeAdapter("db", []),
    });
    expect(
      await missingCatalogCalls("db", {
        runtime: answering({
          search: "function",
          sample: "function",
          profile: "function",
        }),
      }),
    ).toEqual([]);
    expect(
      await missingCatalogCalls("db", {
        runtime: answering({
          search: "function",
          sample: "undefined",
          profile: "undefined",
        }),
      }),
    ).toEqual(["sample", "profile"]);
    const failing = {
      run: async () => ({
        envelope: { ok: false, error: { code: "CONNECT", message: "refused" } },
      }),
      connectPostgres: async () => fakeAdapter("db", []),
    };
    await expect(
      missingCatalogCalls("db", { runtime: failing }),
    ).rejects.toThrow(/probe .* failed on db: CONNECT: refused/);
  });

  it("probes the runtime with a script it runs, and finds the calls that spec/script.d.ts, which arm C is shown, declares", async () => {
    const missing = await missingCatalogCalls("db", {
      runtime: { run, connectPostgres: async () => fakeAdapter("db", []) },
    });
    const spec = readFileSync(
      new URL("../../spec/script.d.ts", import.meta.url),
      "utf8",
    );
    const declared = C_CALLS.filter((n) =>
      new RegExp(`^\\s*${n}(<[^>]*>)?\\(`, "m").test(spec),
    );
    expect(C_CALLS.filter((n) => !missing.includes(n))).toEqual(declared);
  });
});

describe("the kill criterion", () => {
  it("computes the exact one-sided binomial tail", () => {
    expect(binomialUpperTail(5, 5)).toBe(1 / 32);
    expect(binomialUpperTail(4, 4)).toBe(1 / 16);
    expect(binomialUpperTail(3, 3)).toBe(1 / 8);
    expect(binomialUpperTail(9, 7)).toBeCloseTo(46 / 512, 15);
    expect(binomialUpperTail(10, 5)).toBeCloseTo(638 / 1024, 15);
    expect(binomialUpperTail(0, 0)).toBe(1);
    expect(binomialUpperTail(4, 0)).toBe(1);
    expect(binomialUpperTail(4, 5)).toBe(0);
    // P(X >= 60) for 100 fair coins is 0.0284439668204904...
    expect(binomialUpperTail(100, 60)).toBeCloseTo(0.02844396682049, 12);
  });

  /** Paired records on one dataset: both arms right, only C, only B, and neither. */
  function pairs(
    both: number,
    cOnly: number,
    bOnly: number,
    neither: number,
    dataset = "beaver",
  ): BenchRecord[] {
    const out: BenchRecord[] = [];
    let i = 0;
    const add = (c: boolean, b: boolean) => {
      const id = `${dataset}-${i++}`;
      out.push(
        { id, dataset, arm: "C", stop: "answered", correct: c },
        { id, dataset, arm: "B", stop: "answered", correct: b },
        { id, dataset, arm: "A", stop: "answered", correct: true },
      );
    };
    for (let k = 0; k < both; k++) add(true, true);
    for (let k = 0; k < cOnly; k++) add(true, false);
    for (let k = 0; k < bOnly; k++) add(false, true);
    for (let k = 0; k < neither; k++) add(false, false);
    return out;
  }

  it("says C beats B only when C has more correct answers and p <= 0.10", () => {
    expect(killCriterion(pairs(3, 5, 0, 60), "beaver")).toMatchObject({
      pairs: 68,
      c_correct: 8,
      b_correct: 3,
      c_only: 5,
      b_only: 0,
      p: 1 / 32,
      c_beats_b: true,
    });
    expect(killCriterion(pairs(3, 4, 0, 60), "beaver")).toMatchObject({
      p: 1 / 16,
      c_beats_b: true,
    });
    expect(killCriterion(pairs(3, 3, 0, 60), "beaver")).toMatchObject({
      p: 1 / 8,
      c_beats_b: false,
    });
    const k = killCriterion(pairs(1, 7, 2, 59), "beaver");
    expect(k.p).toBeCloseTo(46 / 512, 15);
    expect(k.c_beats_b).toBe(true);
    expect(killCriterion(pairs(5, 2, 2, 60), "beaver")).toMatchObject({
      c_correct: 7,
      b_correct: 7,
      c_beats_b: false,
    });
    expect(killCriterion(pairs(5, 0, 0, 60), "beaver")).toMatchObject({
      p: 1,
      c_beats_b: false,
    });
    expect(killSentence(killCriterion(pairs(3, 5, 0, 60), "beaver"))).toMatch(
      /C beats B\.$/,
    );
    expect(killSentence(killCriterion(pairs(3, 3, 0, 60), "beaver"))).toMatch(
      /C does not beat B/,
    );
  });

  it("gives no verdict when fewer questions are paired than the phase measures", () => {
    const partial = killCriterion(pairs(3, 5, 0, 60), "beaver", {
      measured: 69,
    });
    expect(partial).toMatchObject({
      pairs: 68,
      measured: 69,
      complete: false,
      p: 1 / 32,
      c_beats_b: false,
    });
    expect(killSentence(partial)).toMatch(
      /Partial: only 68 of the 69 measured questions are paired/,
    );
    expect(
      killCriterion(pairs(3, 5, 0, 61), "beaver", { measured: 69 }),
    ).toMatchObject({ complete: true, c_beats_b: true });
  });

  it("pairs only the questions both arms answered without a harness error, on the dataset asked", () => {
    const rs = [...pairs(0, 5, 0, 0), ...pairs(0, 0, 9, 0, "bird")];
    rs.push({
      id: "beaver-x",
      dataset: "beaver",
      arm: "C",
      stop: "answered",
      correct: true,
    });
    rs.push(
      {
        id: "beaver-y",
        dataset: "beaver",
        arm: "C",
        stop: "harness_error",
        correct: false,
      },
      {
        id: "beaver-y",
        dataset: "beaver",
        arm: "B",
        stop: "answered",
        correct: true,
      },
    );
    expect(killCriterion(rs, "beaver")).toMatchObject({
      pairs: 5,
      excluded: 2,
      c_only: 5,
      b_only: 0,
      c_beats_b: true,
    });
    expect(killCriterion(rs, "bird")).toMatchObject({
      pairs: 9,
      c_only: 0,
      b_only: 9,
      p: 1,
      c_beats_b: false,
    });
  });
});

describe("comparing a rerun with the original", () => {
  /** A record of one question and arm; correct_set follows correct unless given. */
  const rec = (
    id: string,
    arm: string,
    correct: boolean,
    extra: Record<string, unknown> = {},
  ) => ({
    id,
    dataset: id.startsWith("bird") ? "bird" : "beaver",
    arm,
    stop: "answered",
    correct,
    correct_set: correct,
    ...extra,
  });
  const original = {
    name: "full-x-measure",
    mode: "run",
    phase: "measure",
    model: "claude-sonnet-5-5",
    effort: "medium",
    max_turns: 20,
    seed: 1,
    results: [
      rec("bird-1", "A", true),
      rec("bird-2", "A", false, { correct_set: true }),
      rec("bird-3", "A", true, { reused: "baseline-2026-12-05" }),
      rec("beaver-dw-0", "A", true),
      rec("beaver-dw-1", "A", false, { stop: "harness_error" }),
      rec("bird-1", "C", true),
      rec("beaver-dw-0", "C", false),
    ],
    kill_criterion: {
      bird: { complete: true, c_beats_b: false, p: 0.5 },
      beaver: { complete: true, c_beats_b: true, p: 0.031 },
    },
  };
  const rerun = {
    name: "rerun-x-measure",
    mode: "run",
    phase: "measure",
    model: "claude-sonnet-5-5",
    effort: "medium",
    max_turns: 20,
    seed: 1,
    harness: { commit: "abc", modified: false, package_version: "0.1.0" },
    results: [
      rec("bird-1", "A", true),
      rec("bird-2", "A", true),
      rec("bird-4", "A", false),
      rec("beaver-dw-0", "A", false),
      rec("beaver-dw-1", "A", true),
    ],
    kill_criterion: { beaver: { complete: false, c_beats_b: false, p: 0.2 } },
  };

  it("scores each arm on the questions both files answered, and counts the others apart", () => {
    const cmp = compareResults(original, rerun);
    const row = (arm: string, dataset: string) =>
      cmp.rows.find((r) => r.arm === arm && r.dataset === dataset);
    expect(row("A", "all")).toMatchObject({
      questions: 3,
      only_first: 1,
      only_second: 1,
      errors: 1,
      first: { accuracy: 2 / 3, accuracy_set: 1, reused: 0 },
      second: { accuracy: 2 / 3, accuracy_set: 2 / 3 },
    });
    expect(row("A", "all")?.diff).toBe(0);
    expect(row("A", "all")?.diff_set).toBeCloseTo(-1 / 3, 12);
    expect(row("A", "bird")).toMatchObject({
      questions: 2,
      only_first: 1,
      only_second: 1,
      errors: 0,
      first: { accuracy: 0.5 },
      second: { accuracy: 1 },
      diff: 0.5,
    });
    expect(row("A", "beaver")).toMatchObject({
      questions: 1,
      errors: 1,
      first: { accuracy: 1 },
      second: { accuracy: 0 },
      diff: -1,
    });
    // An arm that only one file asked has no question in common, so it has no accuracy and no difference.
    expect(row("C", "all")).toMatchObject({
      questions: 0,
      only_first: 2,
      only_second: 0,
      first: { accuracy: null },
      diff: null,
    });
  });

  it("counts the reused records among the questions compared", () => {
    const withReuse = {
      ...rerun,
      results: [
        ...rerun.results.filter((r) => r.id !== "bird-1"),
        rec("bird-1", "A", true, { reused: "baseline-2026-12-05" }),
      ],
    };
    expect(
      compareResults(original, withReuse).rows.find(
        (r) => r.arm === "A" && r.dataset === "all",
      )?.second.reused,
    ).toBe(1);
  });

  it("says whether the kill-criterion verdicts agree, and never compares a missing or partial verdict", () => {
    expect(verdict(undefined)).toBe(null);
    expect(verdict({ complete: false, c_beats_b: false })).toBe("partial");
    expect(verdict({ complete: true, c_beats_b: true })).toBe("C beats B");
    expect(verdict({ complete: true, c_beats_b: false })).toBe(
      "C does not beat B",
    );
    const cmp = compareResults(original, rerun);
    expect(cmp.kill).toEqual([
      {
        dataset: "beaver",
        first: "C beats B",
        second: "partial",
        p_first: 0.031,
        p_second: 0.2,
        agrees: null,
      },
      {
        dataset: "bird",
        first: "C does not beat B",
        second: null,
        p_first: 0.5,
        p_second: null,
        agrees: null,
      },
    ]);
    const same = compareResults(original, {
      ...rerun,
      kill_criterion: { beaver: { complete: true, c_beats_b: true, p: 0.08 } },
    });
    expect(same.kill[0]).toMatchObject({ dataset: "beaver", agrees: true });
    const differ = compareResults(original, {
      ...rerun,
      kill_criterion: { beaver: { complete: true, c_beats_b: false, p: 0.4 } },
    });
    expect(differ.kill[0]).toMatchObject({ dataset: "beaver", agrees: false });
    // Two runs that --max-spend stopped reached no decision, so their verdicts neither agree nor disagree.
    const stopped = (p: number) => ({
      results: [],
      kill_criterion: { beaver: { complete: false, c_beats_b: false, p } },
    });
    const bothPartial = compareResults(stopped(0.4), stopped(0.9));
    expect(bothPartial.kill[0]).toMatchObject({
      first: "partial",
      second: "partial",
      agrees: null,
    });
    expect(formatComparison(bothPartial)).toMatch(
      /beaver: first partial \(p = 0\.400\); second partial \(p = 0\.900\); cannot compare, because a partial run gives no verdict\./,
    );
    expect(compareResults({ results: [] }, { results: [] }).kill).toEqual([]);
  });

  it("shows the settings side by side and marks what differs or is not recorded", () => {
    const cmp = compareResults(original, rerun);
    const s = (key: string) => cmp.settings.find((x) => x.key === key);
    expect(s("model")).toMatchObject({
      first: "claude-sonnet-5-5",
      second: "claude-sonnet-5-5",
      same: true,
    });
    expect(s("seed")).toMatchObject({ first: 1, second: 1, same: true });
    expect(s("mode")).toMatchObject({
      first: "run, phase measure",
      same: true,
    });
    expect(s("harness commit")).toMatchObject({
      first: null,
      second: "abc",
      same: false,
    });
    const text = formatComparison(cmp, ["original", "rerun"]);
    expect(text).toMatch(/\*\s+harness commit\s+not recorded\s+abc/);
    expect(text).toMatch(
      /beaver: original C beats B \(p = 0\.0310\); rerun partial \(p = 0\.200\); cannot compare, because a partial run gives no verdict\./,
    );
    expect(text).toMatch(
      /bird: original C does not beat B \(p = 0\.500\); rerun not recorded; cannot compare/,
    );
    expect(text).toMatch(
      /^A\s+bird\s+2\s+1\s+1\s+0\s+50\.0%\s+100\.0%\s+\+50\.0/m,
    );
  });

  it("refuses a file that holds no results", () => {
    expect(() => compareResults(original, { name: "beaver-check" })).toThrow(
      /second file has no results/,
    );
  });

  it("runs as a script on two results files, and stops with a usage line when given one", () => {
    const script = fileURLToPath(
      new URL("../../bench/compare.mjs", import.meta.url),
    );
    const a = join(tmp, "original.json");
    const b = join(tmp, "rerun.json");
    writeFileSync(a, JSON.stringify(original));
    writeFileSync(b, JSON.stringify(rerun));
    const ok = spawnSync(process.execPath, [script, a, b], {
      encoding: "utf8",
    });
    expect(ok.status).toBe(0);
    expect(ok.stdout).toMatch(/^original: .*original\.json \(full-x-measure\)/);
    expect(ok.stdout).toMatch(
      /cannot compare, because a partial run gives no verdict/,
    );
    const bad = spawnSync(process.execPath, [script, a], { encoding: "utf8" });
    expect(bad.status).toBe(2);
    expect(bad.stderr).toMatch(/^usage: node bench\/compare\.mjs/);
  });
});

describe("the harness version in a results file", () => {
  it("names the commit and whether a tracked file differed from it, and only the package version outside a checkout", () => {
    const here = harnessVersion(
      fileURLToPath(new URL("../..", import.meta.url)),
    );
    expect(here.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(typeof here.modified).toBe("boolean");
    expect(here.package_version).toBe(
      JSON.parse(
        readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
      ).version,
    );
    const outside = mkdtempSync(join(tmpdir(), "nf-bench-nocheckout-"));
    try {
      writeFileSync(
        join(outside, "package.json"),
        JSON.stringify({ version: "9.9.9" }),
      );
      expect(harnessVersion(outside)).toEqual({
        commit: null,
        modified: null,
        package_version: "9.9.9",
      });
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
