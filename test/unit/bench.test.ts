// The benchmark's scorer: execution match between a model's answer and the gold SQL's rows. No network.
import { describe, expect, it } from "vitest";
import { hasTopLevelOrderBy, normalizeValue, sameRows, score } from "../../bench/lib/score.mjs";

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

  it("matches an answer typed by the model against the server's text", () => {
    expect(score([["Central", 1463915.1]], [["Central", "1463915.10"]], "SELECT region, sum(total) FROM o GROUP BY 1").correct).toBe(true);
  });
});
