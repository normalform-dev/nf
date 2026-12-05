// Catalog content against a real PostgreSQL: the gate item of phase 3. catalog.search finds a column of the seeded
// shop by part of its name, and catalog.sample and catalog.profile count against the rows budget, so that a run whose
// rows budget is too small stops with BUDGET_EXCEEDED. The profile's figures are checked against the admin connection.
//   NF_PGHOST, NF_PGPORT    default 127.0.0.1:54329
//   NF_ADMIN_URL            the admin connection the seed uses
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectPostgres } from "../../src/adapters/postgres/index.js";
import { loadConfig, resolveSource } from "../../src/cli/config.js";
import { EXIT } from "../../src/runtime/errors.js";
import { type RunOptions, run } from "../../src/runtime/run.js";
// @ts-expect-error: a plain JavaScript module without types
import { seed } from "../../examples/seed.mjs";

const root = new URL("../../", import.meta.url).pathname;
const adminUrl =
  process.env.NF_ADMIN_URL ??
  `postgres://postgres:nf-admin-dev@${process.env.NF_PGHOST ?? "127.0.0.1"}:${process.env.NF_PGPORT ?? "54329"}/${process.env.NF_PGDATABASE ?? "shop"}`;
const shop = resolveSource(
  loadConfig(join(root, "examples", "nf.yaml")),
  "shop",
);
const validate = new Ajv2020({ strict: false }).compile(
  JSON.parse(readFileSync(join(root, "spec", "envelope.schema.json"), "utf8")),
);
const admin = new pg.Client({ connectionString: adminUrl });
const META = `export const meta = { name: "pg-catalog-content", description: "catalog content against a real server" };\n`;

async function go(body: string, extra: Partial<RunOptions> = {}) {
  const out = await run({
    script: META + body,
    sources: { shop: { connect: () => connectPostgres(shop) } },
    runsDir: null,
    progress: () => {},
    ...extra,
  });
  expect(validate(out.envelope), JSON.stringify(validate.errors)).toBe(true);
  return out;
}
/** The rows the run's statements returned, which is what the rows meter counts. */
const statementRows = (e: { evidence: { kind: string; rows?: number }[] }) =>
  e.evidence
    .filter((x) => x.kind === "sql")
    .reduce((a, x) => a + (x.rows ?? 0), 0);

beforeAll(async () => {
  await admin.connect();
  await seed(adminUrl);
}, 60_000);
afterAll(async () => {
  await admin.end();
});

