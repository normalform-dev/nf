// A read with a row limit above what pg-cursor accepts, 2^32 - 1, as a workspace load with a huge rows budget asks for.
import { join } from "node:path";
import { expect, it } from "vitest";
import { connectPostgres } from "../../src/adapters/postgres/index.js";
import { loadConfig, resolveSource } from "../../src/cli/config.js";
import { run } from "../../src/runtime/run.js";

const root = new URL("../../", import.meta.url).pathname;
const shop = {
  ...resolveSource(loadConfig(join(root, "examples", "nf.yaml")), "shop"),
  writer: undefined,
};

it("reads every row when the limit is above 2^32 - 1", async () => {
  const adapter = await connectPostgres(shop);
  try {
    const r = await adapter.execute("SELECT id FROM regions ORDER BY id", [], {
      maxRows: 2 ** 40,
      timeoutMs: 10_000,
    });
    expect(r.rows).toHaveLength(5);
    expect(r.truncated).toBe(false);
  } finally {
    await adapter.close();
  }
});

it("loads a table into the workspace under a rows budget above 2^32 - 1", async () => {
  const { exit, envelope } = await run({
    script: `export const meta = { name: "big-budget", description: "a load under a huge rows budget" };
export default async () => (await local.table("r", sql\`SELECT id FROM regions\`)).rows;`,
    sources: { shop: { connect: () => connectPostgres(shop) } },
    budget: { rows: 2 ** 40 },
    runsDir: null,
    progress: () => {},
  });
  expect(envelope.error).toBeUndefined();
  expect(exit).toBe(0);
  expect(envelope.result).toBe(5);
});
