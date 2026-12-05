// propose against a real server: an UPDATE ... FROM or a DELETE ... USING whose joined table shares a
// column name with the target, in aliased and unaliased forms. propose runs each write in a transaction
// and rolls it back, so this file changes nothing and restores nothing; it reads row 59001 of order_lines
// through the admin connection before and after, to show that the row is as it was.
//   NF_PGHOST, NF_PGPORT    default 127.0.0.1:54329
//   NF_ADMIN_URL            the admin connection
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectPostgres } from "../../src/adapters/postgres/index.js";
import { loadConfig, resolveSource } from "../../src/cli/config.js";
import { EXIT } from "../../src/runtime/errors.js";
import { type RunOptions, run } from "../../src/runtime/run.js";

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
const META = `export const meta = { name: "pg-changes2", description: "propose with joined tables against a real server" };\n`;
const LINE_COLUMNS = ["amount", "id", "order_id", "quantity", "sku"];

async function go(text: string, extra: Partial<RunOptions> = {}) {
  const out = await run({
    script: META + text,
    sources: { shop: { connect: () => connectPostgres(shop) } },
    runsDir: null,
    progress: () => {},
    ...extra,
  });
  expect(validate(out.envelope), JSON.stringify(validate.errors)).toBe(true);
  return out;
}
const line = async () =>
  (await admin.query("SELECT * FROM order_lines WHERE id = 59001")).rows[0];

beforeAll(async () => {
  await admin.connect();
});
afterAll(async () => {
  await admin.end();
});

describe("propose returns only the target table's rows", () => {
  it.each([
    [
      "UPDATE ... FROM with an alias",
      "UPDATE order_lines l SET quantity = l.quantity FROM orders o WHERE o.id = l.order_id AND l.id = ${59001}",
      "UPDATE",
    ],
    [
      "UPDATE ... FROM without an alias",
      "UPDATE order_lines SET quantity = order_lines.quantity FROM orders WHERE orders.id = order_lines.order_id AND order_lines.id = ${59001}",
      "UPDATE",
    ],
    [
      "UPDATE with AS and no join",
      "UPDATE order_lines AS l SET quantity = l.quantity WHERE l.id = ${59001}",
      "UPDATE",
    ],
    [
      "UPDATE of a schema-qualified table",
      "UPDATE public.order_lines SET quantity = quantity WHERE id = ${59001}",
      "UPDATE",
    ],
    [
      "DELETE ... USING with an alias",
      "DELETE FROM order_lines ol USING orders o WHERE o.id = ol.order_id AND ol.id = ${59001}",
      "DELETE",
    ],
    [
      "DELETE ... USING without an alias",
      "DELETE FROM order_lines USING orders WHERE orders.id = order_lines.order_id AND order_lines.id = ${59001}",
      "DELETE",
    ],
  ])("%s", async (_name, statement, verb) => {
    const before = await line();
    const { exit, envelope } = await go(
      `export default async () => propose(sql\`${statement}\`)`,
      { mode: "propose" },
    );
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    const change = envelope.result as {
      verb: string;
      table: string;
      affected: number;
      sample: {
        before: Record<string, unknown>[];
        after: Record<string, unknown>[];
      };
    };
    expect(change).toMatchObject({ verb, affected: 1 });
    // The rows hold the columns of order_lines only, none of orders.
    for (const row of [...change.sample.before, ...change.sample.after])
      expect(Object.keys(row).sort()).toEqual(LINE_COLUMNS);
    expect(change.sample[verb === "DELETE" ? "before" : "after"]).toHaveLength(
      1,
    );
    expect(await line()).toEqual(before);
  });

  it("proposes an INSERT that names its table with AS", async () => {
    const before = await line();
    const { exit, envelope } = await go(
      "export default async () => (await propose(sql`INSERT INTO order_lines AS l SELECT * FROM order_lines WHERE false`)).affected",
      { mode: "propose" },
    );
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    expect(envelope.result).toBe(0);
    expect(await line()).toEqual(before);
  });
});
