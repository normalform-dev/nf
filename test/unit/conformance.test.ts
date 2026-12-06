// The conformance kit: its oracle against the seed's generator, the gate of phase 1 for the fake adapter in shop
// mode and for the SQLite example connector installed as a package, what a failure reports, `nf adapter test`
// and the envelope's proven or declared level. Two fixes from the runtime's pull request are tested here too:
// `nf catalog` and `nf types` check the contract version, and the host refuses a phase that is not a string.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error: a plain JavaScript module without types
import { generate } from "../../examples/seed.mjs";
import {
  CASE_LIST,
  runConformance,
  SLOW_STATEMENT,
} from "../../src/conformance/index.js";
import * as O from "../../src/conformance/oracle.js";
import { EXIT } from "../../src/runtime/errors.js";
import { NF_GITIGNORE } from "../../src/runtime/nf-dir.js";
import { run } from "../../src/runtime/run.js";
import {
  type Fake,
  fakeAdapter,
  opts,
  type Rule,
  shopDatabase,
} from "./fake.js";
import { cli, installSqliteExample, root } from "./packed.js";

const shop = shopDatabase();
const tmp = mkdtempSync(join(tmpdir(), "nf-conformance-"));
afterAll(() => {
  shop.close();
  rmSync(tmp, { recursive: true, force: true });
});
/** The suite's slow statement never finishes on the fake: SQLite would block the event loop, so a rule holds it. */
const SLOW: Rule = {
  match: new RegExp(SLOW_STATEMENT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
  delayMs: 3_600_000,
};
const failures = <T extends { status: string }>(r: { cases: T[] }) =>
  r.cases.filter((c) => c.status === "fail");

/** Run the built CLI in a folder and parse the one JSON document on stdout. */
function nf(cwd: string, ...args: string[]) {
  const r = spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: "utf8",
  });
  let doc: Record<string, any>;
  try {
    doc = JSON.parse(r.stdout);
  } catch {
    throw new Error(
      `stdout is not one JSON document: ${r.stdout}\nstderr: ${r.stderr}`,
    );
  }
  return { exit: r.status, doc };
}

describe("the oracle", () => {
  it("holds the values that examples/seed.mjs generates", () => {
    const d = generate() as Record<string, (string | number)[][]>;
    expect(
      Object.fromEntries(Object.entries(d).map(([k, v]) => [k, v.length])),
    ).toEqual(O.COUNTS);
    const in2025 = (date: unknown) =>
      String(date) >= "2025-01-01" && String(date) < "2026-01-01";
    const orders = new Map(d.orders!.map((o) => [o[0], o]));
    const customers = new Map(d.customers!.map((c) => [c[0], c]));
    const regions = new Map(d.regions!.map((r) => [r[0], r[1]]));
    const months = new Map<string, { cents: number; orders: Set<unknown> }>();
    for (const [, orderId, , , amount] of d.order_lines!) {
      const o = orders.get(orderId)!;
      if (!in2025(o[2])) continue;
      const key = `${regions.get(customers.get(o[1])![2])}|${String(o[2]).slice(0, 7)}`;
      const m = months.get(key) ?? { cents: 0, orders: new Set() };
      m.cents += Math.round(Number(amount) * 100);
      m.orders.add(orderId);
      months.set(key, m);
    }
    const byRegion: Record<string, number> = {};
    for (const [key, m] of months)
      byRegion[key.split("|")[0]!] =
        (byRegion[key.split("|")[0]!] ?? 0) + m.cents;
    expect(
      Object.fromEntries(
        Object.entries(byRegion).map(([k, v]) => [k, (v / 100).toFixed(2)]),
      ),
    ).toEqual(O.REVENUE_2025);
    expect(months.size).toBe(O.REGION_MONTHS_2025);
    const first = [...months.keys()].sort()[0]!;
    expect({
      region: first.split("|")[0],
      month: first.split("|")[1],
      orders: months.get(first)!.orders.size,
      revenue: (months.get(first)!.cents / 100).toFixed(2),
    }).toEqual(O.FIRST_MONTH_2025);
    expect(
      d.orders!.filter((o) => o[3] === "open" && in2025(o[2])).length,
    ).toBe(O.OPEN_ORDERS_2025);
    expect(d.order_lines![0]).toEqual([
      O.ORDER_LINE_1.id,
      O.ORDER_LINE_1.order_id,
      O.ORDER_LINE_1.sku,
      O.ORDER_LINE_1.quantity,
      O.ORDER_LINE_1.amount,
    ]);
    expect(d.orders![0]).toEqual([
      O.ORDER_1.id,
      O.ORDER_1.customer_id,
      O.ORDER_1.order_date,
      O.ORDER_1.status,
    ]);
    expect(d.customers![O.CUSTOMER_42.id - 1]!.slice(0, 2)).toEqual([
      O.CUSTOMER_42.id,
      O.CUSTOMER_42.name,
    ]);
    for (const o of [O.CHANGE_ORDER, O.LEDGER_ORDER])
      expect(
        d.orders![o.id - 1]!.slice(0, 1).concat(d.orders![o.id - 1]![3]!),
      ).toEqual([o.id, o.status]);
  });
});

