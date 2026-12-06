// A type: toolbox source over MySQL: the sidecar's MySQL engine through nf, end to end. It needs the sidecar built
// (npm run build:toolbox) and the local MySQL container (docs/dbs/toolbox.md#mysql); it seeds its own database,
// NF_MYSQL_TEST_DATABASE or shop_toolbox_test, with node scripts/mysql-db.mjs. Without MySQL on NF_MYSQL_HOST and
// NF_MYSQL_PORT (127.0.0.1:53306) the file is skipped.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import { beforeAll, describe, expect, it } from "vitest";
import { connectToolbox } from "../../src/adapters/toolbox/index.js";
import { loadConfig } from "../../src/cli/config.js";
import { configSources } from "../../src/cli/sources.js";
import { runConformance } from "../../src/conformance/index.js";
import { EXIT } from "../../src/runtime/errors.js";
import { run, type SourceSpec } from "../../src/runtime/run.js";

const root = new URL("../../", import.meta.url).pathname;
const host = process.env.NF_MYSQL_HOST ?? "127.0.0.1";
const port = Number(process.env.NF_MYSQL_PORT ?? 53306);
const database = process.env.NF_MYSQL_TEST_DATABASE ?? "shop_toolbox_test";
const reachable = await new Promise<boolean>((done) => {
  const s = connect({ host, port }, () => {
    s.destroy();
    done(true);
  });
  s.on("error", () => done(false));
  s.setTimeout(1000, () => {
    s.destroy();
    done(false);
  });
});
if (!reachable)
  console.warn(
    `test/toolbox/mysql.test.ts is skipped: no MySQL on ${host}:${port}`,
  );

const dir = mkdtempSync(join(tmpdir(), "nf-toolbox-mysql-"));
const SOURCE = (user = "nf_reader", password = "nf-reader-dev", extra = "") =>
  `kind: source
name: shop-mysql
type: mysql
host: ${host}
port: ${port}
database: ${database}
user: ${user}
password: ${password}
${extra}`;
const TOOLS = `---
kind: tool
name: region-revenue
type: mysql-sql
source: shop-mysql
description: Revenue of one region.
parameters:
  - name: region
    type: string
    description: The region's name.
statement: |
  SELECT r.name AS region, SUM(l.amount) AS revenue
  FROM order_lines l JOIN orders o ON o.id = l.order_id JOIN customers c ON c.id = o.customer_id
  JOIN regions r ON r.id = c.region_id WHERE r.name = ? GROUP BY r.name
---
kind: tool
name: session
type: mysql-sql
source: shop-mysql
description: The session settings a Toolbox tool runs with.
statement: SELECT @@transaction_read_only AS ro, @@time_zone AS tz
`;
/** A Toolbox file in its own folder, beside an nf.yaml that names it; the path of the nf.yaml. */
function files(toolsText: string, source = "") {
  const d = mkdtempSync(join(dir, "cfg-"));
  writeFileSync(join(d, "tools.yaml"), toolsText);
  writeFileSync(
    join(d, "nf.yaml"),
    `sources:\n  shop:\n    type: toolbox\n    file: tools.yaml\n${source.replace(/^/gm, "    ")}\nrunsDir: runs\n`,
  );
  return { tools: join(d, "tools.yaml"), config: join(d, "nf.yaml") };
}
const reader = files(SOURCE() + TOOLS);
const writer = files(SOURCE("nf_rw", "nf-rw-dev") + TOOLS);

const META = `export const meta = { name: "toolbox-mysql-test", description: "a run on a MySQL Toolbox source" };\n`;
const go = (body: string, spec: Partial<SourceSpec> = {}) =>
  run({
    script: META + body,
    sources: {
      shop: {
        connect: () => connectToolbox({ name: "shop", file: reader.tools }),
        tools: ["region-revenue", "session"],
        ...spec,
      },
    },
    runsDir: null,
    progress: () => {},
  });