describe("the gate: catalog content on the seeded shop", () => {
  it("catalog.search finds a column of the seeded shop by part of its name", async () => {
    const { exit, envelope } = await go(
      "export default async () => [...await catalog.search('_DAT')]",
    );
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    expect(envelope.result).toEqual([
      {
        source: "shop",
        kind: "column",
        schema: "public",
        table: "customers",
        column: "signup_date",
        text: "signup_date",
      },
      {
        source: "shop",
        kind: "column",
        schema: "public",
        table: "orders",
        column: "order_date",
        text: "order_date",
      },
    ]);
    expect(envelope.evidence).toMatchObject([
      { kind: "catalog", statement: 'catalog.search("_DAT")', rows: 2 },
    ]);
    expect(envelope.budget.rows.spent).toBe(2);
  });

  it("catalog.search finishes on a schema with more tables than the statement budget, and costs one statement", async () => {
    const names = Array.from({ length: 250 }, (_, i) => `nf_extra_${i}`);
    try {
      await admin.query(
        names.map((n) => `CREATE TABLE public.${n} (c integer)`).join("; "),
      );
      const { exit, envelope } = await go(
        "export default async () => [...await catalog.search('signup')].map((r) => r.column)",
      );
      expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
      expect(envelope.result).toEqual(["signup_date"]);
      expect(envelope.budget.statements.spent).toBe(1);
    } finally {
      await admin.query(
        names.map((n) => `DROP TABLE IF EXISTS public.${n}`).join("; "),
      );
    }
  }, 60_000);

  it("a sample after a search names the table without its schema and does not look it up again", async () => {
    const { exit, envelope } = await go(
      "export default async () => { await catalog.search('signup'); await catalog.sample('orders', 1); }",
    );
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    // The search's own statement and the sample's statement.
    expect(envelope.budget.statements.spent).toBe(2);
  });

  it("catalog.sample counts its rows against the rows budget", async () => {
    const { exit, envelope } = await go(
      "export default async () => { const r = await catalog.sample('orders', 7); return [r.length, r.ref]; }",
    );
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    expect(envelope.result).toEqual([7, "q1"]);
    expect(envelope.evidence).toMatchObject([
      {
        kind: "sql",
        label: 'catalog.sample("orders", 7)',
        statement: 'SELECT * FROM "public"."orders" LIMIT 7',
        rows: 7,
      },
    ]);
    expect(envelope.budget.rows.spent).toBe(7);
  });

  it("catalog.profile counts every row its statements return, and its figures match the database's", async () => {
    const { exit, envelope } = await go(
      "export default async () => [...await catalog.profile('orders')]",
    );
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    const rows = envelope.result as {
      column: string;
      rows: number;
      nullShare: number;
      distinct: number;
      min: unknown;
      max: unknown;
      top: { value: unknown; count: number }[];
    }[];
    expect(rows.map((r) => r.column)).toEqual([
      "id",
      "customer_id",
      "order_date",
      "status",
    ]);
    const oracle = (
      await admin.query(
        `SELECT count(DISTINCT customer_id)::int AS customers, min(order_date)::text AS first, max(order_date)::text AS last FROM orders`,
      )
    ).rows[0];
    const statuses = (
      await admin.query(
        `SELECT status AS value, count(*)::int AS count FROM orders GROUP BY status ORDER BY 2 DESC, 1`,
      )
    ).rows;
    expect(rows[0]).toMatchObject({
      rows: 20000,
      nullShare: 0,
      distinct: 20000,
      min: 1,
      max: 20000,
    });
    expect(rows[1]).toMatchObject({ distinct: oracle.customers });
    expect(rows[2]).toMatchObject({ min: oracle.first, max: oracle.last });
    expect(rows[3]).toMatchObject({
      distinct: 3,
      min: "open",
      max: "shipped",
      top: statuses,
    });
    // One catalog entry for the profile and one sql entry per column; the meter counts the statements' rows.
    expect(envelope.evidence.map((e) => e.kind)).toEqual([
      "catalog",
      "sql",
      "sql",
      "sql",
      "sql",
    ]);
    expect(envelope.budget.rows.spent).toBe(statementRows(envelope));
    expect(envelope.budget.rows.spent).toBe(5 + 5 + 5 + 3);
  }, 60_000);

  it("a run whose rows budget is too small stops with BUDGET_EXCEEDED, for a sample and for a profile", async () => {
    const sample = await go(
      "export default async () => catalog.sample('orders', 50)",
      { budget: { rows: 20 } },
    );
    expect([sample.exit, sample.envelope.error?.code]).toEqual([
      EXIT.budget,
      "BUDGET_EXCEEDED",
    ]);
    const profile = await go(
      "export default async () => catalog.profile('orders')",
      { budget: { rows: 12 } },
    );
    expect([profile.exit, profile.envelope.error?.code]).toEqual([
      EXIT.budget,
      "BUDGET_EXCEEDED",
    ]);
    expect(profile.envelope.budget.rows.spent).toBeLessThanOrEqual(12);
    // The search, sample and profile together need 2 + 7 + 18 rows: one fewer and the run stops.
    const all =
      "export default async () => { await catalog.search('_dat'); await catalog.sample('orders', 7); return (await catalog.profile('orders')).length; }";
    expect((await go(all, { budget: { rows: 27 } })).envelope.result).toBe(4);
    const short = await go(all, { budget: { rows: 26 } });
    expect([short.exit, short.envelope.error?.code]).toEqual([
      EXIT.budget,
      "BUDGET_EXCEEDED",
    ]);
  }, 60_000);

  it("profiles a column of every portable type without an error, and an empty table", async () => {
    await admin.query("DROP TABLE IF EXISTS profile_probe, profile_empty");
    await admin.query(
      `CREATE TABLE profile_probe (b boolean, j json, jb jsonb, by bytea, a integer[], u uuid, d numeric(10, 2), t text, ts timestamptz, f double precision)`,
    );
    await admin.query(`INSERT INTO profile_probe VALUES
      (true, '{"x": 1}', '{"x": 1}', '\\x01', '{1,2}', 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', 1.50, 'x', '2026-01-01T00:00:00Z', 0.5),
      (false, '[1]', '[1]', '\\x02', '{3}', 'b0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', 2.25, 'x', '2026-01-02T00:00:00Z', 1.5),
      (NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`);
    await admin.query("CREATE TABLE profile_empty (id integer, name text)");
    await admin.query(
      "GRANT SELECT ON profile_probe, profile_empty TO nf_reader",
    );
    try {
      const { exit, envelope } = await go(
        "export default async () => [[...await catalog.profile('profile_probe')], [...await catalog.profile('profile_empty')]]",
      );
      expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
      const [probe, empty] = envelope.result as Record<string, unknown>[][];
      const by = Object.fromEntries(probe!.map((r) => [r.column, r]));
      expect(probe!.map((r) => [r.column, r.error])).toEqual(
        ["b", "j", "jb", "by", "a", "u", "d", "t", "ts", "f"].map((c) => [
          c,
          null,
        ]),
      );
      for (const r of probe!)
        expect(r).toMatchObject({ rows: 3, nullShare: 1 / 3 });
      expect(by.b).toMatchObject({
        distinct: 2,
        min: null,
        max: null,
        top: [
          { value: false, count: 1 },
          { value: true, count: 1 },
          { value: null, count: 1 },
        ],
      });
      for (const c of ["j", "jb", "by", "a"])
        expect([c, by[c]!.distinct, by[c]!.top]).toEqual([c, null, []]);
      // PostgreSQL has no MIN or MAX for a uuid, so it gets its most common values but no range.
      expect(by.u).toMatchObject({
        distinct: 2,
        min: null,
        max: null,
        top: expect.arrayContaining([{ value: null, count: 1 }]),
      });
      expect(by.d).toMatchObject({ distinct: 2, min: "1.50", max: "2.25" });
      expect(by.t).toMatchObject({
        distinct: 1,
        min: "x",
        max: "x",
        top: [
          { value: "x", count: 2 },
          { value: null, count: 1 },
        ],
      });
      expect(by.ts).toMatchObject({
        distinct: 2,
        min: "2026-01-01T00:00:00Z",
        max: "2026-01-02T00:00:00Z",
      });
      expect(by.f).toMatchObject({ distinct: 2, min: 0.5, max: 1.5 });
      expect(empty).toEqual([
        expect.objectContaining({
          column: "id",
          rows: 0,
          nullShare: null,
          distinct: 0,
          min: null,
          max: null,
          top: [],
          error: null,
        }),
        expect.objectContaining({
          column: "name",
          rows: 0,
          nullShare: null,
          distinct: 0,
          top: [],
          error: null,
        }),
      ]);
    } finally {
      await admin.query("DROP TABLE IF EXISTS profile_probe, profile_empty");
    }
  }, 60_000);

  it("sends the profile's statements with trace tags, and keeps them untagged in the evidence", async () => {
    const { exit, envelope } = await go(
      "export default async () => (await catalog.profile('regions')).map((r) => r.distinct)",
      { traceTags: true },
    );
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    expect(envelope.result).toEqual([5, 5]);
    for (const e of envelope.evidence.filter((x) => x.kind === "sql"))
      expect(e.statement).not.toContain("nf_run");
  });
});