describe("the fake adapter in shop mode", () => {
  it("passes the suite at the level its card states", async () => {
    const report = await runConformance({
      connect: async () => fakeAdapter("shop", [SLOW], { shop }),
    });
    expect(failures(report)).toEqual([]);
    expect(report).toMatchObject({
      engine: "fake-sqlite",
      contract: "1.0",
      declared: 3,
      tested: 3,
      reached: 3,
      ok: true,
    });
    expect(report.cases.map((c) => c.id)).toEqual(CASE_LIST.map((c) => c.id));
    // Its card lists a routine and session statements, so the guard cases run; SQLite gives no error position.
    expect(report.counts).toEqual({
      pass: CASE_LIST.length,
      fail: 0,
      skipped: 0,
    });
    expect(report.cases.find((c) => c.id === "errors.position")?.message).toBe(
      "the adapter gave no position, which the contract allows",
    );
  }, 120_000);

  it("leaves the shop as it found it", async () => {
    const a = fakeAdapter("shop", [], { shop });
    try {
      const status = async (id: number) =>
        (
          await a.execute("SELECT status FROM orders WHERE id = ?", [id], {
            maxRows: 1,
            timeoutMs: 5000,
          })
        ).rows[0]?.status;
      expect(await status(O.CHANGE_ORDER.id)).toBe(O.CHANGE_ORDER.status);
      expect(await status(O.LEDGER_ORDER.id)).toBe(O.LEDGER_ORDER.status);
    } finally {
      await a.close();
    }
  });

  it("skips the cases above the level tested, and they do not count", async () => {
    const report = await runConformance({
      connect: async () => fakeAdapter("shop", [SLOW], { shop }),
      level: 2,
    });
    expect(report).toMatchObject({
      declared: 3,
      tested: 2,
      reached: 2,
      ok: false,
    });
    const above = report.cases.filter((c) => c.level === 3);
    expect(above.length).toBeGreaterThan(0);
    for (const c of above)
      expect(c).toMatchObject({
        status: "skipped",
        message: "level 3 is above the level tested, 2",
      });
  }, 120_000);

  it("names the adapter function behind a failure, and stops the level reached below it", async () => {
    // An adapter that reports a missing column as OTHER fails the error case of level 1.
    const wrong: Rule = {
      match: /nf_no_such_column/,
      error: { code: "OTHER", message: "no such column: nf_no_such_column" },
    };
    const adapters: Fake[] = [];
    const report = await runConformance({
      connect: async () =>
        adapters[
          adapters.push(fakeAdapter("shop", [SLOW, wrong], { shop })) - 1
        ]!,
    });
    expect(failures(report)).toEqual([
      expect.objectContaining({
        id: "errors.common",
        level: 1,
        status: "fail",
        behind: "execute (error codes)",
        message: expect.stringContaining('failed with "OTHER"'),
      }),
    ]);
    expect(report).toMatchObject({ declared: 3, reached: 0, ok: false });
    // The level 3 cases write through the writer and could no longer count, so they do not run.
    for (const c of report.cases.filter((c) => c.level === 3))
      expect(c).toMatchObject({
        status: "skipped",
        message:
          "a level 1 case failed, so the level 3 cases, which write through the writer, did not run",
      });
    expect(
      adapters
        .flatMap((a) => a.sent)
        .filter((t) => /^\s*UPDATE orders SET status = \?/.test(t)),
    ).toEqual([]);
  }, 120_000);

  it("refuses DENIED as proof that the engine refuses a write, and a level 2 card whose read-only rests on the account", async () => {
    // The engine refuses nothing here: every write is answered DENIED, as for an account that lacks the grants.
    const denied: Rule = {
      match: /^\s*(UPDATE|DELETE|INSERT|CREATE)\b/,
      error: { code: "DENIED", message: "permission denied" },
    };
    const features = fakeAdapter("x", [], { shop }).card.features;
    const level2 =
      (readOnly: "connection" | "identity", rules: Rule[]) => async () =>
        fakeAdapter("shop", [SLOW, ...rules], {
          shop,
          card: { level: 2, features: { ...features, readOnly } },
        });

    const identity = await runConformance({
      connect: level2("identity", [denied]),
    });
    expect(identity).toMatchObject({ declared: 2, reached: 1, ok: false });
    expect(failures(identity)).toEqual([
      expect.objectContaining({
        id: "readOnly.writes",
        message: expect.stringContaining('features.readOnly "identity"'),
      }),
    ]);

    const connection = await runConformance({
      connect: level2("connection", [denied]),
    });
    expect(connection).toMatchObject({ declared: 2, reached: 1, ok: false });
    expect(failures(connection)).toEqual([
      expect.objectContaining({
        id: "readOnly.writes",
        message: expect.stringContaining("failed with DENIED"),
      }),
    ]);

    // The same card passes when the engine itself refuses the write, which the fake's query_only connection does.
    expect(
      await runConformance({ connect: level2("connection", []) }),
    ).toMatchObject({ declared: 2, reached: 2, ok: true });
  }, 120_000);

  it("fails a statement that outlives its deadline, and a card that claims more than the adapter does", async () => {
    const report = await runConformance({
      connect: async () => {
        const a = fakeAdapter("shop", [SLOW], {
          shop,
          card: {
            features: {
              ...fakeAdapter("x", [], { shop }).card.features,
              rowEstimate: true,
            },
          },
        });
        // The adapter ignores the deadline: it answers only when cancelled, which the case does after it gives up.
        const execute = a.execute;
        a.execute = (text, params, o) =>
          execute(
            text,
            params,
            text === SLOW_STATEMENT ? { ...o, timeoutMs: 3_600_000 } : o,
          );
        return a;
      },
    });
    expect(failures(report).map((c) => [c.id, c.behind])).toEqual([
      ["execute.deadline", "execute (timeoutMs)"],
      ["explain", "explain, card.features.rowEstimate"],
    ]);
    expect(failures(report)[0]!.message).toMatch(/did not answer within/);
    expect(report.reached).toBe(0);
  }, 120_000);

  it("tests cancel on one statement when the adapter refuses a second, unless its card claims concurrent statements", async () => {
    const busy = (concurrentStatements: boolean) => async () => {
      const a = fakeAdapter("shop", [SLOW], {
        shop,
        card: {
          features: {
            ...fakeAdapter("x", [], { shop }).card.features,
            concurrentStatements,
          },
        },
      });
      const execute = a.execute;
      let running = 0;
      a.execute = async (text, params, o) => {
        if (text !== SLOW_STATEMENT) return execute(text, params, o);
        if (running > 0)
          throw Object.assign(new Error("a statement is already running"), {
            code: "OTHER",
          });
        running++;
        try {
          return await execute(text, params, o);
        } finally {
          running--;
        }
      };
      return a;
    };
    const one = await runConformance({ connect: busy(false), level: 2 });
    expect(failures(one)).toEqual([]);
    expect(one.cases.find((c) => c.id === "cancel.byCall")?.message).toMatch(
      /refused a second statement while one ran/,
    );
    const claims = await runConformance({ connect: busy(true), level: 2 });
    expect(failures(claims).map((c) => [c.id, c.behind])).toEqual([
      ["cancel.byCall", "cancel(callId)"],
    ]);
    expect(failures(claims)[0]!.message).toMatch(
      /states features.concurrentStatements/,
    );
  }, 120_000);
});

