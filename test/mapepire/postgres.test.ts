// The Mapepire client against PostgreSQL through pgjdbc: the real server jar as a child process, and the
// compose container (npm run db:up). Every statement reads literals, generate_series or the system catalog, or
// writes to a temporary table, so the tests neither depend on the seeded shop data nor change it.
//
// Build the server and fetch the drivers first: scripts/build-mapepire.sh. The tests are skipped when the
// jar is missing.
//   NF_MAPEPIRE_DIR   where build-mapepire.sh put the jars; default .nf/mapepire
//   NF_PGHOST, NF_PGPORT    default 127.0.0.1:54329
//   NF_PGDATABASE           default shop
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
  drivers: [join(dir, "postgresql.jar")],
};
const url = `jdbc:postgresql://${process.env.NF_PGHOST ?? "127.0.0.1"}:${process.env.NF_PGPORT ?? "54329"}/${process.env.NF_PGDATABASE ?? "shop"}`;
const reader = {
  url,
  user: "nf_reader",
  password: "nf-reader-dev",
  application: "nf-mapepire-test",
};
const writer = {
  url,
  user: "nf_writer",
  password: "nf-writer-dev",
  application: "nf-mapepire-test",
};
const missing =
  !existsSync(server.jar) || !existsSync(server.drivers?.[0] ?? "");

async function failure(p: Promise<unknown>): Promise<MapepireError> {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(MapepireError);
  return e as MapepireError;
}

