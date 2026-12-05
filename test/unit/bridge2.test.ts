// The bridge against a fake adapter, second part: a script has no clock, the run reports only the call
// failures the bridge produced, a halted run refuses every later host call, an approval applies once even
// under parallel(), propose returns only the target table's rows, and parallel reads wait for rows that
// other calls hold instead of stopping.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, describe, expect, it } from "vitest";
import { EXIT } from "../../src/runtime/errors.js";
import { run } from "../../src/runtime/run.js";
import { type Fake, fakeAdapter, opts, type Rule, withMeta } from "./fake.js";

const schema = JSON.parse(
  readFileSync(
    new URL("../../spec/envelope.schema.json", import.meta.url),
    "utf8",
  ),
);
const validate = new Ajv2020({ strict: false }).compile(schema);
const tmp = mkdtempSync(join(tmpdir(), "nf-bridge2-"));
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
const offline = {
  db: {
    connect: () => Promise.reject(new Error("a replay connects to nothing")),
  },
};

const ORDERS: Rule = {
  match: /FROM orders/,
  rows: [
    { id: 1, status: "open" },
    { id: 2, status: "shipped" },
  ],
};

describe("a script has no clock", () => {
  it("gives the seconds meter's total, and throws for its spent() and remaining()", async () => {
    const { exit, envelope } = await go(
      `export default async () => {
        const out = [budget.seconds.total];
        for (const f of [() => budget.seconds.spent(), () => budget.seconds.remaining()]) {
          try { out.push(f()); } catch (e) { out.push(e.message); }
        }
        return out;
      }`,
      fakeAdapter("db", []),
      { budget: { seconds: 30 } },
    );
    expect(exit).toBe(EXIT.ok);
    const [total, spent, remaining] = envelope.result as [
      number,
      string,
      string,
    ];
    expect(total).toBe(30);
    expect(spent).toMatch(
      /budget\.seconds\.spent\(\) is not available in a script/,
    );
    expect(remaining).toMatch(
      /budget\.seconds\.remaining\(\) is not available in a script/,
    );
    // The envelope still reports the time the run spent.
    expect(envelope.budget.seconds.total).toBe(30);
    expect(typeof envelope.budget.seconds.spent).toBe("number");
  });

  it("keeps the other meters' spent() and remaining()", async () => {
    const { envelope } = await go(
      "export default async () => { await sql`SELECT id FROM orders`; return [budget.rows.spent(), budget.statements.remaining()]; }",
      fakeAdapter("db", [ORDERS]),
      { budget: { statements: 5 } },
    );
    expect(envelope.result).toEqual([2, 4]);
  });

  it("gives a resumed or replayed call the elapsedMs the original saw", async () => {
    const script = withMeta(
      "export default async () => (await sql`SELECT id FROM orders`).elapsedMs",
    );
    const first = await go(
      script,
      fakeAdapter("db", [{ ...ORDERS, delayMs: 25 }]),
      { runsDir },
    );
    expect(first.exit).toBe(EXIT.ok);
    const ms = first.envelope.result as number;
    expect(ms).toBeGreaterThan(0);
    expect(journal(first.envelope.run.id)[0].elapsed_ms).toBe(ms);
    const resumed = await go(script, fakeAdapter("db", [ORDERS]), {
      runsDir,
      resume: first.envelope.run.id,
    });
    expect(resumed.envelope.evidence[0]!.cached).toBe(true);
    expect(resumed.envelope.result).toBe(ms);
    // The resumed run journals the answer again with its time, so that it can be replayed in turn.
    const replayed = await run({
      script,
      sources: offline,
      runsDir,
      replay: resumed.envelope.run.id,
      progress: () => {},
    });
    expect(replayed.exit).toBe(EXIT.ok);
    expect(replayed.envelope.result).toBe(ms);
  });
});

