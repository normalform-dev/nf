// The workspace across engines: the cross-source script loads customers from PostgreSQL through the native adapter
// and revenue from a second source through the mapepire adapter, joins them in the workspace, and must return the
// oracle's region totals. The second source is PostgreSQL through pgjdbc, which needs the compose container and the
// jars from scripts/build-mapepire.sh, and Db2 for i, which also needs NF_IBMI_TESTS=1 and the shop that
// examples/mapepire/seed-ibmi.mjs loads:
//   NF_IBMI_TESTS=1 node --env-file=.env node_modules/.bin/vitest run test/mapepire/workspace.test.ts
// Add NF_IBMI_SPECIAL=1 when the profile holds *ALLOBJ, *SECADM or *SERVICE, as in gate.test.ts.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { beforeAll, describe, expect, it } from "vitest";
import type { Adapter } from "../../spec/adapter.js";
import { loadConfig, resolveSource } from "../../src/cli/config.js";
import { connectSource } from "../../src/cli/connector.js";
import { REVENUE_2025 } from "../../src/conformance/oracle.js";
import { EXIT } from "../../src/runtime/errors.js";
import { run } from "../../src/runtime/run.js";
// @ts-expect-error: a plain JavaScript module without types
import { seed } from "../../examples/seed.mjs";

const root = new URL("../../", import.meta.url).pathname;
process.env.NF_MAPEPIRE_DIR ??= join(root, ".nf", "mapepire");
const dir = process.env.NF_MAPEPIRE_DIR;
const jars =
  existsSync(join(dir, "mapepire-server.jar")) &&
  existsSync(join(dir, "postgresql.jar"));
const ibmi = process.env.NF_IBMI_TESTS === "1";
const adminUrl =
  process.env.NF_ADMIN_URL ??
  `postgres://postgres:nf-admin-dev@${process.env.NF_PGHOST ?? "127.0.0.1"}:${process.env.NF_PGPORT ?? "54329"}/${process.env.NF_PGDATABASE ?? "shop"}`;
const validate = new Ajv2020({ strict: false }).compile(
  JSON.parse(readFileSync(join(root, "spec", "envelope.schema.json"), "utf8")),
);
const nativeConfig = loadConfig(join(root, "examples", "nf.yaml"));
const mapepireConfig = loadConfig(
  join(root, "examples", "mapepire", "nf.yaml"),
);

function source(cfg: ReturnType<typeof loadConfig>, name: string) {
  const s = resolveSource(cfg, name);
  const special =
    s.allowSpecialAuthorities === true ||
    (s.engine === "db2i" && process.env.NF_IBMI_SPECIAL === "1");
  return {
    connect: (): Promise<Adapter> => connectSource(s, cfg.path),
    allowWritableReader: s.allowWritableReader === true,
    allowUnsafeIdentity: special,
  };
}

/** The design's cross-source script, as in test/pg/workspace.test.ts: neither query is awaited before its load. */
const CROSS_SOURCE = `export const meta = { name: "cross-source", description: "revenue by region, joined in the workspace", sources: "many" };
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

async function crossSource(books: ReturnType<typeof source>, engine: string) {
  const reader = { ...resolveSource(nativeConfig, "shop"), writer: undefined };
  const crm = {
    connect: (): Promise<Adapter> =>
      connectSource({ ...reader, name: "crm" }, nativeConfig.path),
  };
  const { exit, envelope } = await run({
    script: CROSS_SOURCE,
    args: { customers: "crm", orders: "books", year: 2025 },
    sources: { crm, books },
    runsDir: null,
    progress: () => {},
  });
  expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
  expect(validate(envelope), JSON.stringify(validate.errors)).toBe(true);
  expect(envelope.result).toEqual(REVENUE_2025);
  expect(envelope.sources.map((s) => [s.name, s.engine])).toEqual(
    expect.arrayContaining([
      ["crm", "postgresql"],
      ["books", engine],
    ]),
  );
  const loads = envelope.evidence.filter((e) => e.kind === "load");
  expect(loads.map((e) => e.table).sort()).toEqual(["customers", "revenue"]);
  for (const l of loads)
    expect(envelope.evidence.find((e) => e.ref === l.from)?.source).toBe(
      l.table === "customers" ? "crm" : "books",
    );
  expect(
    envelope.evidence
      .filter((e) => e.source === "local" && e.kind === "sql")
      .map((e) => e.rows),
  ).toEqual([5]);
}

describe.skipIf(!jars)("the workspace across engines", () => {
  beforeAll(async () => {
    await seed(adminUrl);
  }, 60_000);

  it("joins customers from PostgreSQL with revenue from PostgreSQL through pgjdbc", async () => {
    await crossSource(source(mapepireConfig, "shop_jdbc"), "postgresql");
  }, 120_000);

  it.skipIf(!ibmi)(
    "joins customers from PostgreSQL with revenue from Db2 for i",
    async () => {
      await crossSource(source(mapepireConfig, "ibmi"), "db2i");
    },
    180_000,
  );
});
