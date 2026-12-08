// Runs the built nf against the compose PostgreSQL. Seed a database of your own first:
//   node scripts/test-db.mjs shop_<you> && npm run build && NF_PGDATABASE=shop_<you> npm run test:pg
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "../..");
const nf = (...args: string[]) => {
  const r = spawnSync(
    "node",
    [
      join(root, "dist/src/main.js"),
      "--config",
      join(root, "examples/nf.yaml"),
      ...args,
    ],
    {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const status = () =>
  nf("sql", "shop", "select status from orders where id = 1").out;

describe("postgres", () => {
  it("reads with parameters and prints numbers for counts", () => {
    const r = nf(
      "sql",
      "shop",
      "select count(*) as n from orders where id <= $1",
      "-p",
      "10",
      "--ndjson",
    );
    expect(r.code).toBe(0);
    expect(r.out).toBe('{"n":10}\n');
    expect(r.err).toMatch(/^-- 1 row \(\d+ ms\)\n$/);
  });

  it("streams a large result whole through a pipe", () => {
    const r = nf("sql", "shop", "select * from order_lines", "--ndjson");
    expect(r.out.trim().split("\n")).toHaveLength(60000);
  });

  // shop_writer signs on as a role that may write, so only nf's read-only transaction stops these.
  it.each([
    ["a plain write", "update orders set status = 'x' where id = 1", "25006"],
    [
      "a stacked commit",
      "commit; update orders set status = 'x' where id = 1",
      "42601",
    ],
    [
      "a write in a CTE",
      "with u as (update orders set status = 'x' where id = 1 returning 1) select * from u",
      "25006",
    ],
  ])("refuses %s on a read-only source", (_, sql, state) => {
    const before = status();
    const r = nf("sql", "shop_writer", sql);
    expect(r.code).toBe(1);
    expect(r.err).toContain(`SQLSTATE ${state}`);
    expect(status()).toBe(before);
  });

  it("prints csv, and refuses two format flags", () => {
    expect(nf("sql", "shop", "select 1 as a, 'x,y' as b", "--csv").out).toBe(
      'a,b\n1,"x,y"\n',
    );
    expect(nf("sql", "shop", "select 1", "--json", "--csv").code).toBe(2);
  });

  it("reports a missing table with its SQLSTATE and exit 1, and a bad source with exit 2", () => {
    expect(nf("sql", "shop", "select * from nope")).toMatchObject({
      code: 1,
      err: expect.stringContaining("42P01"),
    });
    expect(nf("sql", "nope", "select 1").code).toBe(2);
  });
});