describe("a database that is not the seeded shop", () => {
  const writes = (sent: string[]) =>
    sent.filter((t) => /\b(UPDATE|DELETE|INSERT|CREATE)\b/i.test(t));

  it("stops the suite with NOT_SEEDED after reads alone, on the default fake", async () => {
    const adapters: Fake[] = [];
    const suite = runConformance({
      connect: async () =>
        adapters[
          adapters.push(
            fakeAdapter("db", [{ match: /./, rows: [] }], { writer: true }),
          ) - 1
        ]!,
    });
    await expect(suite).rejects.toMatchObject({
      code: "NOT_SEEDED",
      message: expect.stringMatching(
        /^source db: the database does not hold the seeded shop, so the conformance suite sent nothing that could write: regions has undefined rows/,
      ),
    });
    expect(adapters).toHaveLength(1);
    expect(adapters[0]!.closed).toBe(true);
    expect(adapters[0]!.sent.length).toBeGreaterThan(0);
    expect(adapters[0]!.sent.every((t) => /^SELECT /.test(t))).toBe(true);
  });

  it("leaves rows it did not write as they were, and writes nothing", async () => {
    const own = shopDatabase();
    const db = new DatabaseSync(own.uri);
    try {
      db.exec(
        `UPDATE customers SET name = 'Real Customer' WHERE id = ${O.CUSTOMER_42.id}`,
      );
      db.exec(
        `UPDATE orders SET status = 'held' WHERE id IN (${O.CHANGE_ORDER.id}, ${O.LEDGER_ORDER.id})`,
      );
      const adapters: Fake[] = [];
      const suite = runConformance({
        connect: async () =>
          adapters[
            adapters.push(fakeAdapter("shop", [SLOW], { shop: own })) - 1
          ]!,
      });
      await expect(suite).rejects.toMatchObject({
        code: "NOT_SEEDED",
        message: expect.stringContaining(
          'customer 42 is [{"name":"Real Customer"}]',
        ),
      });
      await expect(suite).rejects.toMatchObject({
        message: expect.stringContaining(
          'order 7 has the status "held", and the shop gives it "shipped"',
        ),
      });
      expect(writes(adapters.flatMap((a) => a.sent))).toEqual([]);
      expect(
        db
          .prepare(
            "SELECT id, status FROM orders WHERE id IN (7, 8) ORDER BY id",
          )
          .all(),
      ).toEqual([
        { id: 7, status: "held" },
        { id: 8, status: "held" },
      ]);
    } finally {
      db.close();
      own.close();
    }
  });

  it("is a seeded shop when an order holds a marker an earlier run left, which the suite resets", async () => {
    const own = shopDatabase();
    const db = new DatabaseSync(own.uri);
    try {
      db.exec(
        `UPDATE orders SET status = 'nf_apply' WHERE id = ${O.CHANGE_ORDER.id}`,
      );
      const report = await runConformance({
        connect: async () => fakeAdapter("shop", [SLOW], { shop: own }),
      });
      expect(failures(report)).toEqual([]);
      expect(report).toMatchObject({ declared: 3, reached: 3, ok: true });
      expect(
        db
          .prepare("SELECT status FROM orders WHERE id = ?")
          .get(O.CHANGE_ORDER.id),
      ).toEqual({ status: O.CHANGE_ORDER.status });
    } finally {
      db.close();
      own.close();
    }
  }, 120_000);
});

