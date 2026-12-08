// The SDK against the compose PostgreSQL, checked against what the built nf command prints.
//   NF_PGDATABASE=shop_<you> npm run test:pg
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DbError, source, sources } from "../../src/sdk.js";

const root = join(import.meta.dirname, "../..");
const config = join(root, "examples/nf.yaml");
const cli = (sql: string, ...params: string[]) =>
  JSON.parse(
    spawnSync(
      "node",
      [
        join(root, "dist/src/main.js"),
        "--config",
        config,
        "sql",
        "shop",
        sql,
        "--json",
        ...params.flatMap((p) => ["-p", p]),
      ],
      {
        encoding: "utf8",
      },
    ).stdout,
  );

describe("sdk", () => {
  const shop = source("shop", { config });

  it("returns exactly the rows that nf sql --json prints", async () => {
    const sql =
      "select o.*, count(*) over () as n, l.amount from orders o join order_lines l on l.order_id = o.id where o.id <= $1 order by l.id";
    expect(await shop.query(sql, [5])).toEqual(cli(sql, "5"));
  });

  it("binds template values and runs statements in parallel", async () => {
    const [a, b] = await Promise.all(
      [1, 2].map(
        (id) =>
          shop.sql<{ id: number }>`select id from orders where id = ${id}`,
      ),
    );
    expect([a, b]).toEqual([[{ id: 1 }], [{ id: 2 }]]);
  });

  it("lists sources and refuses a write on a read-only source with its SQLSTATE", async () => {
    expect(sources({ config }).map((s) => s.name)).toEqual([
      "shop",
      "shop_writer",
    ]);
    const err = await source("shop_writer", { config })
      .run("update orders set status = 'x' where id = 1")
      .catch((e) => e);
    expect(err).toBeInstanceOf(DbError);
    expect(err.sqlstate).toBe("25006");
  });
});