describe.skipIf(missing)("Mapepire client on PostgreSQL through pgjdbc", () => {
  let c: MapepireClient;
  beforeAll(async () => {
    c = await startMapepire(server, reader);
  }, 60_000);
  afterAll(async () => {
    await c?.close();
  });

  it("has no IBM i job", () => {
    expect(c.job).toBeNull();
  });

  it("sends exact numbers as strings and passes each column's java.sql.Types code", async () => {
    const r =
      await c.query(`SELECT 10.10::numeric(10,2) AS price, 9007199254740993::bigint AS big, 42::bigint AS small,
      'NaN'::float8 AS nan, 1.5::float8 AS f, 1e3::numeric AS thousand, NULL::text AS nothing, true AS yes`);
    expect(r.rows).toEqual([
      ["10.10", "9007199254740993", 42, "NaN", 1.5, "1000", null, true],
    ]);
    expect(r.columns.map((col) => [col.name, col.type, col.jdbcType])).toEqual([
      ["price", "numeric", 2],
      ["big", "int8", -5],
      ["small", "int8", -5],
      ["nan", "float8", 8],
      ["f", "float8", 8],
      ["thousand", "numeric", 2],
      ["nothing", "text", 12],
      ["yes", "bool", -7],
    ]);
    expect(r.columns[0]).toMatchObject({ precision: 10, scale: 2 });
    expect(r.done).toBe(true);
  });

  it("binds parameters, pages a result with fetchMore and runs the prepared statement again", async () => {
    const sql = `SELECT x AS n, ?::numeric(10,2) * x AS amount, ?::text AS label, ?::bigint + x AS big
      FROM generate_series(1, 5) AS x WHERE x <= ? ORDER BY x`;
    const first = await c.query(sql, ["10.10", "hello", 9007199254740990n, 5], {
      rows: 2,
      id: "paged",
    });
    expect(first.id).toBe("paged");
    expect(first.done).toBe(false);
    const rows = [...first.rows];
    let r = first;
    let blocks = 1;
    while (!r.done) {
      r = await c.fetchMore("paged", 2);
      rows.push(...r.rows);
      blocks++;
    }
    expect(blocks).toBe(3);
    expect(rows.map((row) => row[1])).toEqual([
      "10.10",
      "20.20",
      "30.30",
      "40.40",
      "50.50",
    ]);
    expect(rows[0]?.[2]).toBe("hello");
    expect(rows[4]?.[3]).toBe("9007199254740995");
    const again = await c.execute("paged", ["0.5", "again", 1n, 2], {
      rows: 10,
    });
    expect(again.id).toBe("paged");
    expect(again.rows.map((row) => row[1])).toEqual(["0.50", "1.00"]);
    await c.closeQuery("paged");
  });

  it("pages a re-execution by the statement id, and a prepared statement's first execution", async () => {
    const sql = "SELECT x FROM generate_series(1, ?::int) AS x ORDER BY x";
    const first = await c.query(sql, [2], { id: "re", rows: 10 });
    expect(first.rows).toEqual([[1], [2]]);
    const again = await c.execute("re", [5], { rows: 2 });
    expect(again).toMatchObject({ id: "re", done: false, rows: [[1], [2]] });
    const rows = [...again.rows];
    let r = again;
    while (!r.done) {
      r = await c.fetchMore("re", 2);
      rows.push(...r.rows);
    }
    expect(rows).toEqual([[1], [2], [3], [4], [5]]);
    await c.closeQuery("re");

    const p = await c.prepare(sql, { id: "prep" });
    const e1 = await c.execute(p.id, [3], { rows: 1 });
    expect(e1).toMatchObject({ id: "prep", done: false, rows: [[1]] });
    const more = await c.fetchMore("prep", 10);
    expect(more).toMatchObject({ done: true, rows: [[2], [3]] });
    await c.closeQuery("prep");
  });

  it("cancels a running execute by its own request id", async () => {
    const p = await c.prepare("SELECT pg_sleep(?::float8)", { id: "sleepy" });
    const running = failure(c.execute(p.id, [20], { id: "sleepy-run" }));
    await new Promise((res) => setTimeout(res, 500));
    expect(await c.cancel("sleepy-run")).toEqual({
      running: true,
      executing: true,
    });
    expect(await running).toMatchObject({
      requestId: "sleepy-run",
      requestType: "execute",
      cancelled: true,
    });
    await c.closeQuery(p.id);
  });

  it("binds dates, timestamps, booleans, uuids and json", async () => {
    const r = await c.query(
      "SELECT ?::date + 1 AS d, ?::timestamp AS ts, NOT ?::boolean AS b, ?::uuid AS u, (?::jsonb)->>'a' AS j",
      [
        "2025-01-31",
        "2025-01-31 10:00:00",
        true,
        "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
        '{"a":"x"}',
      ],
    );
    expect(r.rows[0]?.[0]).toMatch(/^2025-02-01/);
    expect(r.rows[0]?.slice(2)).toEqual([
      false,
      "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
      "x",
    ]);
  });

  it("describes a statement's columns and parameters without running it", async () => {
    const p = await c.prepare(
      "SELECT ?::numeric(10,2) AS amount, ?::text AS label, ?::int AS n",
    );
    expect(p.parameters.map((x) => x.jdbcType)).toEqual([2, 12, 4]);
    expect(p.columns.map((x) => x.name)).toEqual(["amount", "label", "n"]);
    await c.closeQuery(p.id);
  });

  // The server runs each request on its own thread, so two statements can be in flight at once; which one
  // reaches pgjdbc first is up to the threads. (The protocol tests check replies that come back out of order.)
  it("matches each reply to its request when two statements are in flight", async () => {
    const [slow, fast] = await Promise.all([
      c.query("SELECT 'slow' AS which, pg_sleep(0.5)", [], { id: "two-slow" }),
      c.query("SELECT 'fast' AS which", [], { id: "two-fast" }),
    ]);
    expect([slow.id, slow.rows[0]?.[0]]).toEqual(["two-slow", "slow"]);
    expect([fast.id, fast.rows[0]?.[0]]).toEqual(["two-fast", "fast"]);
  });

  it("turns a server error into a typed error with the SQLSTATE", async () => {
    const e = await failure(
      c.query("SELECT * FROM no_such_table_here", [], { id: "bad" }),
    );
    expect(e).toMatchObject({
      reason: "request",
      requestId: "bad",
      requestType: "sql",
      sqlstate: "42P01",
      cancelled: false,
      timedOut: false,
    });
    expect(e.message).toMatch(/no_such_table_here/);
    const p = await failure(c.query("SELECT ?::int / 0", [1]));
    expect(p).toMatchObject({
      requestType: "prepare_sql_execute",
      sqlstate: "22012",
    });
  });

  it("stops a statement at its timeout and says so", async () => {
    const t0 = Date.now();
    const e = await failure(
      c.query("SELECT pg_sleep(20)", [], { timeoutMs: 1000 }),
    );
    expect(e).toMatchObject({
      sqlstate: "57014",
      timedOut: true,
      cancelled: false,
    });
    expect(Date.now() - t0).toBeLessThan(6000);
    expect((await c.query("SELECT 1")).rows).toEqual([[1]]);
  });

  it("cancels a running statement by its request id", async () => {
    const t0 = Date.now();
    const running = failure(
      c.query("SELECT pg_sleep(20)", [], { id: "sleeper" }),
    );
    await new Promise((res) => setTimeout(res, 500));
    expect(await c.cancel("sleeper")).toEqual({
      running: true,
      executing: true,
    });
    const e = await running;
    expect(e).toMatchObject({
      sqlstate: "57014",
      cancelled: true,
      timedOut: false,
    });
    expect(Date.now() - t0).toBeLessThan(6000);
    expect(await c.cancel("sleeper")).toEqual({
      running: false,
      executing: false,
    });
  });

  it("cancels every statement in flight", async () => {
    const a = failure(c.query("SELECT pg_sleep(20)"));
    const b = failure(c.query("SELECT pg_sleep(19)"));
    await new Promise((res) => setTimeout(res, 500));
    await c.cancelAll();
    expect((await a).cancelled).toBe(true);
    expect((await b).cancelled).toBe(true);
    expect(c.inFlight()).toEqual([]);
  });

  it("reads the catalog; rows are positional, in the JDBC order", async () => {
    const schemas = await c.catalog("schemas", { schema: "pg_catalog" });
    expect(schemas.rows.map((row) => row[0])).toContain("pg_catalog");
    const tables = await c.catalog("tables", {
      schema: "pg_catalog",
      table: "pg_class",
    });
    expect(tables.rows.map((row) => row[2])).toEqual(["pg_class"]);
    const cols = await c.catalog("columns", {
      schema: "pg_catalog",
      table: "pg_class",
      rows: 5,
      id: "cols",
    });
    expect(cols.done).toBe(false);
    const names = cols.rows.map((row) => row[3]);
    let r = cols;
    while (!r.done) {
      r = await c.fetchMore("cols", 100);
      names.push(...r.rows.map((row) => row[3]));
    }
    expect(names).toContain("relname");
    expect(names.length).toBeGreaterThan(20);
    await c.catalog("primary_keys", {
      schema: "pg_catalog",
      table: "pg_class",
    });
    await c.catalog("foreign_keys", {
      schema: "pg_catalog",
      table: "pg_class",
    });
  });

  it("keeps the password out of a failed sign-on", async () => {
    const e = await failure(
      startMapepire(server, { ...reader, password: "not-the-password-x9" }),
    );
    expect(e.sqlstate).toBe("28P01");
    expect(e.message).not.toContain("not-the-password-x9");
  }, 60_000);
});