describe("the host refuses a call option of the wrong type", () => {
  it("refuses .opts({ phase }) that is not a string with BAD_ARGS, and keeps it out of the evidence", async () => {
    const a = fakeAdapter("db", [{ match: /./, rows: [{ n: 1 }] }]);
    const { exit, envelope } = await run(
      opts(
        "export default async () => sql`SELECT 1 AS n`.opts({ phase: 42 })",
        a,
      ),
    );
    expect(exit).toBe(EXIT.usage);
    expect(envelope.error).toMatchObject({
      code: "BAD_ARGS",
      ref: "q1",
      message: ".opts({ phase }): the phase is a string, not 42",
    });
    expect(envelope.evidence[0]!.phase).toBeNull();
    expect(a.sent).toEqual([]);
  });

  it("refuses a label that is not a string", async () => {
    const a = fakeAdapter("db", [{ match: /./, rows: [{ n: 1 }] }]);
    const { exit, envelope } = await run(
      opts(
        "export default async () => sql`SELECT 1 AS n`.opts({ label: { x: 1 } })",
        a,
      ),
    );
    expect(exit).toBe(EXIT.usage);
    expect(envelope.error).toMatchObject({
      code: "BAD_ARGS",
      message: '.opts({ label }): the label is a string, not {"x":1}',
    });
  });

  it("still takes a string phase from .opts, and the current phase when .opts gives none", async () => {
    const a = fakeAdapter("db", [{ match: /./, rows: [{ n: 1 }] }]);
    const script =
      'export default async () => { phase("one"); await sql`SELECT 1 AS n`.opts({ phase: "two" }); await sql`SELECT 2 AS n`.opts({ phase: undefined }); return 1; }';
    const { exit, envelope } = await run(opts(script, a));
    expect(exit).toBe(EXIT.ok);
    expect(envelope.evidence.map((e) => e.phase)).toEqual(["two", "one"]);
  });
});

