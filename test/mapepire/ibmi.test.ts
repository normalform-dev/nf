// The Mapepire client against a real IBM i through jt400, from any machine that can reach its host servers.
// Skipped unless NF_IBMI_TESTS=1, so CI never runs it. Every statement reads literals or the system catalog, or
// writes to a temporary table in QTEMP, which disappears with the job, so nothing on the system changes.
//
//   scripts/build-mapepire.sh                     # once: the server jar, pgjdbc and jt400
//   set -a; . ./.env; set +a                          # DB2i_HOST, DB2i_USER, DB2i_PASS
//   NF_IBMI_TESTS=1 npx vitest run test/mapepire/ibmi.test.ts
//
// Never print the credentials: the tests only pass them to the client, which sends the password on the
// server's standard input.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type MapepireClient,
  MapepireError,
  type MapepireServerConfig,
  startMapepire,
} from "../../src/adapters/mapepire/client.js";

const root = new URL("../../", import.meta.url).pathname;
const dir = process.env.NF_MAPEPIRE_DIR ?? join(root, ".nf", "mapepire");
const server: MapepireServerConfig = {
  jar: join(dir, "mapepire-server.jar"),
  drivers: [join(dir, "jt400.jar")],
};
const { DB2i_HOST: host, DB2i_USER: user, DB2i_PASS: password } = process.env;
const enabled = process.env.NF_IBMI_TESTS === "1";
if (
  enabled &&
  (!host ||
    !user ||
    !password ||
    !existsSync(server.jar) ||
    !existsSync(server.drivers?.[0] ?? ""))
) {
  throw new Error(
    "NF_IBMI_TESTS=1 needs DB2i_HOST, DB2i_USER and DB2i_PASS, and the jars from scripts/build-mapepire.sh",
  );
}
// naming=sql: schema.table. prompt=false: never open a sign-on window. The timeout mechanism makes a statement's
// timeout cancel it, instead of comparing the optimizer's estimate with the limit before it runs. Without the
// ISO formats, jt400 writes a DATE in the job's format, such as 01/31/25.
const props = {
  naming: "sql",
  prompt: false,
  "query timeout mechanism": "cancel",
  "date format": "iso",
  "time format": "iso",
};
const DUMMY = "sysibm.sysdummy1";
// A bounded recursive query that keeps a job busy for well over the tests' timeouts until it is stopped.
const SLOW =
  "WITH r(n) AS (SELECT 1 FROM sysibm.sysdummy1 UNION ALL SELECT n + 1 FROM r WHERE n < 30000000) SELECT count(*) FROM r";

async function failure(p: Promise<unknown>): Promise<MapepireError> {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(MapepireError);
  return e as MapepireError;
}

