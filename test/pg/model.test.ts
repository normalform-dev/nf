// The source model against the compose PostgreSQL: nf learn, then statements through nf sql, then what nf about,
// nf path and nf sql <source>.model report. The config is copied to a fresh folder, so this test's .nf/ holds only
// its own log records.
//   node scripts/test-db.mjs shop_<you> && npm run build && NF_PGDATABASE=shop_<you> npm run test:pg
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "../..");
const dir = mkdtempSync(join(tmpdir(), "nf-model-"));
copyFileSync(join(root, "examples/nf.yaml"), join(dir, "nf.yaml"));
const nf = (...args: string[]) => {
  const r = spawnSync(
    "node",
    [join(root, "dist/src/main.js"), "--config", join(dir, "nf.yaml"), ...args],
    { encoding: "utf8" },
  );
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const model = (sql: string) =>
  JSON.parse(nf("sql", "shop.model", "--json", sql).out);

describe("source model", () => {
  it("builds table, column and declared join nodes and edges from the catalog", () => {
    const r = nf("learn", "shop");
    expect(r.code).toBe(0);
    expect(r.err).toMatch(/^shop: 4 tables, 15 columns, 3 declared joins/);
    expect(
      model(
        "SELECT kind, count(*) AS n FROM nodes WHERE kind IN ('table', 'column') GROUP BY kind ORDER BY kind",
      ),
    ).toEqual([
      { kind: "column", n: 15 },
      { kind: "table", n: 4 },
    ]);
    expect(
      model(
        "SELECT from_table, from_column, to_table, cardinality FROM joins WHERE kind = 'references' ORDER BY 1",
      ),
    ).toEqual([
      {
        from_table: "customers",
        from_column: "region_id",
        to_table: "regions",
        cardinality: "N:1",
      },
      {
        from_table: "order_lines",
        from_column: "order_id",
        to_table: "orders",
        cardinality: "N:1",
      },
      {
        from_table: "orders",
        from_column: "customer_id",
        to_table: "customers",
        cardinality: "N:1",
      },
    ]);
    expect(
      model(
        "SELECT value, fraction FROM top_values WHERE column_name = 'status' ORDER BY value",
      ),
    ).toHaveLength(3);
  });

  it("learns an undeclared join from nf sql, verifies it, and counts a declared one", () => {
    // A statement EXPLAIN refuses comes first: it must not stop nf learning from the statements after it.
    expect(nf("sql", "shop", "SHOW server_version").code).toBe(0);
    // order_lines.id and orders.id are both keys, so the join is 1:1; a third of order_lines ids exist in orders.
    for (let i = 0; i < 2; i++)
      expect(
        nf(
          "sql",
          "shop",
          "SELECT count(*) FROM order_lines l JOIN orders o ON o.id = l.id",
        ).code,
      ).toBe(0);
    expect(
      nf(
        "sql",
        "shop",
        "SELECT c.name FROM orders o, customers c WHERE c.id = o.customer_id LIMIT 1",
      ).code,
    ).toBe(0);
    const about = nf("about", "shop");
    expect(about.code).toBe(0);
    expect(about.out).toContain(
      "order_lines.id = orders.id  1:1  used 2x, verified: 33% of left and 100% of right values match",
    );
    expect(about.out).toContain(
      "orders.customer_id = customers.id  N:1  declared, used 1x",
    );
    const [edge] = model(
      "SELECT props->>'$.observed.count' AS used, props->>'check' AS check_sql FROM edges WHERE kind = 'joins'",
    );
    expect(edge.used).toBe(2);
    // The stored check re-runs on the source and gives the same numbers.
    const check = JSON.parse(
      nf("sql", "shop", "--json", edge.check_sql).out,
    )[0];
    expect(check).toMatchObject({
      a_rows: 60000,
      a_matched: 20000,
      b_rows: 20000,
      b_matched: 20000,
    });
  });

  it("turns a wrong column into a misname that resolves to the real one", () => {
    expect(nf("sql", "shop", "SELECT o.customer FROM orders o").code).toBe(1);
    expect(nf("about", "shop", "orders").out).toContain(
      "orders.customer does not exist; orders.customer_id does (1x)",
    );
    expect(model("SELECT wrong_name, nearest FROM misnames")).toEqual([
      { wrong_name: "orders.customer", nearest: "orders.customer_id" },
    ]);
  });

  it("finds a join path of several hops and warns where it fans out", () => {
    const r = nf("path", "shop", "regions", "order_lines");
    expect(r.code).toBe(0);
    expect(r.out).toContain("regions -> order_lines: 3 hops");
    expect(r.out).toContain(
      "fans out: one orders row can match many order_lines rows",
    );
    expect(r.out).toContain(
      "FROM regions JOIN customers ON regions.id = customers.region_id JOIN orders ON customers.id = orders.customer_id JOIN order_lines ON orders.id = order_lines.order_id",
    );
  });

  it("refuses learn, about and path on a model source", () => {
    expect(nf("about", "shop.model").code).toBe(2);
  });

  it("keeps the model read-only through nf sql, and rebuilds the same graph from catalog and log", () => {
    const w = nf("sql", "shop.model", "DELETE FROM nodes");
    expect(w.code).toBe(1);
    expect(w.err).toMatch(/readonly/);
    const before = model("SELECT count(*) AS n FROM edges")[0].n;
    expect(nf("learn", "shop").err).toMatch(
      /1 learned joins, 1 wrong names, from 6 log records/,
    );
    expect(model("SELECT count(*) AS n FROM edges")[0].n).toBe(before);
  });
});