describe("nf catalog and nf types check the contract version", () => {
  const dir = join(tmp, "contract");
  beforeAll(() => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ type: "module" }),
    );
    writeFileSync(
      join(dir, "v2.js"),
      `
export default async function connect() {
  const card = { contract: "2.0", engine: "v2", version: "1", level: 2, parameters: { style: "question" },
    identifiers: { quote: '"', unquotedFold: "lower" }, limit: "limit", catalog: "none",
    features: { describe: true, describeExpressionTypes: true, exactDecimal: true, rowEstimate: false, returning: false, readOnly: "identity", concurrentStatements: true },
    guard: { sideEffectRoutines: [], sessionStatements: [] }, notes: [] };
  const none = async () => [];
  return {
    name: "db", card, identity: { user: "u", safe: true, canWrite: false, reasons: [] },
    fragments: { bucket: (u, e) => e, decimal: (e) => e },
    describe: none, execute: async () => ({ rows: [], columns: [], truncated: false }), explain: async () => ({ estimatedRows: null, plan: "" }),
    catalog: { schemas: none, tables: none, columns: none, keys: none }, cancel: async () => {}, close: async () => {},
  };
}
`,
    );
    writeFileSync(
      join(dir, "nf.yaml"),
      "sources:\n  db:\n    type: module\n    module: ./v2.js\n",
    );
  }, 300_000);

  it("refuses an adapter of contract 2.0 with ADAPTER_CONTRACT, as a run does", () => {
    for (const args of [["catalog"], ["types", "--out", join(dir, "types")]]) {
      const { exit, doc } = nf(dir, ...args, "--config", join(dir, "nf.yaml"));
      expect(exit, args[0]).toBe(EXIT.usage);
      expect(doc, args[0]).toEqual({
        ok: false,
        error: {
          code: "ADAPTER_CONTRACT",
          message:
            "source db: the adapter implements contract 2.0, and nf supports contract 1.x",
          next: expect.any(String),
          see: "nf guide ADAPTER_CONTRACT",
        },
      });
    }
    expect(existsSync(join(dir, "types"))).toBe(false);
  });
});

