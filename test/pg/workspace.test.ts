// The workspace against a real PostgreSQL: a cross-source script loads customers from one source and revenue
// from another, joins them in the workspace and returns only the region totals, which must equal the oracle's.
// The two sources are two connections to the same shop; test/mapepire/workspace.test.ts adds pgjdbc and Db2 for i.
//   NF_PGHOST, NF_PGPORT    default 127.0.0.1:54329
//   NF_ADMIN_URL            the admin connection the seed uses
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error: a plain JavaScript module without types
import { seed } from "../../examples/seed.mjs";
import { connectPostgres } from "../../src/adapters/postgres/index.js";
import { loadConfig, resolveSource } from "../../src/cli/config.js";
import { REVENUE_2025 } from "../../src/conformance/oracle.js";
import { EXIT } from "../../src/runtime/errors.js";
import { run } from "../../src/runtime/run.js";

const root = new URL("../../", import.meta.url).pathname;
const adminUrl =
  process.env.NF_ADMIN_URL ??
  `postgres://postgres:nf-admin-dev@${process.env.NF_PGHOST ?? "127.0.0.1"}:${process.env.NF_PGPORT ?? "54329"}/${process.env.NF_PGDATABASE ?? "shop"}`;
const shop = resolveSource(
  loadConfig(join(root, "examples", "nf.yaml")),
  "shop",
);
const reader = { ...shop, writer: undefined };
const validate = new Ajv2020({ strict: false }).compile(
  JSON.parse(readFileSync(join(root, "spec", "envelope.schema.json"), "utf8")),
);

/** The design's cross-source script: neither query is awaited, so their rows go from each source to the workspace. */
export const CROSS_SOURCE = `export const meta = { name: "cross-source", description: "revenue by region, joined in the workspace", sources: "many" };
export default async function (args) {
  const crm = source(args.customers), books = source(args.orders);
  const from = \`\${args.year}-01-01\`, to = \`\${args.year + 1}-01-01\`;
  const customers = crm.sql\`
    SELECT c.id, r.name AS region
    FROM customers c JOIN regions r ON r.id = c.region_id\`;
  const revenue = books.sql\`
    SELECT o.customer_id, \${books.sql.decimal(books.sql\`SUM(l.amount)\`, 2)} AS revenue
    FROM order_lines l JOIN orders o ON o.id = l.order_id
    WHERE o.order_date >= \${from} AND o.order_date < \${to}
    GROUP BY o.customer_id\`;
  await parallel([
    () => local.table("customers", customers),
    () => local.table("revenue", revenue),
  ]);
  const rows = await local.sql\`
    SELECT c.region, \${local.sql.decimal(local.sql\`SUM(v.revenue)\`, 2)} AS revenue
    FROM revenue v JOIN customers c ON c.id = v.customer_id
    GROUP BY 1 ORDER BY 1\`;
  return Object.fromEntries(rows.map((r) => [r.region, r.revenue]));
}`;

beforeAll(async () => {
  await seed(adminUrl);
}, 60_000);

describe("the workspace on PostgreSQL", () => {
  it("joins customers from one source with revenue from another, and returns only the oracle's totals", async () => {
    const { exit, envelope } = await run({
      script: CROSS_SOURCE,
      args: { customers: "crm", orders: "books", year: 2025 },
      sources: {
        crm: { connect: () => connectPostgres({ ...reader, name: "crm" }) },
        books: { connect: () => connectPostgres({ ...reader, name: "books" }) },
      },
      runsDir: null,
      progress: () => {},
    });
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    expect(validate(envelope), JSON.stringify(validate.errors)).toBe(true);
    expect(envelope.result).toEqual(REVENUE_2025);
    expect((envelope.result as Record<string, string>).Central).toBe(
      "1463915.10",
    );
    // Two loads, each a sql entry on its source and a load entry naming it, and one workspace statement.
    const loads = envelope.evidence.filter((e) => e.kind === "load");
    expect(loads.map((e) => e.table).sort()).toEqual(["customers", "revenue"]);
    for (const l of loads)
      expect(envelope.evidence.find((e) => e.ref === l.from)?.source).toBe(
        l.table === "customers" ? "crm" : "books",
      );
    expect(loads.find((l) => l.table === "customers")?.rows).toBe(2000);
    const ws = envelope.evidence.filter(
      (e) => e.source === "local" && e.kind === "sql",
    );
    expect(ws.map((e) => e.rows)).toEqual([5]);
    // Every row read from a source counts, and only five rows entered the sandbox.
    expect(envelope.budget.rows.spent).toBe(
      2000 + loads.find((l) => l.table === "revenue")!.rows! + 5,
    );
  }, 60_000);

  it("refuses a write in local.sql in apply mode as in observe mode, and leaves the sources unread by it", async () => {
    const { exit, envelope } = await run({
      script: `export const meta = { name: "ws-write", description: "a write in the workspace" };
export default async () => { await local.table("r", sql\`SELECT id, name FROM regions\`); return local.sql\`DELETE FROM r\`; }`,
      sources: { shop: { connect: () => connectPostgres(shop) } },
      mode: "apply",
      runsDir: null,
      progress: () => {},
    });
    expect([exit, envelope.error?.code]).toEqual([EXIT.refused, "READ_ONLY"]);
  }, 60_000);
});
