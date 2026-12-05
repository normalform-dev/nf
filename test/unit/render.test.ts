// How sql.id is written for each engine, and why the canonical form (the journal key) of two
// different statements is never the same.
import { describe, expect, it } from "vitest";
import type { DialectCard } from "../../spec/adapter.js";
import { render } from "../../src/runtime/render.js";
import { fakeAdapter } from "./fake.js";

const pg = fakeAdapter("pg", []);
const withIdentifiers = (identifiers: DialectCard["identifiers"]) => ({
  ...pg,
  card: { ...pg.card, identifiers },
});
const id = (...names: string[]) => ({ f: "id", args: names });

describe("sql.id", () => {
  it("quotes a keyword, so it stays a name", () => {
    expect(render(pg, ["SELECT ", id("user"), " FROM t"]).text).toBe(
      'SELECT "user" FROM t',
    );
    expect(render(pg, ["SELECT ", id("order"), " FROM t"]).text).toBe(
      'SELECT "order" FROM t',
    );
  });
  it("folds a plain name the way the engine folds it bare", () => {
    expect(render(pg, [id("Order")]).text).toBe('"order"');
    expect(
      render(withIdentifiers({ quote: '"', unquotedFold: "upper" }), [
        id("o", "Order_Date"),
      ]).text,
    ).toBe('"O"."ORDER_DATE"');
    expect(
      render(withIdentifiers({ quote: "`", unquotedFold: "none" }), [
        id("Order"),
      ]).text,
    ).toBe("`Order`");
  });
  it("quotes a name that is not plain as given, doubling the closing quote", () => {
    expect(render(pg, [id("Order Date")]).text).toBe('"Order Date"');
    expect(
      render(withIdentifiers({ quote: "[", unquotedFold: "none" }), [
        id("a]b", "c"),
      ]).text,
    ).toBe("[a]]b].[c]");
    expect(
      render(withIdentifiers({ quote: "`", unquotedFold: "lower" }), [
        id("a`b"),
      ]).text,
    ).toBe("`a``b`");
  });
  it("refuses a name that is not a string, even with no engine", () => {
    expect(() => render(null, [{ f: "id", args: [1] }])).toThrow(/not a name/);
    expect(() => render(null, [{ f: "id", args: [] }])).toThrow(
      /at least one name/,
    );
  });
});

describe("the canonical form", () => {
  const can = (parts: unknown[]) => render(pg, parts).canonical;

  it("does not depend on the engine", () => {
    const parts = [
      "SELECT ",
      id("Order"),
      " FROM t WHERE a = '?' AND b = ",
      { p: 1 },
      " ",
      { f: "limit", args: [5] },
    ];
    expect(render(null, parts).canonical).toBe(can(parts));
    expect(
      render(withIdentifiers({ quote: "[", unquotedFold: "upper" }), parts)
        .canonical,
    ).toBe(can(parts));
  });
  it("writes the names of sql.id as a JSON array", () => {
    expect(can([id("t.v")])).toBe('{id ["t.v"]}');
    expect(can([id("t", "v")])).toBe('{id ["t","v"]}');
  });
  it("tells text from a fragment", () => {
    expect(can(["{limit 5}"])).not.toBe(can([{ f: "limit", args: [5] }]));
    expect(can(['{id ["t"]}'])).not.toBe(can([id("t")]));
    expect(can([{ f: "bucket", args: ["month", ["x} {y"]] }])).toBe(
      "{bucket month x\\} \\{y}",
    );
    expect(can([{ f: "decimal", args: [["x 3"], 2] }])).toBe("{decimal x 3 2}");
  });
  it("tells a literal ? from a parameter", () => {
    const a = render(pg, ["a ? b = ", { p: 1 }]);
    const b = render(pg, ["a ", { p: 1 }, " b = ?"]);
    expect(a.text).not.toBe(b.text);
    expect([a.canonical, a.params]).not.toEqual([b.canonical, b.params]);
    expect(a.canonical).toBe("a \\? b = ?");
  });
  it("escapes a backslash, so text that ends in one cannot pass for an escaped ?", () => {
    // Without the backslash escaped, both would read a\?b\? with the parameter 1.
    const a = render(pg, ["a\\", { p: 1 }, "b?"]);
    const b = render(pg, ["a?b\\", { p: 1 }]);
    expect(a.canonical).toBe("a\\\\?b\\?");
    expect(b.canonical).toBe("a\\?b\\\\?");
  });
});