describe.skipIf(!reachable)(
  "a MySQL source through the Toolbox sidecar",
  () => {
    beforeAll(() => {
      execFileSync(
        process.execPath,
        [join(root, "scripts", "mysql-db.mjs"), database],
        { stdio: "pipe" },
      );
    }, 120_000);

    it("signs on as the file's account, with MySQL's card, and binds ? parameters", async () => {
      const a = await connectToolbox({ name: "shop", file: reader.tools });
      try {
        expect(a.card).toMatchObject({
          engine: "mysql",
          level: 2,
          parameters: { style: "question" },
          features: { readOnly: "connection", columnOrigin: false },
        });
        expect(a.identity).toMatchObject({
          user: "nf_reader@%",
          safe: true,
          canWrite: false,
        });
        const r = await a.execute(
          "SELECT id, amount, order_id FROM order_lines WHERE id = ?",
          [1],
          { maxRows: 10, timeoutMs: 10_000 },
        );
        expect(r.rows).toEqual([{ id: 1, amount: "158.16", order_id: 6077 }]);
        expect(r.columns[1]).toMatchObject({ type: "decimal", scale: 2 });
      } finally {
        await a.close();
      }
    });

    it("lists the source's engine as mysql without connecting", () => {
      const [s] = configSources(loadConfig(reader.config));
      expect(s).toMatchObject({ type: "toolbox", engine: "mysql" });
    });

    it("reaches conformance level 2, with an account that may write", async () => {
      const report = await runConformance({
        connect: () => connectToolbox({ name: "shop", file: writer.tools }),
        allowWritableReader: true,
      });
      const failed = report.cases.filter((c) => c.status === "fail");
      expect(failed, JSON.stringify(failed)).toEqual([]);
      expect(report).toMatchObject({
        engine: "mysql",
        declared: 2,
        reached: 2,
      });
    }, 300_000);

    it("gives DATETIME no zone, with and without parameters", async () => {
      const a = await connectToolbox({ name: "shop", file: reader.tools });
      try {
        const text =
          "SELECT CAST('2025-03-01 10:20:30.5' AS DATETIME(1)) AS dt, CAST(FROM_UNIXTIME(0) AS DATETIME) AS z, TIMESTAMP('2025-03-01 10:20:30') AS ts, X'0102' AS b";
        const plain = await a.execute(text, [], { timeoutMs: 10_000 });
        const bound = await a.execute(`${text} WHERE 1 = ?`, [1], {
          timeoutMs: 10_000,
        });
        expect(plain.rows).toEqual([
          {
            dt: "2025-03-01T10:20:30.5",
            z: "1970-01-01T00:00:00",
            ts: "2025-03-01T10:20:30",
            b: "AQI=",
          },
        ]);
        expect(bound.rows).toEqual(plain.rows);
      } finally {
        await a.close();
      }
    });

    it("describes a statement with ? parameters and a trailing comment, and gives TIMESTAMP a Z and YEAR as an integer", async () => {
      const { envelope } = await go(`export default async () => {
        const a = await sql\`SELECT id, status FROM orders WHERE id = \${1}\`.describe();
        const b = await sql\`SELECT id FROM orders -- the end\`.describe();
        const r = await sql\`SELECT CREATE_TIME AS ct, CAST('2025' AS YEAR) AS y FROM information_schema.TABLES
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \${"orders"}\`;
        return { a: a.map((c) => c.name), b: b.map((c) => c.name), types: r.columns.map((c) => c.type), row: r[0] };
      }`);
      expect(envelope.ok, JSON.stringify(envelope.error)).toBe(true);
      expect(envelope.result).toMatchObject({
        a: ["id", "status"],
        b: ["id"],
        types: ["timestamp", "integer"],
        row: {
          ct: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/),
          y: 2025,
        },
      });
    });

    it("leaves no session setting behind for a Toolbox tool, and runs the tool from a script", async () => {
      const { envelope } = await go(`export default async () => {
      await sql\`SELECT 1 AS one\`;
      const [s] = await tools.session({});
      const [r] = await tools["region-revenue"]({ region: "Central" });
      return { ro: Number(s.ro), tz: s.tz, revenue: Number(r.revenue) };
    }`);
      expect(envelope.ok, JSON.stringify(envelope.error)).toBe(true);
      expect(envelope.result).toEqual({
        ro: 0,
        tz: "SYSTEM",
        revenue: 2912040.92,
      });
    });

    it("refuses a routine on the source's block list", async () => {
      const { envelope } = await go(
        "export default async () => sql`SELECT GET_LOCK('nf', 0) AS l`",
        { block: { statements: [], routines: ["get_lock"] } },
      );
      expect(envelope.error).toMatchObject({
        code: "READ_ONLY",
        message: expect.stringMatching(/get_lock/i),
      });
    });

    it("stops a statement past the run's time budget on the server", async () => {
      const t = performance.now();
      const { envelope } = await run({
        script: `${META}export default async () => sql\`SELECT SLEEP(30) AS s\``,
        sources: {
          shop: {
            connect: () => connectToolbox({ name: "shop", file: reader.tools }),
          },
        },
        runsDir: null,
        budget: { seconds: 1 },
        progress: () => {},
      });
      expect(envelope.error?.code).toBe("TIME_EXCEEDED");
      expect(performance.now() - t).toBeLessThan(10_000);
      const a = await connectToolbox({ name: "shop", file: reader.tools });
      try {
        const r = await a.execute(
          "SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST WHERE INFO LIKE 'SELECT SLEEP(30)%'",
          [],
          { timeoutMs: 10_000 },
        );
        expect(r.rows).toEqual([{ n: 0 }]);
      } finally {
        await a.close();
      }
    });

    it("refuses restricted columns, which MySQL's results cannot be checked for", async () => {
      const { envelope } = await go("export default async () => 1", {
        tools: [],
        restricted: ["shop.customers.name"],
      });
      expect(envelope.error?.code).toBe("BAD_CONFIG");
    });

    it.each(["'true'", "'1'"])(
      "refuses a source whose queryParams set multiStatements to %s",
      async (v) => {
        const f = files(
          SOURCE(
            "nf_reader",
            "nf-reader-dev",
            `queryParams:\n  multiStatements: ${v}\n`,
          ),
        );
        await expect(
          connectToolbox({ name: "shop", file: f.tools }),
        ).rejects.toMatchObject({
          code: "BAD_CONFIG",
          message: expect.stringMatching(/multiStatements/),
        });
      },
    );

    it("runs the example through the built nf, with an envelope the schema accepts", () => {
      const validate = new Ajv2020({ strict: false }).compile(
        JSON.parse(
          readFileSync(join(root, "spec", "envelope.schema.json"), "utf8"),
        ),
      );
      const r = spawnSync(
        process.execPath,
        [
          join(root, "dist", "src", "cli", "main.js"),
          "run",
          join(root, "examples", "toolbox", "mysql", "region-revenue.ts"),
          "--config",
          join(root, "examples", "toolbox", "mysql", "nf.yaml"),
          "--quiet",
        ],
        {
          encoding: "utf8",
          env: { ...process.env, NF_MYSQL_DATABASE: database },
        },
      );
      const envelope = JSON.parse(r.stdout);
      expect(r.status, JSON.stringify(envelope.error)).toBe(EXIT.ok);
      expect(validate(envelope), JSON.stringify(validate.errors)).toBe(true);
      expect(envelope.result).toEqual({ tool: 2912040.92, sql: 2912040.92 });
      expect(envelope.sources[0]).toMatchObject({ level: 2 });
    });
  },
);
