import { describe, expect, it } from "vitest";
import {
  classifyEffects,
  type Effects,
  type FunctionRow,
  statementActsOutside,
  type ViewRow,
} from "../../src/adapters/postgres/effects.js";
import { lex } from "../../src/runtime/lexer.js";

const fn = (
  name: string,
  body: string,
  more: Partial<FunctionRow> = {},
): FunctionRow => ({
  schema: "public",
  name,
  language: "sql",
  trusted: true,
  body,
  extension: false,
  executable: true,
  minArgs: 1,
  maxArgs: 1,
  ...more,
});
const view = (
  name: string,
  definition: string,
  selectable = true,
): ViewRow => ({ schema: "public", name, definition, selectable });
const LISTED = ["dblink_exec", "pg_advisory_lock", "pg_try_advisory_lock"];

describe("classifyEffects", () => {
  it("marks a function whose body calls a listed routine, in any letter case", () => {
    const out = classifyEffects(
      [
        fn("log_visit", "BEGIN PERFORM DBLINK_EXEC('x', 'y'); END", {
          language: "plpgsql",
        }),
      ],
      [],
      LISTED,
    );
    expect(out.functions).toEqual([
      {
        schema: "public",
        name: "log_visit",
        why: "its body calls dblink_exec",
        oneArgument: true,
      },
    ]);
  });

  it("marks a function that calls a marked function, until nothing changes", () => {
    const out = classifyEffects(
      [
        fn("c", "SELECT b(1)"),
        fn("b", "SELECT a(1)"),
        fn("a", "SELECT pg_try_advisory_lock(1)"),
      ],
      [],
      LISTED,
    );
    expect(out.functions.map((f) => f.name).sort()).toEqual(["a", "b", "c"]);
  });

  it("marks dynamic SQL, untrusted languages and C outside an extension, and leaves pure functions alone", () => {
    const out = classifyEffects(
      [
        fn("dyn", "BEGIN EXECUTE q; END", { language: "plpgsql" }),
        fn("py", "import os", { language: "plpython3u", trusted: false }),
        fn("native", "my_symbol", { language: "c", trusted: false }),
        fn("ext_native", "dblink_build_sql_insert", {
          language: "c",
          trusted: false,
          extension: true,
        }),
        fn("pure", "SELECT x * 2"),
      ],
      [],
      LISTED,
    );
    expect(
      Object.fromEntries(out.functions.map((f) => [f.name, f.why])),
    ).toEqual({
      dyn: "it runs dynamic SQL with EXECUTE",
      py: "it is written in the untrusted language plpython3u",
      native: "it is a C function that belongs to no extension",
    });
  });

  it("reports only what the reading identity may use", () => {
    const out = classifyEffects(
      [
        fn("hidden", "SELECT pg_advisory_lock(1)", { executable: false }),
        fn("open", "SELECT hidden()"),
      ],
      [view("v", "SELECT hidden() AS x", false)],
      LISTED,
    );
    expect(out.functions.map((f) => f.name)).toEqual(["open"]);
    expect(out.views).toEqual([]);
  });

  it("marks a view that calls a listed routine or a marked function, and a view that reads a marked view", () => {
    const out = classifyEffects(
      [fn("hold", "SELECT pg_try_advisory_lock(1)")],
      [
        view("a", " SELECT id, pg_try_advisory_lock(7) AS l FROM regions;"),
        view("b", " SELECT hold() AS h;"),
        view("c", " SELECT * FROM a;"),
        view("d", " SELECT id FROM regions;"),
      ],
      LISTED,
    );
    expect(out.views.map((v) => v.name).sort()).toEqual(["a", "b", "c"]);
  });
});

describe("classifyEffects across functions and views", () => {
  it("marks a function that reads a marked view, and a view that calls that function", () => {
    const out = classifyEffects(
      [fn("count_locks", "SELECT count(*) FROM region_lock")],
      [
        view("region_lock", " SELECT pg_try_advisory_lock(1) AS l;"),
        view("again", " SELECT count_locks() AS n;"),
      ],
      LISTED,
    );
    expect(out.functions).toEqual([
      {
        schema: "public",
        name: "count_locks",
        why: "its body reads public.region_lock, which acts outside the transaction",
        oneArgument: true,
      },
    ]);
    expect(out.views.map((v) => v.name).sort()).toEqual([
      "again",
      "region_lock",
    ]);
  });
});

describe("statementActsOutside", () => {
  const effects: Effects = {
    functions: [
      { schema: "public", name: "hold_lock", why: "w", oneArgument: true },
      { schema: "public", name: "quantity", why: "w", oneArgument: false },
    ],
    views: [
      { schema: "public", name: "region_lock", why: "w" },
      { schema: "public", name: "Mixed Case", why: "w" },
    ],
  };
  const hit = (text: string, cut = (n: string) => n) =>
    statementActsOutside(
      lex(text, { quote: '"', dollarQuotes: true }),
      effects,
      cut,
    )?.name ?? null;

  it("finds a view's name as PostgreSQL resolves it: folded, quoted exactly, or written as U&", () => {
    expect(hit("SELECT * FROM REGION_LOCK")).toBe("region_lock");
    expect(hit('SELECT * FROM public."region_lock"')).toBe("region_lock");
    expect(hit('SELECT * FROM U&"region\\005flock"')).toBe("region_lock");
    expect(hit('SELECT * FROM "Mixed Case"')).toBe("Mixed Case");
    expect(hit('SELECT * FROM "REGION_LOCK"')).toBeNull();
    expect(hit("SELECT * FROM region_locks")).toBeNull();
    expect(hit("SELECT 'region_lock' AS s -- region_lock")).toBeNull();
  });

  it("finds a name cut to the server's identifier length", () => {
    expect(
      hit("SELECT * FROM region_lock_and_more", (n) => n.slice(0, 11)),
    ).toBe("region_lock");
  });

  it("finds a function before a parenthesis, and after a dot only when a call can pass one argument", () => {
    expect(hit("SELECT hold_lock(1)")).toBe("hold_lock");
    expect(hit("SELECT (42::bigint).hold_lock")).toBe("hold_lock");
    expect(hit("SELECT quantity ('SELECT 1', 2)")).toBe("quantity");
    expect(hit("SELECT ol.quantity FROM order_lines ol")).toBeNull();
    expect(hit("SELECT hold_lock FROM t")).toBeNull();
  });
});
