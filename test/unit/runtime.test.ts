// The runtime against a fake adapter: rendering, meta, the sandbox, the bridge, budgets, the
// journal, and the envelope's shape. No database is needed.
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, describe, expect, it } from "vitest";
import { EXIT } from "../../src/runtime/errors.js";
import { checkMeta, resolveLimits } from "../../src/runtime/meta.js";
import { readMeta, run } from "../../src/runtime/run.js";
import { fakeAdapter, opts, render, withMeta } from "./fake.js";

const schema = JSON.parse(
  readFileSync(
    new URL("../../spec/envelope.schema.json", import.meta.url),
    "utf8",
  ),
);
const validate = new Ajv2020({ strict: false }).compile(schema);
const tmp = mkdtempSync(join(tmpdir(), "nf-unit-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/** Run, and check the envelope against the schema every time. */
async function go(...a: Parameters<typeof opts>) {
  const out = await run(opts(...a));
  expect(validate(out.envelope), JSON.stringify(validate.errors)).toBe(true);
  return out;
}

const ORDERS = {
  match: /FROM orders/,
  rows: [
    { id: 1, status: "open" },
    { id: 2, status: "shipped" },
    { id: 3, status: "open" },
  ],
};

describe("render", () => {
  const pg = fakeAdapter("pg", []);
  it("numbers parameters and keeps a canonical form", () => {
    const r = render(pg, [
      "SELECT * FROM t WHERE a = ",
      { p: 1 },
      " AND b = ",
      { p: "x" },
      " ",
      { f: "limit", args: [5] },
    ]);
    expect(r.text).toBe("SELECT * FROM t WHERE a = $1 AND b = $2 LIMIT 5");
    expect(r.canonical).toBe("SELECT * FROM t WHERE a = ? AND b = ? {limit 5}");
    expect(r.params).toEqual([1, "x"]);
  });
  it("quotes every name", () => {
    expect(render(pg, [{ f: "id", args: ["o", "order_date"] }]).text).toBe(
      '"o"."order_date"',
    );
    expect(render(pg, [{ f: "id", args: ['we"ird'] }]).text).toBe('"we""ird"');
  });
  it("renders nested fragments with the adapter's own SQL", () => {
    const r = render(pg, [
      {
        f: "decimal",
        args: [
          [
            "SUM(",
            { f: "bucket", args: ["month", [{ f: "id", args: ["d"] }]] },
            ")",
          ],
          2,
        ],
      },
    ]);
    expect(r.text).toBe('dec(SUM(bucket_month("d")), 2)');
    expect(r.canonical).toBe('{decimal SUM({bucket month {id ["d"]}}) 2}');
  });
  it("refuses bad fragment arguments", () => {
    expect(() => render(pg, [{ f: "limit", args: [-1] }])).toThrow(
      /whole number/,
    );
    expect(() => render(pg, [{ f: "bucket", args: ["week", []] }])).toThrow(
      /not year, month or day/,
    );
    expect(() => render(pg, [{ f: "decimal", args: [[], 39] }])).toThrow(
      /0 to 38/,
    );
    expect(() => render(pg, [{ f: "nope", args: [] }])).toThrow(
      /unknown fragment/,
    );
    expect(() => render(pg, "SELECT 1")).toThrow(/sql tag/);
  });
  it("keeps white space inside the statement", () => {
    expect(render(pg, ["  SELECT 'a   b'  "]).text).toBe("SELECT 'a   b'");
  });
});

describe("meta", () => {
  it("accepts a full meta and refuses a bad name", () => {
    expect(
      checkMeta({ name: "a-b", description: "x", args: { type: "object" } })
        .name,
    ).toBe("a-b");
    expect(() => checkMeta({ name: "Not Kebab", description: "x" })).toThrow();
  });
  it("lets meta.budget lower a limit and never raise it", () => {
    const l = resolveLimits(
      { statements: 10 },
      checkMeta({
        name: "a",
        description: "x",
        budget: { statements: 50, rows: 5 },
      }),
    );
    expect(l.statements).toBe(10);
    expect(l.rows).toBe(5);
  });
  it("reads meta without sending anything", async () => {
    const meta = await readMeta(
      `export const meta = { name: "m", description: "d" }; export default async () => sql\`SELECT 1\`;`,
    );
    expect(meta.name).toBe("m");
  });
});

describe("a run", () => {
  it("returns rows and records evidence", async () => {
    const a = fakeAdapter("db", [ORDERS]);
    const { exit, envelope } = await go(
      `export default async () => { const r = await sql\`SELECT id, status FROM orders\`; return r.map((x) => x.id); }`,
      a,
    );
    expect(exit).toBe(EXIT.ok);
    expect(envelope.result).toEqual([1, 2, 3]);
    expect(envelope.evidence).toHaveLength(1);
    expect(envelope.evidence[0]).toMatchObject({
      ref: "q1",
      kind: "sql",
      rows: 3,
      truncated: false,
    });
    expect(a.closed).toBe(true);
  });

  it("stops at a column the result does not have", async () => {
    const a = fakeAdapter("db", [ORDERS]);
    const { exit, envelope } = await go(
      `export default async () => (await sql\`SELECT id FROM orders\`)[0].order_dat`,
      a,
    );
    expect(exit).toBe(EXIT.script);
    expect(envelope.error?.code).toBe("SCRIPT_UNKNOWN_COLUMN");
    expect(envelope.error?.message).toMatch(/id, status/);
  });

  it("turns a failed call inside parallel into null, and fails the run outside it", async () => {
    const rules = [
      ORDERS,
      {
        match: /FROM nope/,
        error: {
          code: "UNKNOWN_TABLE" as const,
          message: "no table nope",
          sqlstate: "42P01",
        },
      },
    ];
    const inside = await go(
      `export default async () => { const [a, b] = await parallel([() => sql\`SELECT id FROM orders\`, () => sql\`SELECT id FROM nope\`]); return [a.length, b]; }`,
      fakeAdapter("db", rules),
    );
    expect(inside.exit).toBe(EXIT.ok);
    expect(inside.envelope.result).toEqual([3, null]);
    const outside = await go(
      `export default async () => sql\`SELECT id FROM nope\``,
      fakeAdapter("db", rules),
    );
    expect(outside.exit).toBe(EXIT.query);
    expect(outside.envelope.error).toMatchObject({
      code: "UNKNOWN_TABLE",
      ref: "q1",
    });
  });

  it("ends the run on a refusal even when the script catches it", async () => {
    const a = fakeAdapter("db", [ORDERS], { writer: true });
    const { exit, envelope } = await go(
      `export default async () => { try { await propose(sql\`UPDATE orders SET status = 'x'\`); } catch { return "caught"; } }`,
      a,
    );
    expect(exit).toBe(EXIT.refused);
    expect(envelope.error?.code).toBe("REFUSED");
    expect(a.sent.some((s) => s.startsWith("UPDATE"))).toBe(false);
  });

  it("has no clock and no randomness", async () => {
    for (const expr of ["Date.now()", "Math.random()", "new Date()"]) {
      const { exit, envelope } = await go(
        `export default async () => ${expr}`,
        fakeAdapter("db", []),
      );
      expect(exit, expr).toBe(EXIT.script);
      expect(envelope.error?.message).toMatch(/not available in a script/);
    }
    const ok = await go(
      `export default async () => new Date("2025-01-02T00:00:00Z").toISOString()`,
      fakeAdapter("db", []),
    );
    expect(ok.envelope.result).toBe("2025-01-02T00:00:00.000Z");
  });

  it("stops a script that loops forever", async () => {
    const { exit, envelope } = await go(
      `export default async () => { for (;;) {} }`,
      fakeAdapter("db", []),
    );
    expect(exit).toBe(EXIT.script);
    expect(envelope.error?.code).toMatch(/CPU|SCRIPT/);
  }, 15_000);

  it("checks args against meta.args before connecting", async () => {
    let connected = false;
    const out = await run({
      script: `export const meta = { name: "a", description: "d", args: { type: "object", required: ["year"], properties: { year: { type: "integer" } } } }; export default async (a) => a.year;`,
      sources: {
        db: {
          connect: async () => {
            connected = true;
            return fakeAdapter("db", []);
          },
        },
      },
      args: { year: "2025" },
      runsDir: null,
      progress: () => {},
    });
    expect(out.exit).toBe(EXIT.usage);
    expect(connected).toBe(false);
  });

  it("refuses an unsafe identity, and a writable reader unless allowed", async () => {
    const unsafe = await go(
      `export default async () => 1`,
      fakeAdapter("db", [], {
        identity: { safe: false, reasons: ["superuser"] },
      }),
    );
    expect(unsafe.exit).toBe(EXIT.signOn);
    expect(unsafe.envelope.error?.code).toBe("IDENTITY_UNSAFE");
    const writable = await go(
      `export default async () => 1`,
      fakeAdapter("db", [], { identity: { canWrite: true } }),
    );
    expect(writable.exit).toBe(EXIT.signOn);
    expect(writable.envelope.error?.code).toBe("IDENTITY_MAY_WRITE");
    const allowed = await run({
      ...opts(
        `export default async () => 1`,
        fakeAdapter("db", [], { identity: { canWrite: true } }),
      ),
      sources: {
        db: {
          connect: async () =>
            fakeAdapter("db", [], { identity: { canWrite: true } }),
          allowWritableReader: true,
        },
      },
    });
    expect(allowed.exit).toBe(EXIT.ok);
    expect(allowed.envelope.sources[0]!.identity.can_write).toBe(true);
    // allowWritableReader does not accept an unsafe identity; allowUnsafeIdentity does, and the envelope names why.
    const db2 = () =>
      fakeAdapter("db", [], {
        identity: {
          safe: false,
          canWrite: true,
          reasons: ["special authority *ALLOBJ"],
        },
      });
    const stillUnsafe = await run({
      ...opts(`export default async () => 1`, db2()),
      sources: {
        db: { connect: async () => db2(), allowWritableReader: true },
      },
    });
    expect(stillUnsafe.envelope.error?.code).toBe("IDENTITY_UNSAFE");
    const accepted = await run({
      ...opts(`export default async () => 1`, db2()),
      sources: {
        db: {
          connect: async () => db2(),
          allowWritableReader: true,
          allowUnsafeIdentity: true,
        },
      },
    });
    expect(accepted.exit).toBe(EXIT.ok);
    expect(
      accepted.envelope.warnings.some((w) =>
        w.includes("can bypass read-only mode (special authority *ALLOBJ)"),
      ),
    ).toBe(true);
  });
});

describe("budgets", () => {
  it("ends the run when the statement budget is spent, even inside parallel", async () => {
    const a = fakeAdapter("db", [ORDERS]);
    const { exit, envelope } = await go(
      `export default async () => parallel([1, 2, 3].map(() => () => sql\`SELECT id FROM orders\`))`,
      a,
      { budget: { statements: 2 } },
    );
    expect(exit).toBe(EXIT.budget);
    expect(envelope.error?.code).toBe("BUDGET_EXCEEDED");
  });
  it("stops at the row budget instead of returning a silently cut result", async () => {
    const { exit, envelope } = await go(
      `export default async () => (await sql\`SELECT id FROM orders\`).length`,
      fakeAdapter("db", [ORDERS]),
      { budget: { rows: 2 } },
    );
    expect(exit).toBe(EXIT.budget);
    expect(envelope.error?.code).toBe("BUDGET_EXCEEDED");
  });
  it("cuts at the call's own limit and says so", async () => {
    const { envelope } = await go(
      `export default async () => { const r = await sql\`SELECT id FROM orders\`.opts({ limit: 2 }); return [r.length, r.truncated]; }`,
      fakeAdapter("db", [ORDERS]),
    );
    expect(envelope.result).toEqual([2, true]);
    expect(envelope.evidence[0]!.truncated).toBe(true);
  });
  it("refuses a statement the optimizer expects to be too large, before it runs", async () => {
    const a = fakeAdapter("db", [{ ...ORDERS, estimate: 1_000_000 }]);
    const { exit, envelope } = await go(
      `export default async () => sql\`SELECT id FROM orders\``,
      a,
      { budget: { estimatedRows: 1000 } },
    );
    expect(exit).toBe(EXIT.budget);
    expect(envelope.error?.code).toBe("ESTIMATE_EXCEEDED");
    expect(a.sent.filter((s) => !s.startsWith("explain"))).toEqual([]);
  });
  it("ends the run when the time budget is spent and cancels the statement", async () => {
    const a = fakeAdapter("db", [{ ...ORDERS, delayMs: 3000 }]);
    const { exit, envelope } = await go(
      `export default async () => sql\`SELECT id FROM orders\``,
      a,
      { budget: { seconds: 0.3 } },
    );
    expect(exit).toBe(EXIT.budget);
    expect(envelope.error?.code).toBe("TIME_EXCEEDED");
    expect(a.cancelled).toBeGreaterThan(0);
  });
  it("refuses a result larger than the result budget", async () => {
    const { exit, envelope } = await go(
      `export default async () => "x".repeat(5000)`,
      fakeAdapter("db", []),
      { budget: { resultBytes: 1000 } },
    );
    expect(exit).toBe(EXIT.budget);
    expect(envelope.result).toBeUndefined();
  });
});

describe("propose and apply", () => {
  const rows = [
    { id: 1, status: "open" },
    { id: 2, status: "open" },
  ];
  const rules = [
    { match: /^UPDATE orders/, rows },
    { match: /^SELECT \* FROM orders/, rows },
  ];
  const script = `export default async (a) => { const c = await propose(sql\`UPDATE orders SET status = \${"x"} WHERE id < \${3}\`); return a.apply ? await apply(c) : c; }`;

  it("proposes in propose mode and reports the change", async () => {
    const { exit, envelope } = await go(
      script,
      fakeAdapter("db", rules, { writer: true }),
      { mode: "propose", args: {} },
    );
    expect(exit).toBe(EXIT.ok);
    expect(envelope.changes).toEqual([
      expect.objectContaining({
        verb: "UPDATE",
        table: "orders",
        affected: 2,
        applied: false,
      }),
    ]);
  });
  it("needs the token approved, and applies a change once", async () => {
    const first = await go(script, fakeAdapter("db", rules, { writer: true }), {
      mode: "apply",
      args: { apply: true },
    });
    expect(first.exit).toBe(EXIT.approval);
    const token = first.envelope.changes[0]!.token;
    const ok = await go(script, fakeAdapter("db", rules, { writer: true }), {
      mode: "apply",
      args: { apply: true },
      approve: [token],
    });
    expect(ok.exit).toBe(EXIT.ok);
    expect(ok.envelope.changes[0]!.applied).toBe(true);
    const twice = await go(
      `export default async () => { const c = await propose(sql\`UPDATE orders SET status = \${"x"} WHERE id < \${3}\`); await apply(c); return apply(c); }`,
      fakeAdapter("db", rules, { writer: true }),
      { mode: "apply", approve: [token] },
    );
    expect(twice.exit).toBe(EXIT.approval);
    expect(twice.envelope.error?.message).toMatch(/already applied/);
  });
  it("binds the token to the rows, so changed data gives a new token", async () => {
    const a = await go(script, fakeAdapter("db", rules, { writer: true }), {
      mode: "propose",
      args: {},
    });
    const changed = [
      {
        match: /^UPDATE orders/,
        rows: [
          { id: 1, status: "open" },
          { id: 2, status: "returned" },
        ],
      },
      rules[1]!,
    ];
    const b = await go(script, fakeAdapter("db", changed, { writer: true }), {
      mode: "propose",
      args: {},
    });
    expect(a.envelope.changes[0]!.token).not.toBe(b.envelope.changes[0]!.token);
  });
  it("refuses propose on a source with no writer", async () => {
    const { exit } = await go(script, fakeAdapter("db", rules), {
      mode: "propose",
      args: {},
    });
    expect(exit).toBe(EXIT.refused);
  });
});

describe("the journal", () => {
  const runsDir = join(tmp, "runs");
  const script = withMeta(
    `export default async () => { const [a, b] = await parallel([() => sql\`SELECT id FROM orders\`, () => sql\`SELECT id FROM nope\`]); return [a.length, b]; }`,
  );
  const rules = [
    ORDERS,
    {
      match: /FROM nope/,
      error: { code: "UNKNOWN_TABLE" as const, message: "no table nope" },
    },
  ];

  it("keeps a private run folder, and a replay sends nothing and gives the same result", async () => {
    const first = await go(script, fakeAdapter("db", rules), { runsDir });
    const id = first.envelope.run.id;
    expect(statSync(join(runsDir, id)).mode & 0o777).toBe(0o700);
    for (const f of readdirSync(join(runsDir, id))) {
      const st = statSync(join(runsDir, id, f));
      expect(st.mode & 0o777, f).toBe(st.isDirectory() ? 0o700 : 0o600);
    }
    const replayed = await run({
      script,
      sources: { db: { connect: () => Promise.reject(new Error("no")) } },
      runsDir,
      replay: id,
      progress: () => {},
    });
    expect(replayed.exit).toBe(EXIT.ok);
    expect(replayed.envelope.result).toEqual(first.envelope.result);
    expect(replayed.envelope.run.replay).toBe(true);
  });
  it("answers unchanged calls from the journal on resume, and runs failed calls again", async () => {
    const first = await go(script, fakeAdapter("db", rules), { runsDir });
    const a = fakeAdapter("db", rules);
    const resumed = await go(script, a, {
      runsDir,
      resume: first.envelope.run.id,
    });
    expect(resumed.envelope.result).toEqual(first.envelope.result);
    expect(a.sent).toEqual(["SELECT id FROM nope"]);
    expect(resumed.envelope.evidence.map((e) => e.cached ?? false)).toEqual([
      true,
      false,
    ]);
  });
  it("refuses an artifact name that leaves the run folder", async () => {
    const { exit } = await go(
      `export default async () => save("../../escape", [{ a: 1 }])`,
      fakeAdapter("db", []),
      { runsDir },
    );
    expect(exit).not.toBe(EXIT.ok);
    expect(readdirSync(tmp)).not.toContain("escape.ndjson");
  });
  it("refuses a run id that is not one", async () => {
    const out = await run({
      script,
      sources: { db: { connect: async () => fakeAdapter("db", rules) } },
      runsDir,
      replay: "../etc",
      progress: () => {},
    });
    expect(out.exit).toBe(EXIT.usage);
  });
});
