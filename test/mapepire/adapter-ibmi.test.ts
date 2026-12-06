// The mapepire adapter with the db2i profile, against a real IBM i through jt400. Skipped unless NF_IBMI_TESTS=1,
// so CI never runs it. It reads the shop that examples/mapepire/seed-ibmi.mjs loads into the library NFSCRATCH (or
// NF_IBMI_LIBRARY), and every write it tries is one the read path must refuse, so nothing on the system changes.
//
//   scripts/build-mapepire.sh                               # once: the server jar, pgjdbc and jt400
//   node --env-file=.env examples/mapepire/seed-ibmi.mjs             # once: the shop in NFSCRATCH
//   NF_IBMI_TESTS=1 node --env-file=.env node_modules/.bin/vitest run test/mapepire/adapter-ibmi.test.ts
//
// .env holds DB2i_HOST, DB2i_USER and DB2i_PASS. Never print them: the tests only pass them to the adapter.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  connectMapepire,
  type MapepireAdapter,
  type MapepireConfig,
} from "../../src/adapters/mapepire/index.js";

const root = new URL("../../", import.meta.url).pathname;
process.env.NF_MAPEPIRE_DIR ??= join(root, ".nf", "mapepire");
const dir = process.env.NF_MAPEPIRE_DIR;
const { DB2i_HOST: host, DB2i_USER: user, DB2i_PASS: password } = process.env;
const library = (process.env.NF_IBMI_LIBRARY || "NFSCRATCH").toUpperCase();
const enabled = process.env.NF_IBMI_TESTS === "1";
if (
  enabled &&
  (!host ||
    !user ||
    !password ||
    !existsSync(join(dir, "mapepire-server.jar")) ||
    !existsSync(join(dir, "jt400.jar")))
) {
  throw new Error(
    "NF_IBMI_TESTS=1 needs DB2i_HOST, DB2i_USER and DB2i_PASS, and the jars from scripts/build-mapepire.sh",
  );
}
const ibmiConfig: MapepireConfig = {
  name: "ibmi",
  engine: "db2i",
  host,
  user,
  password,
  library,
  allowWritableReader: true,
};
const validateCard = new Ajv2020({ strict: false }).compile(
  JSON.parse(readFileSync(join(root, "spec", "card.schema.json"), "utf8")),
);
const opts = (timeoutMs = 20_000, callId?: string) => ({
  maxRows: 1000,
  timeoutMs,
  ...(callId ? { callId } : {}),
});
const failure = async (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: unknown) => e as { code?: string; sqlstate?: string; message: string },
  );
// A bounded recursive query that keeps a job busy for well over the tests' timeouts until it is stopped.
const SLOW =
  "WITH r(n) AS (SELECT 1 FROM sysibm.sysdummy1 UNION ALL SELECT n + 1 FROM r WHERE n < 30000000) SELECT count(*) AS n FROM r";

