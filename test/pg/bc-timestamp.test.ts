// A PostgreSQL timestamp before year 1 keeps its era when it is loaded into the workspace.
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { connectPostgres } from "../../src/adapters/postgres/index.js";
import { loadConfig, resolveSource } from "../../src/cli/config.js";
import { EXIT } from "../../src/runtime/errors.js";
import { run } from "../../src/runtime/run.js";

const root = new URL("../../", import.meta.url).pathname;
const adminUrl =
  process.env.NF_ADMIN_URL ??
  `postgres://postgres:nf-admin-dev@${process.env.NF_PGHOST ?? "127.0.0.1"}:${process.env.NF_PGPORT ?? "54329"}/${process.env.NF_PGDATABASE ?? "shop"}`;
const shop = {
  ...resolveSource(loadConfig(join(root, "examples", "nf.yaml")), "shop"),
  writer: undefined,
};

async function admin(text: string) {
  const c = new pg.Client({ connectionString: adminUrl });
  await c.connect();
  try {
    await c.query(text);
  } finally {
    await c.end();
  }
}
beforeAll(() =>
  admin(
    "DROP TABLE IF EXISTS bc_ts; CREATE TABLE bc_ts (id int primary key, ts timestamp); INSERT INTO bc_ts VALUES (1, '0044-03-15 12:00:00 BC'), (2, '2025-01-01 00:00:00'); GRANT SELECT ON bc_ts TO nf_reader",
  ),
);
afterAll(() => admin("DROP TABLE IF EXISTS bc_ts"));

it("a BC timestamp loaded into the workspace stays before year 1", async () => {
  const { exit, envelope } = await run({
    script: `export const meta = { name: "bc", description: "bc timestamp" };
export default async () => {
  const pg = await sql\`SELECT id, ts < TIMESTAMP '0001-01-01' AS before_ad FROM bc_ts ORDER BY id\`;
  await local.table("t", sql\`SELECT id, ts FROM bc_ts\`);
  const ws = await local.sql\`SELECT id, ts < TIMESTAMP '0001-01-01' AS before_ad FROM t ORDER BY id\`;
  return { pg, ws };
}`,
    sources: { shop: { connect: () => connectPostgres(shop) } },
    runsDir: null,
    progress: () => {},
  });
  expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
  const r = envelope.result as {
    pg: { before_ad: boolean }[];
    ws: { before_ad: boolean }[];
  };
  expect(r.pg.map((x) => x.before_ad)).toEqual([true, false]);
  expect(r.ws.map((x) => x.before_ad)).toEqual([true, false]);
}, 60_000);
