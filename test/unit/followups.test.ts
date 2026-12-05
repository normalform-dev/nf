// Behaviour that spans several parts of the runtime: a return value with no JSON form, the budget
// map of nf.yaml, and the table name a change record shows.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/cli/config.js";
import { EXIT } from "../../src/runtime/errors.js";
import { run } from "../../src/runtime/run.js";
import { fakeAdapter, opts } from "./fake.js";

const tmp = mkdtempSync(join(tmpdir(), "nf-followups-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("a return value with no JSON form", () => {
  it.each([
    ["a cyclic object", "const o = {}; o.self = o; return o;"],
    ["a BigInt", "return { n: 1n };"],
    ["a function", "return () => 1;"],
    [
      "a value nested too deep for the stack",
      "let v = 1; for (let i = 0; i < 100000; i++) v = [v]; return v;",
    ],
  ])("ends as RESULT_INVALID for %s", async (_what, body) => {
    const { exit, envelope } = await run(
      opts(`export default async () => { ${body} }`, fakeAdapter("db", [])),
    );
    expect(exit).toBe(EXIT.script);
    expect(envelope.error?.code).toBe("RESULT_INVALID");
  });
});

describe("the budget map of nf.yaml", () => {
  const config = (budget: string) => {
    const file = join(
      tmp,
      `nf-${Math.abs(budget.length * 7919)}-${budget.replace(/\W/g, "")}.yaml`,
    );
    writeFileSync(
      file,
      `sources:\n  db:\n    type: postgres\n    host: localhost\n${budget}`,
    );
    return file;
  };
  it("accepts whole numbers, and fractional seconds", () => {
    expect(
      loadConfig(config("budget:\n  statements: 10\n  seconds: 1.5\n")).budget,
    ).toEqual({ statements: 10, seconds: 1.5 });
  });
  it.each([
    ["an unknown meter", "budget:\n  queries: 10\n"],
    ["a string", "budget:\n  rows: lots\n"],
    ["a negative number", "budget:\n  rows: -1\n"],
    ["a fractional count", "budget:\n  statements: 2.5\n"],
    ["a list", "budget:\n  - 1\n"],
  ])("refuses %s", (_what, budget) => {
    expect(() => loadConfig(config(budget))).toThrow(
      expect.objectContaining({ code: "BAD_CONFIG" }),
    );
  });
});

describe("the table of a change", () => {
  it("is the catalog's name however the script quoted it", async () => {
    const rows = [{ id: 1, status: "open" }];
    const a = fakeAdapter(
      "db",
      [
        { match: /^UPDATE/, rows },
        { match: /^SELECT/, rows },
      ],
      { writer: true },
    );
    const { exit, envelope } = await run(
      opts(
        `export default async () => propose(sql\`UPDATE \${sql.id("public", "orders")} SET status = \${"x"} WHERE id = \${1}\`)`,
        a,
        { mode: "propose" },
      ),
    );
    expect(exit).toBe(EXIT.ok);
    expect(envelope.changes[0]!.table).toBe("public.orders");
  });
});