describe.skipIf(!enabled)("Mapepire client on IBM i through jt400", () => {
  let c: MapepireClient;
  beforeAll(async () => {
    c = await startMapepire(server, {
      url: `jdbc:as400:${host}`,
      user,
      password,
      props,
      application: "nf-mapepire-test",
    });
  }, 120_000);
  afterAll(async () => {
    await c?.close();
  });

  it("reports the database job", () => {
    expect(c.job?.split("/")).toHaveLength(3);
  });

  it("sends exact numbers as strings and passes each column's java.sql.Types code", async () => {
    const r =
      await c.query(`SELECT CAST(10.10 AS DECIMAL(10,2)) AS price, CAST(9007199254740993 AS BIGINT) AS big,
      CAST(42 AS BIGINT) AS small, CAST(1.5 AS DOUBLE) AS dbl, CAST(1000 AS NUMERIC(9,0)) AS thousand FROM ${DUMMY}`);
    expect(r.rows).toEqual([["10.10", "9007199254740993", 42, 1.5, "1000"]]);
    expect(r.columns.map((col) => [col.name, col.jdbcType])).toEqual([
      ["PRICE", 3],
      ["BIG", -5],
      ["SMALL", -5],
      ["DBL", 8],
      ["THOUSAND", 2],
    ]);
  });

  it("reads dates, times and timestamps as ISO text", async () => {
    const r =
      await c.query(`SELECT DATE('2025-01-31'), TIME('10:11:12'), TIMESTAMP('2025-01-31-10.00.00.123456'),
      CAST(NULL AS DATE) FROM ${DUMMY}`);
    const [d, t, ts, none] = r.rows[0] ?? [];
    expect(d).toBe("2025-01-31");
    expect(t).toMatch(/^10[.:]11[.:]12$/);
    expect(ts).toBe("2025-01-31 10:00:00.123456");
    expect(none).toBeNull();
    expect(r.columns.map((col) => col.jdbcType)).toEqual([91, 92, 93, 91]);
    const p = await c.query(`SELECT CAST(? AS DATE) + 1 DAY FROM ${DUMMY}`, [
      "2025-01-31",
    ]);
    expect(p.rows[0]?.[0]).toBe("2025-02-01");
  });

  it("pages a re-execution by the statement id", async () => {
    const sql =
      "SELECT x FROM (VALUES (1), (2), (3), (4), (5)) AS t(x) WHERE x <= ? ORDER BY x";
    await c.query(sql, [2], { id: "re", rows: 10 });
    let r = await c.execute("re", [5], { rows: 2 });
    const rows = [...r.rows];
    while (!r.done) {
      r = await c.fetchMore("re", 2);
      rows.push(...r.rows);
    }
    expect(rows).toEqual([[1], [2], [3], [4], [5]]);
    await c.closeQuery("re");
  });

  it("binds parameters, pages with fetchMore and runs the prepared statement again", async () => {
    const sql = `SELECT x, CAST(? AS DECIMAL(10,2)) * x, CAST(? AS VARCHAR(10)), COALESCE(CAST(? AS VARCHAR(10)), 'was null')
      FROM (VALUES (1), (2), (3), (4), (5)) AS t(x) WHERE x <= ? ORDER BY x`;
    let r = await c.query(sql, ["10.10", "hello", null, 5], {
      rows: 2,
      id: "paged",
    });
    const rows = [...r.rows];
    while (!r.done) {
      r = await c.fetchMore("paged", 2);
      rows.push(...r.rows);
    }
    expect(rows.map((row) => row[1])).toEqual([
      "10.10",
      "20.20",
      "30.30",
      "40.40",
      "50.50",
    ]);
    expect(rows[0]?.slice(2)).toEqual(["hello", "was null"]);
    const again = await c.execute("paged", ["0.5", "again", "set", 2], {
      rows: 10,
    });
    expect(again.rows.map((row) => row[1])).toEqual(["0.50", "1.00"]);
    await c.closeQuery("paged");
  });

  it("describes a statement's parameters", async () => {
    const p = await c.prepare(
      `SELECT CAST(? AS DECIMAL(10,2)), CAST(? AS VARCHAR(10)), CAST(? AS INTEGER) FROM ${DUMMY}`,
    );
    expect(p.parameters.map((x) => x.jdbcType)).toEqual([3, 12, 4]);
    await c.closeQuery(p.id);
  });

  it("turns a server error into a typed error with the SQLSTATE", async () => {
    const e = await failure(c.query("SELECT * FROM qtemp.no_such_table_here"));
    expect(e).toMatchObject({
      reason: "request",
      sqlstate: "42704",
      sqlCode: -204,
    });
  });

  it("stops a statement at its timeout and says so", async () => {
    const t0 = Date.now();
    const e = await failure(c.query(SLOW, [], { timeoutMs: 2000 }));
    expect(e).toMatchObject({ timedOut: true, cancelled: false });
    expect(Date.now() - t0).toBeLessThan(10_000);
  }, 60_000);

  it("cancels a running statement by its request id", async () => {
    const running = failure(c.query(SLOW, [], { id: "slow" }));
    await new Promise((res) => setTimeout(res, 1500));
    expect(await c.cancel("slow")).toEqual({ running: true, executing: true });
    const e = await running;
    expect(e).toMatchObject({ cancelled: true, timedOut: false });
    expect((await c.query(`SELECT 1 FROM ${DUMMY}`)).rows).toEqual([[1]]);
  }, 60_000);

  it("reads the catalog; rows are positional, in the JDBC order", async () => {
    const tables = await c.catalog("tables", {
      schema: "QSYS2",
      table: "SYSTABLES",
    });
    expect(tables.rows.map((row) => row[2])).toContain("SYSTABLES");
    const cols = await c.catalog("columns", {
      schema: "QSYS2",
      table: "SYSTABLES",
      rows: 500,
    });
    expect(cols.rows.map((row) => row[3])).toContain("TABLE_NAME");
  });

  it("commits and rolls back on a temporary table in QTEMP", async () => {
    await c.query(
      "DECLARE GLOBAL TEMPORARY TABLE session.nf_mapepire_tx (x INT) ON COMMIT PRESERVE ROWS WITH REPLACE",
    );
    const count = async () =>
      (await c.query("SELECT count(*) FROM session.nf_mapepire_tx"))
        .rows[0]?.[0];
    expect(await c.setAutoCommit(false)).toEqual({ autocommit: false });
    await c.query("INSERT INTO session.nf_mapepire_tx VALUES (?)", [1]);
    await c.rollback();
    expect(await count()).toBe(0);
    await c.query("INSERT INTO session.nf_mapepire_tx VALUES (2)");
    await c.commit();
    await c.rollback();
    expect(await count()).toBe(1);
    expect(await c.setAutoCommit(true)).toEqual({ autocommit: true });
  });
});