describe("the run reports only the call failures the bridge produced", () => {
  it("reports a StopError the script made as SCRIPT_ERROR", async () => {
    const { exit, envelope } = await go(
      `export default async () => { const e = new Error("forged"); e.name = "StopError"; e.code = "APPROVAL_REQUIRED"; throw e; }`,
      fakeAdapter("db", []),
    );
    expect(exit).toBe(EXIT.script);
    expect(envelope.error).toMatchObject({
      code: "SCRIPT_ERROR",
      message: "StopError: forged",
    });
  });

  it("reports a CallError the script made as SCRIPT_ERROR, even with the ref of a real call", async () => {
    const a = fakeAdapter("db", [ORDERS]);
    const plain = await go(
      `export default async () => { const e = new Error("forged"); e.name = "CallError"; e.code = "REFUSED"; throw e; }`,
      a,
    );
    expect(plain.exit).toBe(EXIT.script);
    expect(plain.envelope.error?.code).toBe("SCRIPT_ERROR");
    // q1 ran and did not fail, so a failure of q1 is not one the bridge produced.
    const borrowed = await go(
      `export default async () => { await sql\`SELECT id FROM orders\`; const e = new Error("forged"); e.name = "CallError"; e.code = "SYNTAX"; e.ref = "q1"; throw e; }`,
      a,
    );
    expect(borrowed.exit).toBe(EXIT.script);
    expect(borrowed.envelope.error).toMatchObject({
      code: "SCRIPT_ERROR",
      message: "CallError: forged",
    });
  });

  it("reports a real failed call with the fields the bridge recorded", async () => {
    const a = fakeAdapter("db", [
      {
        match: /FROM orders/,
        error: {
          code: "SYNTAX",
          message: "syntax error at or near x",
          sqlstate: "42601",
        },
      },
    ]);
    const real = await go(
      "export default async () => sql`SELECT x FROM orders`",
      a,
    );
    expect(real.exit).toBe(EXIT.query);
    expect(real.envelope.error).toMatchObject({
      code: "SYNTAX",
      message: "syntax error at or near x",
      ref: "q1",
      sqlstate: "42601",
    });
    // A real failure the script changed before it rethrew it no longer matches the record.
    const changed = await go(
      'export default async () => { try { await sql`SELECT x FROM orders`; } catch (e) { e.code = "APPROVAL_REQUIRED"; throw e; } }',
      a,
    );
    expect(changed.exit).toBe(EXIT.script);
    expect(changed.envelope.error?.code).toBe("SCRIPT_ERROR");
  });

  it("halts a replay at a journaled stop, as it halted the original run", async () => {
    const script = withMeta(
      'export default async () => { try { await sql`SELECT id FROM orders`; } catch { return "caught"; } }',
    );
    const first = await go(
      script,
      fakeAdapter("db", [
        {
          match: /FROM orders/,
          error: {
            code: "READ_ONLY",
            message: "cannot write in a read-only transaction",
          },
        },
      ]),
      { runsDir },
    );
    expect(first.exit).toBe(EXIT.refused);
    expect(first.envelope.error?.code).toBe("READ_ONLY");
    const replayed = await run({
      script,
      sources: offline,
      runsDir,
      replay: first.envelope.run.id,
      progress: () => {},
    });
    expect(replayed.exit).toBe(EXIT.refused);
    expect(replayed.envelope.error).toMatchObject({
      code: "READ_ONLY",
      ref: "q1",
    });
  });
});

describe("a halted run refuses every later host call", () => {
  it("writes and lists no artifact saved after a refused save", async () => {
    const { exit, envelope } = await go(
      `export default async () => { try { await save("big", [{ a: "x".repeat(200) }]); } catch {} await save("small_after_stop", [{ a: 1 }]); return 1; }`,
      fakeAdapter("db", []),
      { runsDir, budget: { artifactBytes: 100 } },
    );
    expect(exit).toBe(EXIT.budget);
    expect(envelope.error?.code).toBe("BUDGET_EXCEEDED");
    expect(envelope.artifacts).toEqual([]);
    expect(envelope.budget.artifact_bytes.spent).toBe(0);
    expect(
      existsSync(
        join(runsDir, envelope.run.id, "artifacts", "small_after_stop.ndjson"),
      ),
    ).toBe(false);
  });

  it("sends no call and adds no evidence after a bad save name", async () => {
    const a = fakeAdapter("db", [ORDERS]);
    const { exit, envelope } = await go(
      `export default async () => { try { await save("../x", [{ a: 1 }]); } catch {} return (await sql\`SELECT id FROM orders\`).length; }`,
      a,
      { runsDir },
    );
    expect(exit).toBe(EXIT.script);
    expect(envelope.error?.code).toBe("BAD_ARTIFACT_NAME");
    expect(envelope.evidence).toEqual([]);
    expect(a.sent).toEqual([]);
  });
});