describe.skipIf(!enabled)(
  "the mapepire adapter on Db2 for i through jt400",
  () => {
    let a: MapepireAdapter;
    beforeAll(async () => {
      a = await connectMapepire(ibmiConfig);
    }, 120_000);
    afterAll(async () => {
      await a?.close();
    });

    it("signs on, states level 2, and reports the job and the profile's special authorities", async () => {
      expect(validateCard(a.card), JSON.stringify(validateCard.errors)).toBe(
        true,
      );
      expect(a.card).toMatchObject({
        engine: "db2i",
        level: 2,
        contract: "1.0",
        limit: "fetch-first",
      });
      expect(a.card.version).toMatch(/^7\.\d+$/);
      expect(a.job?.split("/")).toHaveLength(3);
      // A profile with *ALLOBJ, *SECADM or *SERVICE is unsafe, whatever the source sets; the runtime refuses it
      // unless the source sets allowSpecialAuthorities.
      const special = a.identity.reasons.filter((r) =>
        r.startsWith("special authority"),
      );
      expect(a.identity).toMatchObject({
        safe: special.length === 0,
        canWrite: true,
      });
      expect(a.identity.user.toUpperCase()).toBe(user!.toUpperCase());
      expect(a.writerUser).toBeUndefined();
      expect(a.transaction).toBeUndefined();
      const counts = await a.execute(
        `SELECT (SELECT COUNT(*) FROM regions) AS regions, (SELECT COUNT(*) FROM order_lines) AS order_lines FROM sysibm.sysdummy1`,
        [],
        opts(),
      );
      expect(
        counts.rows,
        `run examples/mapepire/seed-ibmi.mjs to load ${library}`,
      ).toEqual([{ regions: 5, order_lines: 60000 }]);
    });

    it("sends each value in its portable wire form, with folded names in lower case", async () => {
      const r = await a.execute(
        `SELECT CAST(10.10 AS DECIMAL(10,2)) AS price, CAST(9007199254740993 AS BIGINT) AS big, 42 AS small,
      DATE('2025-01-31') AS d, TIMESTAMP('2025-01-31-10.00.00.123456') AS ts, CAST('abc' AS CHAR(5)) AS ch, CAST(X'0102' AS VARBINARY(4)) AS bin,
      CAST(1.5 AS DOUBLE) AS dbl, CAST(NULL AS INTEGER) AS nothing, 1 AS "Quoted" FROM sysibm.sysdummy1`,
        [],
        opts(),
      );
      expect(r.rows).toEqual([
        {
          price: "10.10",
          big: "9007199254740993",
          small: 42,
          d: "2025-01-31",
          ts: "2025-01-31T10:00:00.123456",
          ch: "abc",
          bin: "AQI=",
          dbl: 1.5,
          nothing: null,
          Quoted: 1,
        },
      ]);
      expect(r.columns.map((c) => c.type)).toEqual([
        "decimal",
        "integer",
        "integer",
        "date",
        "timestamp",
        "text",
        "bytes",
        "float",
        "integer",
        "integer",
      ]);
    });

    it("binds parameters, stops at maxRows, describes, explains without an estimate and reads the catalog", async () => {
      const r = await a.execute(
        "SELECT id FROM order_lines WHERE id <= ? ORDER BY id",
        [20],
        { maxRows: 5, timeoutMs: 20_000 },
      );
      expect(r).toMatchObject({
        truncated: true,
        rows: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }],
      });
      expect(await a.describe("SELECT id, amount FROM order_lines")).toEqual([
        { name: "id", type: "integer", nativeType: "INTEGER" },
        { name: "amount", type: "decimal", nativeType: "DECIMAL", scale: 2 },
      ]);
      expect(
        await a.explain("SELECT * FROM orders WHERE id < ?", [100]),
      ).toMatchObject({ estimatedRows: null });
      expect(
        await failure(a.explain("SELECT nope FROM orders", [])),
      ).toMatchObject({ code: "UNKNOWN_COLUMN" });
      expect((await a.catalog.tables()).map((t) => t.name)).toEqual([
        "CUSTOMERS",
        "ORDERS",
        "ORDER_LINES",
        "REGIONS",
      ]);
      expect(
        (await a.catalog.columns("orders")).map((c) => [
          c.name,
          c.type,
          c.primaryKey,
        ]),
      ).toEqual([
        ["ID", "integer", true],
        ["CUSTOMER_ID", "integer", false],
        ["ORDER_DATE", "date", false],
        ["STATUS", "text", false],
      ]);
      const keys = await a.catalog.keys(`${library}.order_lines`);
      expect(
        keys.map((k) => [k.kind, k.columns, k.references?.table ?? null]),
      ).toEqual([
        ["primary", ["ID"], null],
        ["foreign", ["ORDER_ID"], "ORDERS"],
      ]);
      expect(
        (await a.catalog.schemas()).find((s) => s.schema === library),
      ).toEqual({ schema: library, default: true });
    }, 60_000);

    it("maps errors to the common codes", async () => {
      expect(
        await failure(a.execute("SELECT nope FROM orders", [], opts())),
      ).toMatchObject({ code: "UNKNOWN_COLUMN", sqlstate: "42703" });
      expect(
        await failure(a.execute("SELECT * FROM nope", [], opts())),
      ).toMatchObject({ code: "UNKNOWN_TABLE", sqlstate: "42704" });
      expect(
        await failure(
          a.execute("SELECT 1 FROM sysibm.sysdummy1 GROUP BY", [], opts()),
        ),
      ).toMatchObject({ code: "SYNTAX" });
      expect(
        await failure(a.execute("SELEC 1 FROM sysibm.sysdummy1", [], opts())),
      ).toMatchObject({ code: "SYNTAX", sqlstate: "42505" });
      expect(
        await failure(
          a.execute(
            "SELECT 1 FROM sysibm.sysdummy1; DELETE FROM regions",
            [],
            opts(),
          ),
        ),
      ).toMatchObject({ code: "SYNTAX" });
    });

    it("refuses every write on the read path, including one inside a query, and the rows stay as they were", async () => {
      expect(
        await failure(
          a.execute("INSERT INTO regions VALUES (99, 'x')", [], opts()),
        ),
      ).toMatchObject({ code: "READ_ONLY", sqlstate: "42505" });
      expect(
        await failure(a.execute("DELETE FROM regions", [], opts())),
      ).toMatchObject({ code: "READ_ONLY" });
      expect(
        await failure(a.execute("SET SCHEMA QGPL", [], opts())),
      ).toMatchObject({ code: "READ_ONLY" });
      // A plain CALL reaches Db2, which runs it with the profile's authority; this procedure does not exist. A CALL
      // as a JDBC escape is refused before it is sent, in every mode.
      expect(
        await failure(
          a.execute(`CALL ${library}.NF_NO_SUCH_PROC()`, [], opts()),
        ),
      ).not.toMatchObject({ code: "READ_ONLY" });
      expect(
        await failure(
          a.execute(`{call ${library}.NF_NO_SUCH_PROC()}`, [], opts()),
        ),
      ).toMatchObject({ code: "SYNTAX" });
      expect(
        await failure(
          a.execute(`? = CALL ${library}.NF_NO_SUCH_PROC()`, [], opts()),
        ),
      ).toMatchObject({ code: "SYNTAX" });
      expect(
        await failure(
          a.execute(
            "DECLARE GLOBAL TEMPORARY TABLE session.nf_x (x INT)",
            [],
            opts(),
          ),
        ),
      ).toMatchObject({ code: "READ_ONLY" });
      // jt400 passes a data-change table reference as a query; commitment control on the read path refuses it.
      expect(
        await failure(
          a.execute(
            "SELECT * FROM FINAL TABLE (INSERT INTO regions VALUES (99, 'x'))",
            [],
            opts(),
          ),
        ),
      ).toMatchObject({ code: "READ_ONLY" });
      expect(
        (
          await a.execute(
            "SELECT COUNT(*) AS n, CURRENT SCHEMA AS s FROM regions",
            [],
            opts(),
          )
        ).rows,
      ).toEqual([{ n: 5, s: library }]);
    });

    it("stops a statement at its deadline, and cancels one call by its id while the next one runs", async () => {
      const t0 = Date.now();
      expect(await failure(a.execute(SLOW, [], opts(2000)))).toMatchObject({
        code: "TIMEOUT",
      });
      expect(Date.now() - t0).toBeLessThan(10_000);
      const slow = a.execute(SLOW, [], opts(60_000, "q1"));
      const next = a.execute(
        "SELECT 2 AS n FROM sysibm.sysdummy1",
        [],
        opts(60_000, "q2"),
      );
      await new Promise((res) => setTimeout(res, 1500));
      await a.cancel("q1");
      expect(await failure(slow)).toMatchObject({ code: "TIMEOUT" });
      expect((await next).rows).toEqual([{ n: 2 }]);
      expect(Date.now() - t0).toBeLessThan(20_000);
    }, 60_000);

    it("lists only routines that exist on this system, in QSYS2, SYSTOOLS, SYSPROC or QSYS", async () => {
      const names = a.card.guard.sideEffectRoutines.map((r) => r.toUpperCase());
      const found = new Set<string>();
      for (let i = 0; i < names.length; i += 50) {
        const chunk = names.slice(i, i + 50);
        const r = await a.execute(
          `SELECT DISTINCT ROUTINE_NAME AS name FROM QSYS2.SYSROUTINES WHERE ROUTINE_SCHEMA IN ('QSYS2', 'SYSTOOLS', 'SYSPROC', 'QSYS')
        AND ROUTINE_NAME IN (${chunk.map(() => "?").join(", ")})`,
          chunk,
          opts(),
        );
        for (const row of r.rows) found.add(String(row.name));
      }
      expect(names.filter((n) => !found.has(n))).toEqual([]);
    }, 60_000);
  },
);