describe("the SQLite example connector, installed as a package", () => {
  const project = join(tmp, "project");
  beforeAll(() => installSqliteExample(project, join(tmp, "packs")), 300_000);
  const report = join(project, ".nf", "conformance", "shop.json");
  const revenue = () =>
    nf(
      project,
      "run",
      join(root, "examples", "scripts", "revenue.ts"),
      "--args",
      '{"year":2025}',
      "--no-journal",
      "--quiet",
    );

  it("runs with its level declared until the kit has proven it", () => {
    rmSync(join(project, ".nf"), { recursive: true, force: true });
    const { exit, doc } = revenue();
    expect(exit).toBe(0);
    expect(doc.sources[0].connector).toEqual({
      package: "nf-connector-sqlite",
      version: "0.1.0",
      level: "declared",
    });
  });

  it("passes nf adapter test at the level its card states, through type: module", () => {
    const { exit, doc } = nf(project, "adapter", "test", "shop");
    expect(failures(doc as never)).toEqual([]);
    expect(exit).toBe(0);
    expect(doc).toMatchObject({
      source: "shop",
      connector: { package: "nf-connector-sqlite", version: "0.1.0" },
      engine: "sqlite",
      declared: 1,
      tested: 1,
      reached: 1,
      ok: true,
    });
    // Level 1 runs every case of its level, and the guard case of the routines is skipped: the card lists none.
    expect(
      doc.cases
        .filter((c: { status: string }) => c.status === "skipped")
        .map(
          (c: { id: string; level: number }) =>
            c.id === "guard.routines" || c.level > 1,
        ),
    ).not.toContain(false);
    expect(JSON.parse(readFileSync(report, "utf8"))).toEqual(doc);
    // The report's .nf folder gets a .gitignore that keeps it out of git.
    expect(readFileSync(join(project, ".nf", ".gitignore"), "utf8")).toBe(
      NF_GITIGNORE,
    );
  }, 120_000);

  it("then runs with its level proven, and declared again once the report no longer matches the package", () => {
    expect(revenue().doc.sources[0].connector.level).toBe("proven");
    const kept = readFileSync(report, "utf8");
    try {
      writeFileSync(
        report,
        JSON.stringify({
          ...JSON.parse(kept),
          connector: { package: "nf-connector-sqlite", version: "0.0.9" },
        }),
      );
      expect(revenue().doc.sources[0].connector.level).toBe("declared");
      writeFileSync(
        report,
        JSON.stringify({ ...JSON.parse(kept), reached: 0 }),
      );
      expect(revenue().doc.sources[0].connector.level).toBe("declared");
    } finally {
      writeFileSync(report, kept);
    }
  });

  it("refuses an unknown subcommand and a second source", () => {
    expect(nf(project, "adapter", "check", "shop")).toMatchObject({
      exit: 2,
      doc: { ok: false, error: { code: "USAGE" } },
    });
    expect(
      nf(project, "adapter", "test", "shop", "--source", "shop"),
    ).toMatchObject({ exit: 2, doc: { ok: false, error: { code: "USAGE" } } });
    expect(nf(project, "adapter", "test", "nowhere")).toMatchObject({
      exit: 2,
      doc: { ok: false, error: { code: "NO_SOURCE" } },
    });
  });
});