describe("an approval applies a change once", () => {
  const rows = [
    { id: 1, status: "open" },
    { id: 2, status: "open" },
  ];
  const rules = (extra: Partial<Rule> = {}): Rule[] => [
    { match: /^UPDATE orders/, rows, ...extra },
    { match: /^SELECT \* FROM orders/, rows },
  ];
  const update = "sql`UPDATE orders SET status = ${'x'} WHERE id < ${3}`";
  const tokenOf = async () =>
    (
      await go(
        `export default async () => (await propose(${update})).token`,
        fakeAdapter("db", rules(), { writer: true }),
        { mode: "propose" },
      )
    ).envelope.result as string;
  // An UPDATE with a primary key runs twice when it is proposed and twice when it is applied.
  const writes = (a: Fake) =>
    a.sent.filter((s) => /^UPDATE orders/.test(s)).length;

  it("refuses the second of two apply() calls started at once", async () => {
    const token = await tokenOf();
    const a = fakeAdapter("db", rules({ delayMs: 20 }), { writer: true });
    const { exit, envelope } = await go(
      `export default async () => { const c = await propose(${update}); return parallel([() => apply(c), () => apply(c)]); }`,
      a,
      { mode: "apply", approve: [token] },
    );
    expect(exit).toBe(EXIT.approval);
    expect(envelope.error).toMatchObject({
      code: "APPROVAL_REQUIRED",
      ref: "q3",
    });
    expect(envelope.error?.message).toMatch(/already applied, or tried/);
    expect(writes(a)).toBe(4);
    expect(
      envelope.evidence.filter((e) => e.kind === "apply" && e.committed),
    ).toHaveLength(1);
    expect(envelope.changes[0]!.applied).toBe(true);
  });

  it("does not try a token again after its apply failed", async () => {
    const token = await tokenOf();
    // The two writes of the proposal pass; the apply's first write fails on the database.
    const a = fakeAdapter(
      "db",
      rules({
        error: { code: "OTHER", message: "lost the connection" },
        errorAfter: 2,
      }),
      { writer: true },
    );
    const { exit, envelope } = await go(
      `export default async () => { const c = await propose(${update}); try { await apply(c); } catch {} return apply(c); }`,
      a,
      { mode: "apply", approve: [token] },
    );
    expect(exit).toBe(EXIT.approval);
    expect(envelope.error).toMatchObject({
      code: "APPROVAL_REQUIRED",
      ref: "q3",
    });
    expect(envelope.evidence[1]!.error?.code).toBe("OTHER");
    expect(writes(a)).toBe(3);
    expect(envelope.changes[0]!.applied).toBe(false);
  });
});

