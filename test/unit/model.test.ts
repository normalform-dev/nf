import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Source } from "../../src/config.js";
import { type Connection, DbError } from "../../src/drivers.js";
import { fromClause, nameError, planJoins, readLog } from "../../src/learn.js";
import { loggedQuery, logPath } from "../../src/log.js";
import {
  about,
  nearest,
  openModel,
  path,
  pathText,
  putEdge,
  putNode,
} from "../../src/model.js";

const source = (): Source => ({
  name: "s",
  driver: "postgres",
  readOnly: true,
  dir: join(mkdtempSync(join(tmpdir(), "nf-")), ".nf", "s"),
  conn: {},
});

// A connection that returns two batches of rows, or fails, without a database.
const fake = (fail?: Error): Connection => ({
  async query() {
    if (fail) throw fail;
    return {
      columns: ["id", "name"],
      affected: () => null,
      batches: (async function* () {
        yield [[1, "secret-a"]];
        yield [[2, "secret-b"]];
      })(),
    };
  },
  close: async () => {},
});

describe("query log", () => {
  it("records the statement, columns and row count once the rows are read, and never a value", async () => {
    const src = source();
    const res = await loggedQuery(fake(), src, "select * from t where x = $1", [
      "param-secret",
    ]);
    for await (const _ of res.batches);
    const text = readFileSync(logPath(src), "utf8");
    expect(text).not.toMatch(/secret/);
    const [rec] = readLog(logPath(src), 0).records;
    expect(rec).toMatchObject({
      sql: "select * from t where x = $1",
      ok: true,
      columns: ["id", "name"],
      rows: 2,
    });
    expect(readFileSync(join(src.dir, "..", ".gitignore"), "utf8")).toBe("*\n");
  });

  it("records a failure with its SQLSTATE, and skips the model source", async () => {
    const src = source();
    await expect(
      loggedQuery(fake(new DbError("boom", "42703")), src, "select x", []),
    ).rejects.toThrow("boom");
    expect(readLog(logPath(src), 0).records[0]).toMatchObject({
      ok: false,
      sqlstate: "42703",
      error: "boom",
      rows: 0,
    });
    const model = { ...source(), driver: "model" as const };
    const r = await loggedQuery(fake(), model, "select 1", []);
    for await (const _ of r.batches);
    expect(existsSync(logPath(model))).toBe(false);
  });

  it("keeps no message for a data error, which can quote a parameter value", async () => {
    const src = source();
    await expect(
      loggedQuery(
        fake(
          new DbError(
            'invalid input syntax for type integer: "param-secret"',
            "22P02",
          ),
        ),
        src,
        "select * from t where id = $1",
        ["param-secret"],
      ),
    ).rejects.toThrow();
    expect(readFileSync(logPath(src), "utf8")).not.toMatch(/secret/);
    expect(readLog(logPath(src), 0).records[0]).toMatchObject({
      ok: false,
      sqlstate: "22P02",
    });
  });

  it("reads only complete lines after an offset", () => {
    const src = source();
    expect(readLog(logPath(src), 0)).toEqual({ records: [], end: 0 });
  });
});

describe("names", () => {
  it("finds tables and aliases after FROM, JOIN and commas", () => {
    const { tables, aliases } = fromClause(
      'select * from public.orders o, regions r join "Customers" AS c on c.id = o.cid left join x where 1=1',
    );
    expect(tables).toEqual(["public.orders", "regions", "Customers", "x"]);
    expect(Object.fromEntries(aliases)).toEqual({
      o: "public.orders",
      c: "Customers",
      r: "regions",
    });
  });

  it("reads the wrong name from postgres and Db2 for i errors", () => {
    expect(
      nameError({
        sqlstate: "42703",
        error: "column o.customer does not exist at character 8",
      }),
    ).toEqual({ kind: "column", name: "customer", qualifier: "o" });
    expect(
      nameError({
        sqlstate: "42P01",
        error: 'relation "ordrs" does not exist',
      }),
    ).toEqual({ kind: "table", name: "ordrs" });
    expect(
      nameError({
        sqlstate: "42703",
        error: "[SQL0205] Column LASTNAM not in table EMPLOYEE in SAMPLE.",
      }),
    ).toEqual({ kind: "column", name: "LASTNAM", qualifier: "EMPLOYEE" });
    expect(
      nameError({
        sqlstate: "42704",
        error: "[SQL0204] EMPLOYE in SAMPLE type *FILE not found.",
      }),
    ).toEqual({ kind: "table", name: "EMPLOYE", qualifier: "SAMPLE" });
    expect(
      nameError({
        sqlstate: "42702",
        error: "[SQL0203] Name EMPNO is ambiguous.",
      }),
    ).toEqual({ kind: "ambiguous", name: "EMPNO" });
    expect(nameError({ sqlstate: "42601", error: "syntax error" })).toBeNull();
  });

  it("picks the nearest real name, and none when nothing is close", () => {
    const cols = ["id", "customer_id", "order_date", "status"];
    expect(nearest("customer", cols)).toBe("customer_id");
    expect(nearest("stauts", cols)).toBe("status");
    expect(nearest("LASTNAM", ["EMPNO", "LASTNAME"])).toBe("LASTNAME");
    expect(nearest("zebra_count", cols)).toBeUndefined();
  });
});

