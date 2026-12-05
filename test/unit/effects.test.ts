import { describe, expect, it } from "vitest";
import { classifyEffects, namedView, type FunctionRow, type ViewRow } from "../../src/adapters/postgres/effects.js";

const fn = (name: string, body: string, more: Partial<FunctionRow> = {}): FunctionRow => ({ schema: "public", name, language: "sql", trusted: true, body, extension: false, executable: true, ...more });
const view = (name: string, definition: string, selectable = true): ViewRow => ({ schema: "public", name, definition, selectable });
const LISTED = ["dblink_exec", "pg_advisory_lock", "pg_try_advisory_lock"];

describe("classifyEffects", () => {
  it("marks a function whose body calls a listed routine, in any letter case", () => {
    const out = classifyEffects([fn("log_visit", "BEGIN PERFORM DBLINK_EXEC('x', 'y'); END", { language: "plpgsql" })], [], LISTED);
    expect(out.functions).toEqual([{ schema: "public", name: "log_visit", why: "its body calls dblink_exec" }]);
  });

  it("marks a function that calls a marked function, until nothing changes", () => {
    const out = classifyEffects([fn("c", "SELECT b(1)"), fn("b", "SELECT a(1)"), fn("a", "SELECT pg_try_advisory_lock(1)")], [], LISTED);
    expect(out.functions.map((f) => f.name).sort()).toEqual(["a", "b", "c"]);
  });

  it("marks dynamic SQL, untrusted languages and C outside an extension, and leaves pure functions alone", () => {
    const out = classifyEffects(
      [
        fn("dyn", "BEGIN EXECUTE q; END", { language: "plpgsql" }),
        fn("py", "import os", { language: "plpython3u", trusted: false }),
        fn("native", "my_symbol", { language: "c", trusted: false }),
        fn("ext_native", "dblink_build_sql_insert", { language: "c", trusted: false, extension: true }),
        fn("pure", "SELECT x * 2"),
      ],
      [],
      LISTED,
    );
    expect(Object.fromEntries(out.functions.map((f) => [f.name, f.why]))).toEqual({
      dyn: "it runs dynamic SQL with EXECUTE",
      py: "it is written in the untrusted language plpython3u",
      native: "it is a C function that belongs to no extension",
    });
  });

  it("reports only what the reading identity may use", () => {
    const out = classifyEffects([fn("hidden", "SELECT pg_advisory_lock(1)", { executable: false }), fn("open", "SELECT hidden()")], [view("v", "SELECT hidden() AS x", false)], LISTED);
    expect(out.functions.map((f) => f.name)).toEqual(["open"]);
    expect(out.views).toEqual([]);
  });

  it("marks a view that calls a listed routine or a marked function, and a view that reads a marked view", () => {
    const out = classifyEffects([fn("hold", "SELECT pg_try_advisory_lock(1)")], [view("a", " SELECT id, pg_try_advisory_lock(7) AS l FROM regions;"), view("b", " SELECT hold() AS h;"), view("c", " SELECT * FROM a;"), view("d", " SELECT id FROM regions;")], LISTED);
    expect(out.views.map((v) => v.name).sort()).toEqual(["a", "b", "c"]);
  });
});

describe("namedView", () => {
  const views = [{ schema: "public", name: "region_lock" }, { schema: "public", name: "Mixed Case" }];
  it("finds a view's name as a word, quoted or not, and not inside another word", () => {
    expect(namedView("SELECT * FROM region_lock", views)?.name).toBe("region_lock");
    expect(namedView('SELECT * FROM public."REGION_LOCK"', views)?.name).toBe("region_lock");
    expect(namedView("SELECT * FROM region_locks", views)).toBeNull();
    expect(namedView('SELECT * FROM "Mixed Case"', views)?.name).toBe("Mixed Case");
  });
});
