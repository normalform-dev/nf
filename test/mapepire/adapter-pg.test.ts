// The mapepire adapter with the postgresql profile: PostgreSQL through pgjdbc and the Mapepire server, against the
// compose container (npm run db:up). The file reseeds its database first, like the tests in test/pg.
//
// Build the server and fetch the drivers first: scripts/build-mapepire.sh. The tests are skipped when the jars
// are missing.
//   NF_MAPEPIRE_DIR         where build-mapepire.sh put the jars; default .nf/mapepire
//   NF_PGHOST, NF_PGPORT    default 127.0.0.1:54329
//   NF_PGDATABASE           default shop
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error: a plain JavaScript module without types
import { seed } from "../../examples/seed.mjs";
import {
  connectMapepire,
  type MapepireAdapter,
  type MapepireConfig,
} from "../../src/adapters/mapepire/index.js";
import { EXIT } from "../../src/runtime/errors.js";
import { run } from "../../src/runtime/run.js";

const root = new URL("../../", import.meta.url).pathname;
process.env.NF_MAPEPIRE_DIR ??= join(root, ".nf", "mapepire");
const dir = process.env.NF_MAPEPIRE_DIR;
const missing =
  !existsSync(join(dir, "mapepire-server.jar")) ||
  !existsSync(join(dir, "postgresql.jar"));
const host = process.env.NF_PGHOST ?? "127.0.0.1";
const port = Number(process.env.NF_PGPORT ?? "54329");
const database = process.env.NF_PGDATABASE ?? "shop";
const adminUrl =
  process.env.NF_ADMIN_URL ??
  `postgres://postgres:nf-admin-dev@${host}:${port}/${database}`;
const cfg: MapepireConfig = {
  name: "shop",
  engine: "postgresql",
  host,
  port,
  database,
  user: "nf_reader",
  password: "nf-reader-dev",
  writer: { user: "nf_writer", password: "nf-writer-dev" },
};
const validateCard = new Ajv2020({ strict: false }).compile(
  JSON.parse(readFileSync(join(root, "spec", "card.schema.json"), "utf8")),
);
const validateEnvelope = new Ajv2020({ strict: false }).compile(
  JSON.parse(readFileSync(join(root, "spec", "envelope.schema.json"), "utf8")),
);
const opts = (timeoutMs = 10_000, callId?: string) => ({
  maxRows: 1000,
  timeoutMs,
  ...(callId ? { callId } : {}),
});
const failure = async (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: unknown) => e as { code?: string; sqlstate?: string; message: string },
  );

