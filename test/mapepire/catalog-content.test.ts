// Catalog content through the mapepire adapter: catalog.search, catalog.sample and catalog.profile on PostgreSQL
// through pgjdbc, which needs the compose container and the jars from scripts/build-mapepire.sh, and on Db2 for i,
// which also needs NF_IBMI_TESTS=1 and the shop that examples/mapepire/seed-ibmi.mjs loads into NFSCRATCH:
//   NF_IBMI_TESTS=1 node --env-file=.env node_modules/vitest/vitest.mjs run test/mapepire/catalog-content.test.ts
// Add NF_IBMI_SPECIAL=1 when the profile holds *ALLOBJ, *SECADM or *SERVICE, as in gate.test.ts. The sample and the
// profile are built with each card's identifier quoting and limit form, so Db2 for i gets FETCH FIRST n ROWS ONLY.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error: a plain JavaScript module without types
import { seed } from "../../examples/seed.mjs";
import type { Adapter } from "../../spec/adapter.js";
import { loadConfig, resolveSource } from "../../src/cli/config.js";
import { connectSource } from "../../src/cli/connector.js";
import { EXIT } from "../../src/runtime/errors.js";
import { run } from "../../src/runtime/run.js";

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
const config = loadConfig(join(root, "examples", "mapepire", "nf.yaml"));

function source(name: string) {
  const s = resolveSource(config, name);
  const special =
    s.allowSpecialAuthorities === true ||
    (s.engine === "db2i" && process.env.NF_IBMI_SPECIAL === "1");
  return {
    connect: (): Promise<Adapter> => connectSource(s, config.path),
    allowWritableReader: s.allowWritableReader === true,
    allowUnsafeIdentity: special,
  };
}

const SCRIPT = `export const meta = { name: "catalog-content", description: "search, sample and profile on one source" };
export default async () => {
  const found = await catalog.search("signup");
  const sample = await catalog.sample("orders", 5);
  const profile = await catalog.profile("orders");
  return { found: [...found], sample: sample.length, profile: [...profile] };
}`;

/** Run the script on one source and check what every engine must give for the seeded shop. */
async function check(name: string, fold: (n: string) => string) {
  const { exit, envelope } = await run({
    script: SCRIPT,
    sources: { [name]: source(name) },
    runsDir: null,
    progress: () => {},
  });
  expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
  expect(validate(envelope), JSON.stringify(validate.errors)).toBe(true);
  const r = envelope.result as {
    found: Record<string, unknown>[];
    sample: number;
    profile: Record<string, unknown>[];
  };
  expect(r.found).toEqual([
    expect.objectContaining({
      source: name,
      kind: "column",
      table: fold("customers"),
      column: fold("signup_date"),
    }),
  ]);
  expect(r.sample).toBe(5);
  expect(r.profile.map((p) => p.column)).toEqual(
    ["id", "customer_id", "order_date", "status"].map(fold),
  );
  expect(r.profile.map((p) => p.error)).toEqual([null, null, null, null]);
  const [id, , date, status] = r.profile;
  expect(id).toMatchObject({
    rows: 20000,
    nullShare: 0,
    distinct: 20000,
    min: 1,
    max: 20000,
  });
  expect(date!.min).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(status).toMatchObject({ distinct: 3, min: "open", max: "shipped" });
  expect((status!.top as { value: string; count: number }[])[0]).toMatchObject({
    value: "shipped",
  });
  expect(
    (status!.top as { count: number }[]).reduce((a, t) => a + t.count, 0),
  ).toBe(20000);
  // One search entry, one sample entry, and the profile's entry with one statement per column; every row counts.
  expect(envelope.evidence.map((e) => e.kind)).toEqual([
    "catalog",
    "sql",
    "catalog",
    "sql",
    "sql",
    "sql",
    "sql",
  ]);
  const rows = envelope.evidence
    .filter((e) => e.kind === "sql")
    .reduce((a, e) => a + (e.rows ?? 0), 0);
  expect(envelope.budget.rows.spent).toBe(1 + rows);
  return envelope;
}

describe.skipIf(!jars)("catalog content through the mapepire adapter", () => {
  beforeAll(async () => {
    await seed(adminUrl);
  }, 60_000);

  it("searches, samples and profiles PostgreSQL through pgjdbc", async () => {
    const envelope = await check("shop_jdbc", (n) => n);
    expect(envelope.evidence[1]!.statement).toBe(
      'SELECT * FROM "public"."orders" LIMIT 5',
    );
  }, 120_000);

  it.skipIf(!ibmi)(
    "searches, samples and profiles Db2 for i",
    async () => {
      const envelope = await check("ibmi", (n) => n.toUpperCase());
      expect(envelope.evidence[1]!.statement).toMatch(
        /^SELECT \* FROM "[A-Z0-9_#@$]+"\."ORDERS" FETCH FIRST 5 ROWS ONLY$/,
      );
    },
    300_000,
  );
});