describe("plans", () => {
  it("resolves the aliases of join conditions to tables, and ignores filters on one table", () => {
    const plan = [
      {
        Plan: {
          "Node Type": "Hash Join",
          "Hash Cond": "((l.sku)::text = (p.sku)::text)",
          Plans: [
            {
              "Node Type": "Seq Scan",
              "Relation Name": "order_lines",
              Alias: "l",
              Schema: "public",
            },
            {
              "Node Type": "Index Scan",
              "Relation Name": "orders",
              Alias: "o",
              Schema: "public",
              "Index Cond": "((o.id = l.order_id) AND (o.id = 5))",
            },
            {
              "Node Type": "Seq Scan",
              "Relation Name": "products",
              Alias: "p",
              Schema: "shop",
            },
          ],
        },
      },
    ];
    expect(planJoins(plan)).toEqual([
      {
        left: { schema: "public", table: "order_lines", column: "sku" },
        right: { schema: "shop", table: "products", column: "sku" },
      },
      {
        left: { schema: "public", table: "orders", column: "id" },
        right: { schema: "public", table: "order_lines", column: "order_id" },
      },
    ]);
  });
});

describe("graph", () => {
  it("finds a multi-hop join path and warns where it fans out", async () => {
    const src = source();
    const db = await openModel(src.dir, false);
    const table = (t: string) =>
      putNode(db, { id: `t:${t}`, kind: "table", name: t, props: { rows: 1 } });
    const col = (t: string, c: string) => {
      putNode(db, {
        id: `c:${t}.${c}`,
        kind: "column",
        name: `${t}.${c}`,
        props: { tableId: `t:${t}`, table: t, column: c, position: 1 },
      });
      putEdge(db, {
        src: `t:${t}`,
        dst: `c:${t}.${c}`,
        kind: "has_column",
        props: {},
      });
    };
    for (const t of ["regions", "customers", "orders"]) table(t);
    col("regions", "id");
    col("customers", "id");
    col("customers", "region_id");
    col("orders", "customer_id");
    putEdge(db, {
      src: "c:customers.region_id",
      dst: "c:regions.id",
      kind: "references",
      props: { declared: { constraint: "fk" }, cardinality: "N:1" },
    });
    putEdge(db, {
      src: "c:customers.id",
      dst: "c:orders.customer_id",
      kind: "joins",
      props: {
        observed: { count: 2, last: "t" },
        verified: { src_match: 1, dst_match: 1 },
        cardinality: "1:N",
      },
    });
    const hops = path(db, "orders", "regions")!;
    expect(hops.map((h) => [h.on, h.cardinality])).toEqual([
      ["orders.customer_id = customers.id", "N:1"],
      ["customers.region_id = regions.id", "N:1"],
    ]);
    const back = pathText(path(db, "regions", "orders"), "regions", "orders");
    expect(back).toContain(
      "fans out: one customers row can match many orders rows",
    );
    expect(back).toContain(
      "FROM regions JOIN customers ON regions.id = customers.region_id JOIN orders ON customers.id = orders.customer_id",
    );
    expect(about(db, "s")).toContain(
      "customers.id = orders.customer_id  1:N  used 2x, verified",
    );
    expect(() => path(db, "ordrs", "regions")).toThrow(/nearest is orders/);
    db.close();
  });
});