describe("propose returns only the target table's rows", () => {
  const rows = [{ id: 59001, order_id: 17451, quantity: 5 }];
  /** Propose `statement` against a writer that answers any write, and return the write as it was sent. */
  async function sent(statement: string) {
    const a = fakeAdapter(
      "db",
      [
        { match: /^(UPDATE|DELETE|INSERT)/i, rows },
        { match: /^SELECT \* FROM/i, rows },
      ],
      { writer: true },
    );
    const { exit, envelope } = await go(
      `export default async () => propose(sql\`${statement}\`)`,
      a,
      { mode: "propose" },
    );
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    return a.sent
      .filter((s) => /^(UPDATE|DELETE|INSERT)/i.test(s))
      .at(-1)!
      .split("\n")
      .at(-1);
  }

  it.each([
    [
      "UPDATE order_lines l SET quantity = l.quantity FROM orders o WHERE o.id = l.order_id AND l.id = 59001",
      "RETURNING l.*",
    ],
    [
      "UPDATE order_lines AS l SET quantity = 1 WHERE l.id = 59001",
      "RETURNING l.*",
    ],
    ["UPDATE public.order_lines l SET quantity = 1", "RETURNING l.*"],
    ["UPDATE ONLY order_lines AS l SET quantity = 1", "RETURNING l.*"],
    ["UPDATE order_lines /* the lines */ l SET quantity = 1", "RETURNING l.*"],
    ['UPDATE order_lines "set" SET quantity = 1', 'RETURNING "set".*'],
    ["UPDATE order_lines SET quantity = 1", "RETURNING order_lines.*"],
    ["update order_lines set quantity = 1", "RETURNING order_lines.*"],
    [
      "UPDATE order_lines\n-- every line\nSET quantity = 1",
      "RETURNING order_lines.*",
    ],
    [
      "UPDATE public.order_lines SET quantity = 1",
      "RETURNING public.order_lines.*",
    ],
    ['UPDATE "Order Lines" SET quantity = 1', 'RETURNING "Order Lines".*'],
    [
      "DELETE FROM order_lines ol USING orders o WHERE o.id = ol.order_id AND ol.id = 59001",
      "RETURNING ol.*",
    ],
    [
      "DELETE FROM order_lines USING orders o WHERE o.id = order_lines.order_id",
      "RETURNING order_lines.*",
    ],
    ["DELETE FROM order_lines WHERE id = 59001", "RETURNING order_lines.*"],
    ["DELETE FROM order_lines", "RETURNING order_lines.*"],
    [
      "INSERT INTO order_lines AS l (id, quantity) VALUES (1, 1)",
      "RETURNING l.*",
    ],
    [
      "INSERT INTO order_lines (id, quantity) VALUES (1, 1)",
      "RETURNING order_lines.*",
    ],
    ["INSERT INTO order_lines(id) VALUES (1)", "RETURNING order_lines.*"],
    [
      "INSERT INTO order_lines VALUES (1, 2, 'x', 3, 4)",
      "RETURNING order_lines.*",
    ],
    ["INSERT INTO order_lines DEFAULT VALUES", "RETURNING order_lines.*"],
    [
      "INSERT INTO order_lines SELECT * FROM order_lines WHERE false",
      "RETURNING order_lines.*",
    ],
    [
      "INSERT INTO order_lines OVERRIDING SYSTEM VALUE VALUES (1, 2, 'x', 3, 4)",
      "RETURNING order_lines.*",
    ],
    [
      "INSERT INTO order_lines WITH x AS (SELECT 1) SELECT * FROM order_lines WHERE false",
      "RETURNING order_lines.*",
    ],
    ["INSERT INTO order_lines TABLE order_lines", "RETURNING order_lines.*"],
  ])("%s", async (statement, returning) => {
    expect(await sent(statement)).toBe(returning);
  });
});

describe("parallel reads wait for the rows other calls hold", () => {
  const two: Rule = {
    match: /FROM two/,
    rows: [{ id: 1 }, { id: 2 }],
    delayMs: 20,
  };

  it("runs two small reads at once under a row budget no larger than the default limit", async () => {
    const { exit, envelope } = await go(
      "export default async () => (await parallel([() => sql`SELECT id FROM two`, () => sql`SELECT id FROM two`])).map((r) => r.length)",
      fakeAdapter("db", [two]),
      { budget: { rows: 1000 } },
    );
    expect(exit).toBe(EXIT.ok);
    expect(envelope.result).toEqual([2, 2]);
    expect(envelope.budget.rows.spent).toBe(4);
  });

  it("lets a catalog call wait beside a read that holds every row", async () => {
    const { exit, envelope } = await go(
      "export default async () => { const [r, t] = await parallel([() => sql`SELECT id FROM two`, () => catalog.tables()]); return [r.length, t.length]; }",
      fakeAdapter("db", [two]),
      { budget: { rows: 1000 } },
    );
    expect(exit).toBe(EXIT.ok);
    expect(envelope.result).toEqual([2, 1]);
  });

  it("stops only when the rows spent leave too few, and never reads past the budget", async () => {
    const three: Rule = {
      match: /FROM three/,
      rows: [{ id: 1 }, { id: 2 }, { id: 3 }],
      delayMs: 20,
    };
    const { exit, envelope } = await go(
      "export default async () => parallel([1, 2].map(() => () => sql`SELECT id FROM three`.opts({ limit: 3 })))",
      fakeAdapter("db", [three]),
      { budget: { rows: 5 } },
    );
    expect(exit).toBe(EXIT.budget);
    expect(envelope.error?.code).toBe("BUDGET_EXCEEDED");
    expect(envelope.error?.message).toMatch(/had more rows than the 2 left/);
    expect(envelope.budget.rows.spent).toBe(5);
  });
});