describe.skipIf(missing)(
  "the mapepire adapter on PostgreSQL through pgjdbc",
  () => {
    let a: MapepireAdapter;
    const admin = new pg.Client({ connectionString: adminUrl });
    beforeAll(async () => {
      await seed(adminUrl);
      await admin.connect();
      a = await connectMapepire(cfg);
    }, 120_000);
    afterAll(async () => {
      await a?.close();
      await admin.end();
    });

    it("signs on as the reader, which may only read, and states level 3 with a writer", () => {
      expect(validateCard(a.card), JSON.stringify(validateCard.errors)).toBe(
        true,
      );
      expect(a.card).toMatchObject({
        engine: "postgresql",
        level: 3,
        contract: "1.0",
        features: { readOnly: "transaction" },
      });
      expect(a.identity).toEqual({
        user: "nf_reader",
        safe: true,
        canWrite: false,
        reasons: [],
      });
      expect(a.writerUser).toBe("nf_writer");
      expect(a.job).toBeNull();
    });

    it("sends each value in its portable wire form", async () => {
      const r = await a.execute(
        `SELECT 10.10::numeric(10,2) AS price, 9007199254740993::bigint AS big, 42 AS small, 'NaN'::float8 AS nan,
      DATE '2025-01-31' AS d, TIMESTAMPTZ '2025-01-31 10:00:00+00' AS tz, TIMESTAMP '2025-01-31 10:00:00.5' AS ts,
      '{"a":[1,2]}'::jsonb AS j, '\\x0102'::bytea AS b, true AS yes, NULL::text AS nothing`,
        [],
        opts(),
      );
      expect(r.rows).toEqual([
        {
          price: "10.10",
          big: "9007199254740993",
          small: 42,
          nan: "NaN",
          d: "2025-01-31",
          tz: "2025-01-31T10:00:00Z",
          ts: "2025-01-31T10:00:00.5",
          j: { a: [1, 2] },
          b: "AQI=",
          yes: true,
          nothing: null,
        },
      ]);
      expect(r.columns.map((c) => c.type)).toEqual([
        "decimal",
        "integer",
        "integer",
        "float",
        "date",
        "timestamp",
        "timestamp",
        "json",
        "bytes",
        "boolean",
        "text",
      ]);
      expect(r.columns[0]).toMatchObject({ scale: 2 });
    });

    it("binds parameters and stops at maxRows, reading past one block", async () => {
      const r = await a.execute(
        "SELECT x FROM generate_series(1, ?::int) AS x ORDER BY x",
        [25_000],
        { maxRows: 20_000, timeoutMs: 20_000 },
      );
      expect(r.truncated).toBe(true);
      expect(r.rows).toHaveLength(20_000);
      expect(r.rows.at(-1)).toEqual({ x: 20_000 });
      const all = await a.execute(
        "SELECT x FROM generate_series(1, 3) AS x",
        [],
        opts(),
      );
      expect(all).toMatchObject({
        truncated: false,
        rows: [{ x: 1 }, { x: 2 }, { x: 3 }],
      });
    });

    it("describes without running, explains with an estimate, and reads the catalog", async () => {
      expect(await a.describe("SELECT id, amount FROM order_lines")).toEqual([
        { name: "id", type: "integer", nativeType: "int4" },
        { name: "amount", type: "decimal", nativeType: "numeric", scale: 2 },
      ]);
      expect(
        await failure(a.describe("SELECT nope FROM orders")),
      ).toMatchObject({ code: "UNKNOWN_COLUMN", sqlstate: "42703" });
      const ex = await a.explain("SELECT * FROM orders WHERE id < ?", [100]);
      expect(ex.estimatedRows).toBeGreaterThan(0);
      expect((await a.catalog.tables()).map((t) => t.name)).toEqual([
        "customers",
        "order_lines",
        "orders",
        "regions",
      ]);
      expect(
        (await a.catalog.columns("orders")).map((c) => [
          c.name,
          c.type,
          c.primaryKey,
        ]),
      ).toEqual([
        ["id", "integer", true],
        ["customer_id", "integer", false],
        ["order_date", "date", false],
        ["status", "text", false],
      ]);
      expect(await a.catalog.keys("order_lines")).toEqual([
        {
          schema: "public",
          table: "order_lines",
          kind: "primary",
          name: "order_lines_pkey",
          columns: ["id"],
          references: null,
        },
        {
          schema: "public",
          table: "order_lines",
          kind: "foreign",
          name: "order_lines_order_id_fkey",
          columns: ["order_id"],
          references: { schema: "public", table: "orders", columns: ["id"] },
        },
      ]);
      expect(
        (await a.catalog.schemas()).find((s) => s.schema === "public"),
      ).toEqual({ schema: "public", default: true });
    });

    it("maps errors to the common codes, and refuses writes on the read path", async () => {
      expect(
        await failure(a.execute("SELECT nope FROM orders", [], opts())),
      ).toMatchObject({ code: "UNKNOWN_COLUMN", position: 8 });
      expect(
        await failure(a.execute("SELECT * FROM nope", [], opts())),
      ).toMatchObject({ code: "UNKNOWN_TABLE" });
      expect(await failure(a.execute("SELEC 1", [], opts()))).toMatchObject({
        code: "SYNTAX",
      });
      expect(
        await failure(a.execute("CREATE TEMP TABLE t (x int)", [], opts())),
      ).toMatchObject({ code: "READ_ONLY", sqlstate: "25006" });
      expect(
        await failure(
          a.execute("INSERT INTO regions VALUES (99, 'x')", [], opts()),
        ),
      ).toMatchObject({ code: "READ_ONLY" });
      expect(
        await failure(a.execute("SELECT 1; DELETE FROM regions", [], opts())),
      ).toMatchObject({ code: "SYNTAX" });
      expect(
        await failure(a.execute("SELECT $$x$$", [], opts())),
      ).toMatchObject({ code: "SYNTAX" });
      expect(
        (await admin.query("SELECT COUNT(*)::int AS n FROM regions")).rows[0].n,
      ).toBe(5);
    });

    it("rolls back after every statement, so a setting a statement changes does not reach the next", async () => {
      await a.execute(
        "SELECT set_config('search_path', 'nowhere', false) AS s",
        [],
        opts(),
      );
      expect(
        (
          await a.execute(
            "SELECT current_setting('search_path') AS p",
            [],
            opts(),
          )
        ).rows[0]?.p,
      ).not.toBe("nowhere");
      await a.execute(
        "SELECT set_config('default_transaction_read_only', 'off', false) AS s",
        [],
        opts(),
      );
      expect(
        await failure(a.execute("CREATE TEMP TABLE t (x int)", [], opts())),
      ).toMatchObject({ code: "READ_ONLY" });
    });

    it("stops a statement at its deadline, and cancels one call by its id while the next one runs", async () => {
      const t0 = Date.now();
      expect(
        await failure(a.execute("SELECT pg_sleep(10)", [], opts(1000))),
      ).toMatchObject({ code: "TIMEOUT" });
      expect(Date.now() - t0).toBeLessThan(5000);
      const slow = a.execute(
        "SELECT pg_sleep(10) AS s",
        [],
        opts(20_000, "q1"),
      );
      const next = a.execute("SELECT 2 AS n", [], opts(20_000, "q2"));
      await new Promise((res) => setTimeout(res, 500));
      await a.cancel("q1");
      expect(await failure(slow)).toMatchObject({ code: "TIMEOUT" });
      expect((await next).rows).toEqual([{ n: 2 }]);
      expect(Date.now() - t0).toBeLessThan(10_000);
    }, 30_000);

    it("writes on the writer in a transaction, and rolls it back unless asked to commit", async () => {
      const out = await a.transaction!(
        async (tx) => {
          const r = await tx.execute(
            "UPDATE regions SET name = ? WHERE id = ? RETURNING *",
            ["Renamed", 1],
          );
          return r.rows;
        },
        { commit: false, timeoutMs: 10_000 },
      );
      expect(out).toEqual([{ id: 1, name: "Renamed" }]);
      expect(
        (await admin.query("SELECT name FROM regions WHERE id = 1")).rows[0]
          .name,
      ).toBe("North");
    });

    it("proposes a change through the runtime, at level 3", async () => {
      const out = await run({
        script: `export const meta = { name: "propose", description: "an UPDATE, proposed" };
        export default async function () { return await propose(sql\`UPDATE regions SET name = 'Nord' WHERE id = 1\`); }`,
        sources: { shop: { connect: () => connectMapepire(cfg) } },
        mode: "propose",
        runsDir: null,
        progress: () => {},
      });
      expect(
        validateEnvelope(out.envelope),
        JSON.stringify(validateEnvelope.errors),
      ).toBe(true);
      expect(out.exit).toBe(EXIT.ok);
      expect(out.envelope.changes).toMatchObject([
        { verb: "UPDATE", table: "regions", affected: 1, applied: false },
      ]);
      expect(out.envelope.sources[0]).toMatchObject({
        engine: "postgresql",
        level: 3,
        writer: { user: "nf_writer" },
      });
      expect(
        (await admin.query("SELECT name FROM regions WHERE id = 1")).rows[0]
          .name,
      ).toBe("North");
    });
  },
);