describe.skipIf(missing)("Mapepire client transactions on PostgreSQL", () => {
  let w: MapepireClient;
  beforeAll(async () => {
    w = await startMapepire(server, writer);
    await w.query("CREATE TEMPORARY TABLE nf_mapepire_tx (x int)");
  }, 60_000);
  afterAll(async () => {
    await w?.close();
  });

  const count = async () =>
    (await w.query("SELECT count(*) FROM nf_mapepire_tx")).rows[0]?.[0];

  it("commits, rolls back and switches autocommit", async () => {
    expect(await w.setAutoCommit(false)).toEqual({ autocommit: false });
    const ins = await w.query("INSERT INTO nf_mapepire_tx VALUES (?)", [1]);
    expect(ins).toMatchObject({ hasResults: false, updateCount: 1 });
    await w.rollback();
    expect(await count()).toBe(0);
    await w.query("INSERT INTO nf_mapepire_tx VALUES (2)");
    expect(await w.commit()).toEqual({ autocommit: false });
    await w.rollback();
    expect(await count()).toBe(1);
    expect(await w.setAutoCommit(true)).toEqual({ autocommit: true });
  });
});

describe.skipIf(missing)(
  "Mapepire client lifecycle with the real server",
  () => {
    it("fails a waiting request when the server is killed", async () => {
      const c = await startMapepire(server, reader);
      try {
        const waiting = failure(c.query("SELECT pg_sleep(20)"));
        await new Promise((res) => setTimeout(res, 300));
        process.kill(c.pid as number, "SIGKILL");
        const e = await waiting;
        expect(e.reason).toBe("exited");
        expect(e.message).toMatch(/SIGKILL/);
      } finally {
        await c.close();
      }
    }, 60_000);

    it("fails a statement whose result does not fit in memory, instead of answering with no rows", async () => {
      const c = await startMapepire(
        { ...server, jvmArgs: ["-Xmx64m"] },
        reader,
      );
      try {
        // pgjdbc holds these rows, and the server runs out of memory converting them: an Error, not an SQLException.
        const e = await failure(
          c.query(
            "SELECT repeat('x', 150000) FROM generate_series(1, 200)",
            [],
            { id: "big", rows: 100_000 },
          ),
        );
        expect(e).toMatchObject({ reason: "request", requestId: "big" });
        expect(e.message).toMatch(/OutOfMemoryError/);
      } finally {
        await c.close();
      }
    }, 60_000);

    it("closes the server with exit, and the process is gone", async () => {
      const c = await startMapepire(server, reader);
      await c.close();
      expect(() => process.kill(c.pid as number, 0)).toThrow();
      expect((await failure(c.query("SELECT 1"))).reason).toBe("closed");
    }, 60_000);
  },
);
