// The bridge against a fake adapter: budgets under parallel calls, save(), calls the script did not
// await, the journal of resumed and replayed runs, the table of exit codes, and change tokens.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, describe, expect, it } from "vitest";
import { CODES, DbError, EXIT, STOP_EXIT } from "../../src/runtime/errors.js";
import { run } from "../../src/runtime/run.js";
import { type Fake, fakeAdapter, opts, type Rule, withMeta } from "./fake.js";

const schema = JSON.parse(
  readFileSync(
    new URL("../../spec/envelope.schema.json", import.meta.url),
    "utf8",
  ),
);
const validate = new Ajv2020({ strict: false }).compile(schema);
const tmp = mkdtempSync(join(tmpdir(), "nf-bridge-"));
const runsDir = join(tmp, "runs");
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

async function go(...a: Parameters<typeof opts>) {
  const out = await run(opts(...a));
  expect(validate(out.envelope), JSON.stringify(validate.errors)).toBe(true);
  return out;
}
const journal = (id: string) =>
  readFileSync(join(runsDir, id, "journal.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));

const EIGHT = {
  match: /FROM eight/,
  rows: Array.from({ length: 8 }, (_, i) => ({ id: i + 1 })),
  delayMs: 20,
};
const ORDERS = {
  match: /FROM orders/,
  rows: [
    { id: 1, status: "open" },
    { id: 2, status: "shipped" },
    { id: 3, status: "open" },
  ],
};

describe("budgets under parallel calls", () => {
  it("does not read more rows than the budget when calls run in parallel", async () => {
    const { exit, envelope } = await go(
      `export default async () => parallel([1, 2, 3].map(() => () => sql\`SELECT id FROM eight\`))`,
      fakeAdapter("db", [EIGHT]),
      { budget: { rows: 10 } },
    );
    expect(exit).toBe(EXIT.budget);
    expect(envelope.error?.code).toBe("BUDGET_EXCEEDED");
    expect(envelope.budget.rows.spent).toBeLessThanOrEqual(10);
  });
  it("does not send more statements than the budget while estimates are pending", async () => {
    const a = fakeAdapter("db", [{ ...ORDERS, estimate: 1, delayMs: 20 }]);
    const { exit, envelope } = await go(
      `export default async () => parallel([1, 2, 3, 4, 5].map(() => () => sql\`SELECT id FROM orders\`))`,
      a,
      { budget: { statements: 2, estimatedRows: 1000 } },
    );
    expect(exit).toBe(EXIT.budget);
    expect(envelope.budget.statements.spent).toBeLessThanOrEqual(2);
    expect(a.sent.length).toBeLessThanOrEqual(2);
  });
  it("counts describe, explain and the estimate's EXPLAIN as statements", async () => {
    const a = fakeAdapter("db", [ORDERS]);
    const desc = await go(
      `export default async () => { const q = sql\`SELECT id FROM orders\`; await q.describe(); await q.explain(); return q.describe(); }`,
      a,
      { budget: { statements: 2 } },
    );
    expect(desc.exit).toBe(EXIT.budget);
    expect(desc.envelope.budget.statements.spent).toBe(2);
    const est = await go(
      `export default async () => (await sql\`SELECT id FROM orders\`).length`,
      fakeAdapter("db", [{ ...ORDERS, estimate: 3 }]),
      { budget: { estimatedRows: 1000 } },
    );
    expect(est.envelope.budget.statements.spent).toBe(2);
  });
  it("reserves rows only for statements running, not for calls queued behind them", async () => {
    const { exit, envelope } = await go(
      `export default async () => (await parallel(Array.from({ length: 150 }, () => () => sql\`SELECT id FROM one\`))).length`,
      fakeAdapter("db", [{ match: /FROM one/, rows: [{ id: 1 }] }]),
    );
    expect(exit).toBe(EXIT.ok);
    expect(envelope.result).toBe(150);
  });
  it("lets a catalog call run beside a read under the default budget", async () => {
    const { exit, envelope } = await go(
      `export default async () => { const [t, r] = await parallel([() => catalog.tables(), () => sql\`SELECT id FROM orders\`]); return [t.length, r.length]; }`,
      fakeAdapter("db", [ORDERS]),
    );
    expect(exit).toBe(EXIT.ok);
    expect(envelope.result).toEqual([1, 3]);
  });
  it("lets propose of a DELETE run with a budget of one statement", async () => {
    const a = fakeAdapter("db", [{ match: /^DELETE FROM orders/, rows: [] }], {
      writer: true,
    });
    const { exit, envelope } = await go(
      `export default async () => (await propose(sql\`DELETE FROM orders WHERE false\`)).affected`,
      a,
      { mode: "propose", budget: { statements: 1 } },
    );
    expect(exit).toBe(EXIT.ok);
    expect(envelope.budget.statements.spent).toBe(1);
  });
});

describe("save", () => {
  it("ends the run on a bad name even when the script catches it, as a script failure", async () => {
    const { exit, envelope } = await go(
      `export default async () => { try { await save("../x", [{ a: 1 }]); } catch { return "caught"; } }`,
      fakeAdapter("db", []),
      { runsDir },
    );
    expect(exit).toBe(EXIT.script);
    expect(envelope.error?.code).toBe("BAD_ARTIFACT_NAME");
  });
  it("ends the run when there is no run folder, even when the script catches it", async () => {
    const { exit, envelope } = await go(
      `export default async () => { try { await save("x", [{ a: 1 }]); } catch { return "caught"; } }`,
      fakeAdapter("db", []),
    );
    expect(exit).toBe(EXIT.refused);
    expect(envelope.error?.code).toBe("REFUSED");
  });
  it("meters the bytes saved and stops past the artifact budget", async () => {
    const ok = await go(
      `export default async () => save("small", [{ a: 1 }])`,
      fakeAdapter("db", []),
      { runsDir },
    );
    expect(ok.envelope.budget.artifact_bytes).toEqual({
      total: 100_000_000,
      spent: 8,
    });
    const over = await go(
      `export default async () => { await save("one", [{ a: 1 }]); try { await save("two", [{ a: "x".repeat(50) }]); } catch { return "caught"; } }`,
      fakeAdapter("db", []),
      { runsDir, budget: { artifactBytes: 40 } },
    );
    expect(over.exit).toBe(EXIT.budget);
    expect(over.envelope.error?.code).toBe("BUDGET_EXCEEDED");
    expect(over.envelope.budget.artifact_bytes).toEqual({
      total: 40,
      spent: 8,
    });
    expect(
      readdirSync(join(runsDir, over.envelope.run.id, "artifacts")),
    ).toEqual(["one.ndjson"]);
  });
});

describe("calls the script did not await", () => {
  const rows = [{ id: 1, status: "open" }];
  const rules = (delayMs: number) => [
    { match: /^UPDATE orders/, rows, delayMs },
    { match: /^SELECT \* FROM orders/, rows },
  ];
  const update = "sql`UPDATE orders SET status = ${'x'} WHERE id = ${1}`";

  it("finishes an apply in flight before the envelope is written, so result.json matches it", async () => {
    const first = await go(
      `export default async () => propose(${update})`,
      fakeAdapter("db", rules(0), { writer: true }),
      { mode: "propose" },
    );
    const token = first.envelope.changes[0]!.token;
    const a = fakeAdapter("db", rules(150), { writer: true });
    const out = await go(
      `export default async () => { const c = await propose(${update}); void apply(c); return 1; }`,
      a,
      { mode: "apply", approve: [token], runsDir },
    );
    expect(out.exit).toBe(EXIT.ok);
    expect(out.envelope.changes[0]!.applied).toBe(true);
    expect(out.envelope.evidence[1]).toMatchObject({
      kind: "apply",
      committed: true,
    });
    expect(
      JSON.parse(
        readFileSync(join(runsDir, out.envelope.run.id, "result.json"), "utf8"),
      ),
    ).toEqual(out.envelope);
    expect(a.closed).toBe(true);
  });
  it("sends nothing new once the script has settled", async () => {
    const a = fakeAdapter("db", [
      { match: /FROM slow/, rows: [{ id: 1 }], delayMs: 100 },
      ORDERS,
    ]);
    const { exit, envelope } = await go(
      `export default async () => { void (async () => { await sql\`SELECT id FROM slow\`; await sql\`SELECT id FROM orders\`; })(); return 1; }`,
      a,
    );
    expect(exit).toBe(EXIT.ok);
    expect(a.sent).toEqual(["SELECT id FROM slow"]);
    expect(envelope.evidence).toHaveLength(1);
  });
});

describe("the journal of resumed and replayed runs", () => {
  const script = withMeta(
    `export default async () => { const q = sql\`SELECT id, status FROM orders\`; const c = await q.describe(); const e = await q.explain(); const r = await q; return [c.length, e.estimatedRows, r.length]; }`,
  );
  const rules = [{ ...ORDERS, estimate: 3 }];

  it("journals cached describe and explain answers, so a resumed run can be replayed", async () => {
    const first = await go(script, fakeAdapter("db", rules), { runsDir });
    const resumed = await go(script, fakeAdapter("db", rules), {
      runsDir,
      resume: first.envelope.run.id,
    });
    expect(resumed.envelope.evidence.map((e) => e.cached)).toEqual([
      true,
      true,
      true,
    ]);
    expect(journal(resumed.envelope.run.id).map((e) => e.kind)).toEqual([
      "describe",
      "explain",
      "sql",
    ]);
    const replayed = await run({
      script,
      sources: { db: { connect: () => Promise.reject(new Error("no")) } },
      runsDir,
      replay: resumed.envelope.run.id,
      progress: () => {},
    });
    expect(replayed.exit).toBe(EXIT.ok);
    expect(replayed.envelope.result).toEqual(first.envelope.result);
  });
  it("fills the changes of a replayed propose run, and names the writer", async () => {
    const rows = [{ id: 1, status: "open" }];
    const s = withMeta(
      "export default async () => (await propose(sql`UPDATE orders SET status = ${'x'} WHERE id = ${1}`)).token",
    );
    const first = await go(
      s,
      fakeAdapter(
        "db",
        [
          { match: /^UPDATE orders/, rows },
          { match: /^SELECT \* FROM orders/, rows },
        ],
        { writer: true },
      ),
      { mode: "propose", runsDir },
    );
    expect(first.envelope.sources[0]!.writer).toEqual({ user: "writer" });
    const replayed = await run({
      script: s,
      sources: { db: { connect: () => Promise.reject(new Error("no")) } },
      mode: "propose",
      runsDir,
      replay: first.envelope.run.id,
      progress: () => {},
    });
    expect(replayed.exit).toBe(EXIT.ok);
    expect(replayed.envelope.changes).toEqual(first.envelope.changes);
    expect(replayed.envelope.sources[0]!.writer).toEqual({ user: "writer" });
  });
});

describe("exit codes", () => {
  it("has one exit for each code, and the stop codes agree with it", () => {
    for (const [code, exit] of Object.entries(STOP_EXIT))
      expect(CODES[code as keyof typeof CODES], code).toBe(exit);
  });
  it("fails the script, not usage, for a bad statement raised while it runs", async () => {
    const { exit, envelope } = await go(
      "export default async () => sql`SELECT id FROM orders`.opts({ limit: -1 })",
      fakeAdapter("db", [ORDERS]),
    );
    expect(envelope.error?.code).toBe("SCRIPT_BAD_STATEMENT");
    expect(exit).toBe(EXIT.script);
  });
  it("calls a module that fails while it loads a bad script", async () => {
    const { exit, envelope } = await go(
      `throw new Error("boom");\nexport default async () => 1`,
      fakeAdapter("db", []),
    );
    expect(envelope.error?.code).toBe("BAD_SCRIPT");
    expect(exit).toBe(EXIT.usage);
  });
  it("ends the run with exit 5 when the writer cannot sign on, and names no writer", async () => {
    const a = fakeAdapter("db", [{ match: /^UPDATE/, rows: [] }], {
      writer: true,
    });
    a.transaction = async () => {
      throw new DbError({
        code: "SIGN_ON_FAILED",
        message: "sign-on of the writer failed",
      });
    };
    const { exit, envelope } = await go(
      "export default async () => { try { await propose(sql`UPDATE orders SET status = 'x'`); } catch { return 1; } }",
      a,
      { mode: "propose" },
    );
    expect(exit).toBe(EXIT.signOn);
    expect(envelope.error?.code).toBe("SIGN_ON_FAILED");
    expect(envelope.sources[0]!.writer).toBeUndefined();
  });
});

describe("change tokens", () => {
  const rows = [
    { id: 1, status: "x" },
    { id: 2, status: "x" },
  ];
  const writer = (
    extra: Rule[] = [],
    pre: unknown[] = [
      { id: 1, status: "open" },
      { id: 2, status: "open" },
    ],
  ) =>
    fakeAdapter(
      "db",
      [
        { match: /^UPDATE orders/i, rows },
        {
          match: /^SELECT \* FROM orders/i,
          rows: pre as Record<string, unknown>[],
        },
        ...extra,
      ],
      { writer: true },
    );
  const propose = (statement: string, a: Fake, extra = {}) =>
    go(`export default async () => propose(sql\`${statement}\`)`, a, {
      mode: "propose",
      ...extra,
    });
  const updates = (a: Fake) => a.sent.filter((s) => /^UPDATE/i.test(s));

  it("refuses a statement with its own RETURNING, and appends RETURNING <table>.* on a line of its own", async () => {
    const own = writer();
    const refused = await propose(
      "UPDATE orders SET status = 'x' RETURNING id",
      own,
    );
    expect(refused.exit).toBe(EXIT.refused);
    expect(refused.envelope.error?.message).toMatch(/RETURNING/);
    expect(updates(own)).toEqual([]);
    const literal = writer();
    expect(
      (
        await propose(
          "UPDATE orders SET status = 'Returning' -- returning",
          literal,
        )
      ).exit,
    ).toBe(EXIT.ok);
    expect(updates(literal)[0]).toBe(
      "UPDATE orders SET status = 'Returning' -- returning\nRETURNING orders.*",
    );
  });
  it("strips one trailing semicolon and refuses anything after it", async () => {
    const one = writer();
    expect(
      (await propose("UPDATE orders SET status = 'a;b';  ", one)).exit,
    ).toBe(EXIT.ok);
    expect(updates(one)[0]).toBe(
      "UPDATE orders SET status = 'a;b'\nRETURNING orders.*",
    );
    const two = writer();
    const refused = await propose(
      "UPDATE orders SET status = 'x'; DELETE FROM orders",
      two,
    );
    expect(refused.exit).toBe(EXIT.refused);
    expect(updates(two)).toEqual([]);
  });
  it("binds an UPDATE to its rows before the change, so one that sets a constant still gets a new token", async () => {
    const a = await propose("UPDATE orders SET status = 'x'", writer());
    const b = await propose(
      "UPDATE orders SET status = 'x'",
      writer(
        [],
        [
          { id: 1, status: "open" },
          { id: 2, status: "returned" },
        ],
      ),
    );
    expect(a.envelope.changes[0]!.token).not.toBe(b.envelope.changes[0]!.token);
    const c = (
      a.envelope.result as { sample: { before: unknown[]; after: unknown[] } }
    ).sample;
    expect(c.before).toEqual([
      { id: 1, status: "open" },
      { id: 2, status: "open" },
    ]);
    expect(c.after).toEqual(rows);
  });
  it("rolls back an apply when the rows changed after they were proposed", async () => {
    const before = [
      { id: 1, status: "open" },
      { id: 2, status: "open" },
    ];
    const token = (
      await propose("UPDATE orders SET status = 'x'", writer([], before))
    ).envelope.changes[0]!.token;
    // The pre-image read answers the old rows to propose and changed rows to apply.
    let reads = 0;
    const moving = {
      match: /^SELECT \* FROM orders/i,
      get rows() {
        return reads++
          ? [
              { id: 1, status: "open" },
              { id: 2, status: "returned" },
            ]
          : before;
      },
    };
    const a = fakeAdapter("db", [{ match: /^UPDATE orders/i, rows }, moving], {
      writer: true,
    });
    const { exit, envelope } = await go(
      "export default async () => { const c = await propose(sql`UPDATE orders SET status = 'x'`); return apply(c); }",
      a,
      { mode: "apply", approve: [token] },
    );
    expect(exit).toBe(EXIT.approval);
    expect(envelope.error?.code).toBe("CHANGE_DRIFTED");
    expect(a.sent.filter((s) => / FOR UPDATE$/.test(s))).toHaveLength(1);
  });
  it("reads the rows by key in chunks, and pays for each statement", async () => {
    const many = Array.from({ length: 2500 }, (_, i) => ({
      id: i + 1,
      status: "x",
    }));
    const a = fakeAdapter(
      "db",
      [
        { match: /^UPDATE orders/i, rows: many },
        { match: /^SELECT \* FROM orders/i, rows: [] },
      ],
      { writer: true },
    );
    const { envelope } = await propose("UPDATE orders SET status = 'x'", a);
    expect(
      a.sent.filter((s) => s.startsWith("SELECT * FROM orders")),
    ).toHaveLength(3);
    expect(envelope.budget.statements.spent).toBe(5);
  });
  it("looks up the primary key by the name the engine folds an unquoted name to", async () => {
    const a = writer();
    const asked: string[] = [];
    const keys = a.catalog.keys;
    a.catalog.keys = (t) => {
      asked.push(t);
      return keys(t);
    };
    await propose("UPDATE ORDERS SET status = 'x'", a);
    expect(asked).toEqual(["orders"]);
  });
  it("warns when a table has no primary key, and binds the change to its rows after the change only", async () => {
    const a = writer();
    a.catalog.keys = async () => [];
    const { exit, envelope } = await propose(
      "UPDATE orders SET status = 'x'",
      a,
    );
    expect(exit).toBe(EXIT.ok);
    expect(envelope.warnings.join(" ")).toMatch(
      /no primary key.*cannot detect/,
    );
    expect(a.sent.some((s) => s.startsWith("SAVEPOINT"))).toBe(false);
  });
  it("names the writer only on a source where a change ran", async () => {
    const observed = await go(
      "export default async () => (await sql`SELECT id FROM orders`).length",
      fakeAdapter("db", [ORDERS], { writer: true }),
    );
    expect(observed.envelope.sources[0]!.writer).toBeUndefined();
  });
});
