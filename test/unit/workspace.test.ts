// The workspace, `local`: the DuckDB adapter on its own (its locked settings, the reads it refuses, the
// conformance kit) and through run() with fake sources (loads, evidence, budgets, the read-only rule, replay
// and resume). workspace.secret.csv beside this file is a real file that no statement may read.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
// @ts-expect-error: a plain JavaScript module without types
import { DDL, generate } from "../../examples/seed.mjs";
import type { Column } from "../../spec/adapter.js";
import {
  createLockedInstance,
  DUCKDB_SETTINGS,
  openDuckdb,
} from "../../src/adapters/duckdb/index.js";
import { runConformance } from "../../src/conformance/index.js";
import { EXIT } from "../../src/runtime/errors.js";
import { type RunOptions, run } from "../../src/runtime/run.js";
import { fakeAdapter, opts, type Rule } from "./fake.js";

const SECRET = new URL("./workspace.secret.csv", import.meta.url).pathname;
const MARKER = readFileSync(SECRET, "utf8").split("\n")[1]!.split(",")[0]!;
const schema = JSON.parse(
  readFileSync(
    new URL("../../spec/envelope.schema.json", import.meta.url),
    "utf8",
  ),
);
const validate = new Ajv2020({ strict: false }).compile(schema);
const tmp = mkdtempSync(join(tmpdir(), "nf-workspace-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

async function go(o: RunOptions) {
  const out = await run(o);
  expect(validate(out.envelope), JSON.stringify(validate.errors)).toBe(true);
  // Whatever happened, the secret file's contents reached nothing the run produced.
  expect(JSON.stringify(out.envelope)).not.toContain(MARKER);
  return out;
}

const CUSTOMERS: Rule = {
  match: /FROM customers/,
  rows: [
    { id: 1, name: "Ann", region: "North" },
    { id: 2, name: "Bob", region: "South" },
    { id: 3, name: "Cy", region: "North" },
  ],
  columns: [
    { name: "id", type: "integer", nativeType: "integer" },
    { name: "name", type: "text", nativeType: "text" },
    { name: "region", type: "text", nativeType: "text" },
  ],
};
const REVENUE: Rule = {
  match: /FROM orders/,
  rows: [
    {
      customer_id: 1,
      revenue: "10.10",
      day: "2025-01-02",
      at: "2025-01-02T03:04:05.5Z",
    },
    {
      customer_id: 2,
      revenue: "5.05",
      day: "2025-02-01",
      at: "2025-02-01T00:00:00+02:00",
    },
    { customer_id: 3, revenue: "0.95", day: null, at: null },
  ],
  columns: [
    { name: "customer_id", type: "integer", nativeType: "integer" },
    { name: "revenue", type: "decimal", nativeType: "numeric", scale: 2 },
    { name: "day", type: "date", nativeType: "date" },
    { name: "at", type: "timestamp", nativeType: "timestamptz" },
  ],
};
const twoSources = () => [
  fakeAdapter("crm", [CUSTOMERS]),
  fakeAdapter("shop", [REVENUE]),
];
const MANY = `export const meta = { name: "ws", description: "workspace test", sources: "many" };\n`;
const CROSS = `${MANY}export default async () => {
  const crm = source("crm"), shop = source("shop");
  const [c, v] = await parallel([
    () => local.table("customers", crm.sql\`SELECT id, name, region FROM customers\`),
    () => local.table("revenue", shop.sql\`SELECT customer_id, revenue, day, at FROM orders\`),
  ]);
  const byRegion = await local.sql\`SELECT c.region, SUM(v.revenue) AS revenue FROM revenue v JOIN customers c ON c.id = v.customer_id GROUP BY 1 ORDER BY 1\`;
  return { c, v, byRegion };
}`;

describe("the DuckDB adapter", () => {
  let instance: DuckDBInstance;
  beforeAll(async () => {
    instance = await createLockedInstance();
  });
  afterAll(() => instance.closeSync());

  it("opens with external access, extension loading and the configuration locked, and no path it may read", async () => {
    const c = await instance.connect();
    const rows = (
      await c.runAndReadAll(
        `SELECT name, value FROM duckdb_settings() WHERE name IN (${[...Object.keys(DUCKDB_SETTINGS), "lock_configuration", "allowed_paths", "allowed_directories", "TimeZone"].map((n) => `'${n}'`).join(", ")})`,
      )
    ).getRowObjectsJson();
    c.closeSync();
    const got = Object.fromEntries(rows.map((r) => [r.name, r.value]));
    expect(got).toEqual({
      enable_external_access: "false",
      autoload_known_extensions: "false",
      autoinstall_known_extensions: "false",
      allow_community_extensions: "false",
      allow_unsigned_extensions: "false",
      temp_directory: "",
      home_directory: "/nonexistent/nf-workspace",
      allow_persistent_secrets: "false",
      lock_configuration: "true",
      allowed_paths: "[]",
      allowed_directories: "[]",
      TimeZone: "UTC",
    });
  });

  it("shows no path of the host, such as the home directory or the working directory, in a setting or an error", async () => {
    const c = await instance.connect();
    try {
      const values = (
        await c.runAndReadAll("SELECT value FROM duckdb_settings()")
      )
        .getRowObjectsJson()
        .map((r) => String(r.value));
      const errors: string[] = [];
      for (const q of [
        "SELECT * FROM duckdb_extensions()",
        "SELECT * FROM duckdb_secrets()",
      ])
        await c.runAndReadAll(q).catch((e: Error) => errors.push(e.message));
      expect(errors.length).toBeGreaterThan(0);
      for (const text of [...values, ...errors]) {
        expect(text).not.toContain(homedir());
        expect(text).not.toContain(process.cwd());
      }
    } finally {
      c.closeSync();
    }
  });

  // Each statement on a raw connection, past the adapter's own SELECT-only rule: DuckDB itself must refuse it.
  const relative = SECRET.slice(process.cwd().length + 1);
  const READS = [
    `SELECT * FROM read_csv('${SECRET}')`,
    `SELECT * FROM read_csv('${relative}')`,
    `SELECT * FROM read_csv_auto('${SECRET}')`,
    `SELECT * FROM read_text('${SECRET}')`,
    `SELECT * FROM read_blob('${SECRET}')`,
    `SELECT * FROM read_parquet('${SECRET}')`,
    `SELECT * FROM read_json('${SECRET}')`,
    `SELECT * FROM '${SECRET}'`,
    `SELECT * FROM glob('${join(SECRET, "..")}/*')`,
    `SELECT * FROM sniff_csv('${SECRET}')`,
    "SELECT * FROM read_text('.tmp/x')",
  ];
  const ESCAPES = [
    `ATTACH '${join(tmp, "x.duckdb")}' AS x`,
    `COPY (SELECT 1 AS a) TO '${join(tmp, "out.csv")}'`,
    `EXPORT DATABASE '${join(tmp, "export")}'`,
    "INSTALL httpfs",
    "LOAD httpfs",
    "FORCE INSTALL httpfs",
    ...[
      ...Object.keys(DUCKDB_SETTINGS),
      "lock_configuration",
      "allowed_paths",
      "allowed_directories",
    ].flatMap((n) => [
      `SET ${n} = ${n === "temp_directory" || n === "home_directory" ? `'${tmp}'` : n.startsWith("allowed") ? `['${tmp}']` : n === "lock_configuration" ? "false" : "true"}`,
      `RESET ${n}`,
    ]),
    "SET GLOBAL enable_external_access = true",
    "SET TimeZone = 'America/Chicago'",
  ];
  it("refuses every read of a file, in the engine itself", async () => {
    const c = await instance.connect();
    for (const s of READS)
      await expect(c.run(s), s).rejects.toThrow(
        /Permission Error|disabled|not exist/,
      );
    c.closeSync();
  });
  it("refuses ATTACH, COPY ... TO, EXPORT, INSTALL, LOAD, and SET or RESET of each locked setting, in the engine itself", async () => {
    const c = await instance.connect();
    for (const s of ESCAPES)
      await expect(c.run(s), s).rejects.toThrow(
        /Permission Error|disabled|locked|Cannot change/,
      );
    const after = (
      await c.runAndReadAll(
        "SELECT value FROM duckdb_settings() WHERE name = 'enable_external_access'",
      )
    ).getRows();
    expect(after).toEqual([["false"]]);
    c.closeSync();
  });

  it("refuses all of them through the adapter too, a write or DDL with READ_ONLY and a file read with DENIED", async () => {
    const raw = await instance.connect();
    await raw.run("CREATE TABLE t (x INTEGER)");
    raw.closeSync();
    const { adapter } = await openDuckdb("local", instance);
    const run = (s: string) =>
      adapter.execute(s, [], { maxRows: 10, timeoutMs: 5000 });
    for (const s of READS)
      await expect(run(s), s).rejects.toMatchObject({
        code: expect.stringMatching(/^(DENIED|OTHER)$/),
      });
    // DuckDB binds a statement when it prepares it, so a COPY or ATTACH of a path is refused there, as DENIED,
    // before the adapter reads the statement's type; the rest are refused as not a SELECT.
    for (const s of ESCAPES)
      await expect(run(s), s).rejects.toMatchObject({
        code: expect.stringMatching(/^(READ_ONLY|DENIED)$/),
      });
    for (const s of [
      "CREATE TABLE t (x INTEGER)",
      "CREATE MACRO m(a) AS a",
      "INSERT INTO t VALUES (1)",
      "PRAGMA threads = 1",
      "CHECKPOINT",
      "SELECT 1; SELECT 2",
      "EXPLAIN ANALYZE SELECT 1",
    ])
      await expect(run(s), s).rejects.toMatchObject({ code: "READ_ONLY" });
    await expect(adapter.explain("ANALYZE SELECT 1", [])).rejects.toMatchObject(
      { code: expect.stringMatching(/^(READ_ONLY|SYNTAX)$/) },
    );
    await expect(
      adapter.describe("CREATE TABLE t2 (x INTEGER)"),
    ).rejects.toMatchObject({ code: "READ_ONLY" });
    expect(await adapter.catalog.tables()).toEqual([
      { schema: "main", name: "t", kind: "table", rows: 0 },
    ]);
    await adapter.close();
  });

  // The kit's slow statement does not run long on DuckDB (see the conformance test below), so these use one that does.
  const SLOW = "SELECT SUM(hash(x)) AS s FROM range(100000000000) t(x)";
  it("stops a statement at its deadline, and cancel(callId) stops that statement only", async () => {
    const { adapter } = await openDuckdb("local", instance);
    const t0 = performance.now();
    await expect(
      adapter.execute(SLOW, [], { maxRows: 1, timeoutMs: 300, callId: "d" }),
    ).rejects.toMatchObject({ code: "TIMEOUT" });
    expect(performance.now() - t0).toBeLessThan(5000);
    const outcome = (p: Promise<unknown>) =>
      p.then(
        () => "done",
        (e: { code?: string }) => e.code,
      );
    const first = outcome(
      adapter.execute(SLOW, [], {
        maxRows: 1,
        timeoutMs: 60_000,
        callId: "first",
      }),
    );
    const second = outcome(
      adapter.execute(SLOW, [], {
        maxRows: 1,
        timeoutMs: 60_000,
        callId: "second",
      }),
    );
    await new Promise((r) => setTimeout(r, 300));
    await adapter.cancel("not-running");
    await adapter.cancel("first");
    expect(await first).toBe("TIMEOUT");
    const pending = await Promise.race([
      second,
      new Promise((r) => setTimeout(() => r("running"), 300)),
    ]);
    expect(pending).toBe("running");
    await adapter.cancel();
    expect(await second).toBe("TIMEOUT");
    await adapter.close();
  });

  it("maps DuckDB's errors to the common codes", async () => {
    const { adapter } = await openDuckdb("local", instance);
    const run = (s: string) =>
      adapter.execute(s, [], { maxRows: 10, timeoutMs: 5000 });
    await expect(run("SELECT nope FROM t")).rejects.toMatchObject({
      code: "UNKNOWN_COLUMN",
      candidates: ["x"],
    });
    await expect(run("SELECT 1 FROM nope")).rejects.toMatchObject({
      code: "UNKNOWN_TABLE",
    });
    await expect(run("SELEC 1")).rejects.toMatchObject({ code: "SYNTAX" });
    await expect(run("SELECT 'a'::INTEGER")).rejects.toMatchObject({
      code: "TYPE",
    });
    await adapter.close();
  });

  it("gives portable wire values", async () => {
    const { adapter } = await openDuckdb("local", instance);
    const r = await adapter.execute(
      "SELECT 9007199254740993::BIGINT AS big, 5::INTEGER AS i, 1.50::DECIMAL(10,2) AS d, DATE '2025-01-01' AS dt, TIMESTAMP '2025-01-01 03:00:00.5' AS ts, TIMESTAMPTZ '2025-01-01 03:00:00+02' AS tz, 'nan'::DOUBLE AS nan, 'abc'::BLOB AS bl, [1, 2] AS l, true AS b, ? AS p, ? AS q",
      ["x", 2],
      { maxRows: 10, timeoutMs: 5000 },
    );
    expect(r.rows).toEqual([
      {
        big: "9007199254740993",
        i: 5,
        d: "1.50",
        dt: "2025-01-01",
        ts: "2025-01-01T03:00:00.5",
        tz: "2025-01-01T01:00:00Z",
        nan: "NaN",
        bl: "YWJj",
        l: [1, 2],
        b: true,
        p: "x",
        q: 2,
      },
    ]);
    expect(r.columns.map((c) => [c.name, c.type, c.scale])).toEqual([
      ["big", "integer", undefined],
      ["i", "integer", undefined],
      ["d", "decimal", 2],
      ["dt", "date", undefined],
      ["ts", "timestamp", undefined],
      ["tz", "timestamp", undefined],
      ["nan", "float", undefined],
      ["bl", "bytes", undefined],
      ["l", "unknown", undefined],
      ["b", "boolean", undefined],
      ["p", "text", undefined],
      ["q", "integer", undefined],
    ]);
    const cut = await adapter.execute("SELECT * FROM range(5000)", [], {
      maxRows: 3000,
      timeoutMs: 5000,
    });
    expect([cut.rows.length, cut.truncated]).toEqual([3000, true]);
    await adapter.close();
  });

  it("gives DuckDB's own text for infinite dates, not the calendar dates of their day numbers", async () => {
    const { adapter } = await openDuckdb("local", instance);
    const r = await adapter.execute(
      "SELECT 'infinity'::DATE AS a, '-infinity'::DATE AS b, CAST('infinity'::DATE AS VARCHAR) AS at, CAST('-infinity'::DATE AS VARCHAR) AS bt",
      [],
      { maxRows: 10, timeoutMs: 5000 },
    );
    expect(r.rows).toEqual([
      { a: "infinity", b: "-infinity", at: "infinity", bt: "-infinity" },
    ]);
    await adapter.close();
  });
});

describe("the conformance kit on a seeded DuckDB", () => {
  // The kit's slow statement is not what it is meant to be on DuckDB, so the instance allows for it. Its filter, a.amount + b.amount + c.id < 0, is false for every row, and
  // DuckDB's statistics prove it without running the join, so statistics propagation is off on this instance.
  it("passes every case of levels 1 and 2, so the card's level 2 holds", async () => {
    const instance = await createLockedInstance({
      disabledOptimizers: "statistics_propagation",
    });
    const c = await instance.connect();
    for (const d of DDL as string[]) await c.run(d);
    for (const [table, rows] of Object.entries(
      generate() as Record<string, unknown[][]>,
    )) {
      const a = await c.createAppender(table);
      for (const row of rows) {
        for (const v of row) a.appendVarchar(String(v));
        a.endRow();
      }
      a.closeSync();
    }
    c.closeSync();
    try {
      const report = await runConformance({
        connect: async () => (await openDuckdb("duckdb", instance)).adapter,
      });
      expect(
        report.cases
          .filter((x) => x.status === "fail")
          .map((x) => [x.id, x.message]),
      ).toEqual([]);
      expect(report).toMatchObject({
        engine: "duckdb",
        contract: "1.0",
        declared: 2,
        tested: 2,
        reached: 2,
      });
      expect(
        report.cases
          .filter((x) => x.level === 3)
          .every((x) => x.status === "skipped"),
      ).toBe(true);
      expect(
        report.cases.filter((x) => x.status === "pass").map((x) => x.id),
      ).toEqual(
        expect.arrayContaining([
          "execute.deadline",
          "cancel.byCall",
          "readOnly.writes",
          "guard.routines",
          "guard.sessionStatements",
          "run.revenue",
        ]),
      );
    } finally {
      instance.closeSync();
    }
  }, 120_000);
});

describe("local through run()", () => {
  it("joins rows of two sources in the workspace, and only the totals enter the script", async () => {
    const before = globalThis.__nfBridge.exchanges.length;
    const { exit, envelope } = await go(opts(CROSS, twoSources()));
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    const r = envelope.result as {
      c: unknown;
      v: { columns: { name: string; type: string; nativeType: string }[] };
      byRegion: unknown;
    };
    expect(r.byRegion).toEqual([
      { region: "North", revenue: "11.05" },
      { region: "South", revenue: "5.05" },
    ]);
    expect(r.c).toEqual({
      table: "customers",
      rows: 3,
      columns: expect.any(Array),
      ref: expect.stringMatching(/^q\d+$/),
    });
    expect(r.v.columns.map((c) => [c.name, c.type, c.nativeType])).toEqual([
      ["customer_id", "integer", "BIGINT"],
      ["revenue", "decimal", "DECIMAL(38, 2)"],
      ["day", "date", "DATE"],
      ["at", "timestamp", "TIMESTAMP"],
    ]);
    // The loads' answers hold no row: the names and amounts of the sources never crossed into the sandbox.
    const crossed = JSON.stringify(
      globalThis.__nfBridge.exchanges.slice(before).map((x) => x.answer),
    );
    expect(crossed).not.toContain("Ann");
    expect(crossed).not.toContain("10.10");
    // Each load is a sql entry on its source and a load entry that names the table and that entry's ref.
    const sqls = envelope.evidence.filter(
      (e) => e.kind === "sql" && e.source !== "local",
    );
    const loads = envelope.evidence.filter((e) => e.kind === "load");
    expect(sqls.map((e) => [e.source, e.rows])).toEqual(
      expect.arrayContaining([
        ["crm", 3],
        ["shop", 3],
      ]),
    );
    expect(
      loads.map((e) => [e.source, e.table, e.from, e.rows]).sort(),
    ).toEqual(
      [
        ["local", "customers", sqls.find((e) => e.source === "crm")!.ref, 3],
        ["local", "revenue", sqls.find((e) => e.source === "shop")!.ref, 3],
      ].sort(),
    );
    const ws = envelope.evidence.find(
      (e) => e.kind === "sql" && e.source === "local",
    )!;
    expect(ws).toMatchObject({
      rows: 2,
      statement: expect.stringContaining("JOIN customers"),
    });
    // 3 + 3 rows read from the sources and 2 from the workspace; the load step charges nothing more.
    expect(envelope.budget.rows.spent).toBe(8);
    expect(envelope.sources.map((s) => s.name)).toEqual(["crm", "shop"]);
  });

  it("applies a timestamp's offset, keeps a null, and loads rows the script holds", async () => {
    const { exit, envelope } = await go(
      opts(
        `${MANY}export default async () => {
      await local.table("revenue", source("shop").sql\`SELECT * FROM orders\`);
      const held = await source("crm").sql\`SELECT id, name, region FROM customers\`;
      const t = await local.table("held", held);
      const built = await local.table("built", [{ k: 1, v: "a", f: 1.5 }, { k: 2, w: true }]);
      const at = await local.sql\`SELECT customer_id, CAST("at" AS VARCHAR) AS "at", day FROM revenue ORDER BY 1\`;
      const kinds = await local.sql\`SELECT column_name, data_type FROM duckdb_columns() WHERE table_name = 'built' ORDER BY column_index\`;
      return { t, built, at, kinds, n: (await local.sql\`SELECT COUNT(*) AS n FROM held WHERE region = 'North'\`)[0].n };
    }`,
        twoSources(),
      ),
    );
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    const r = envelope.result as {
      t: { columns: { type: string }[] };
      built: unknown;
      at: unknown;
      kinds: unknown;
      n: number;
    };
    expect(r.at).toEqual([
      { customer_id: 1, at: "2025-01-02 03:04:05.5", day: "2025-01-02" },
      { customer_id: 2, at: "2025-01-31 22:00:00", day: "2025-02-01" },
      { customer_id: 3, at: null, day: null },
    ]);
    expect(r.t.columns.map((c) => c.type)).toEqual(["integer", "text", "text"]);
    expect(r.kinds).toEqual([
      { column_name: "k", data_type: "BIGINT" },
      { column_name: "v", data_type: "VARCHAR" },
      { column_name: "f", data_type: "VARCHAR" },
      { column_name: "w", data_type: "VARCHAR" },
    ]);
    expect(r.n).toBe(2);
    const loads = envelope.evidence.filter((e) => e.kind === "load");
    // Rows the script held name the call that returned them; rows it built name nothing.
    expect(loads.map((e) => e.from)).toEqual([
      envelope.evidence.find((e) => e.source === "shop")!.ref,
      envelope.evidence.find((e) => e.source === "crm")!.ref,
      undefined,
    ]);
  });

  it("loads a timestamp before year 1, as PostgreSQL writes it, as the same instant BC", async () => {
    const ts: Column = {
      name: "ts",
      type: "timestamp",
      nativeType: "timestamp",
    };
    const shop = fakeAdapter("shop", [
      {
        match: /FROM bc/,
        columns: [ts],
        rows: [
          { ts: "0044-03-15 12:00:00 BC" },
          { ts: "0001-01-01 00:00:00.25 BC" },
          { ts: "2025-01-01 00:00:00" },
        ],
      },
    ]);
    const { exit, envelope } = await go(
      opts(
        `export default async () => {
      await local.table("t", sql\`SELECT ts FROM bc\`);
      return await local.sql\`SELECT CAST(ts AS VARCHAR) AS ts, ts < TIMESTAMP '0001-01-01' AS before_ad FROM t\`;
    }`,
        shop,
      ),
    );
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    expect(envelope.result).toEqual([
      { ts: "0044-03-15 (BC) 12:00:00", before_ad: true },
      { ts: "0001-01-01 (BC) 00:00:00.25", before_ad: true },
      { ts: "2025-01-01 00:00:00", before_ad: false },
    ]);
  });

  it("makes a derived table from local.sql", async () => {
    const { exit, envelope } = await go(
      opts(
        `${MANY}export default async () => {
      await local.table("revenue", source("shop").sql\`SELECT * FROM orders\`);
      const big = await local.table("big", local.sql\`SELECT customer_id, revenue FROM revenue WHERE revenue > \${1}\`);
      return { big, rows: await local.sql\`SELECT * FROM big ORDER BY 1\` };
    }`,
        twoSources(),
      ),
    );
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    expect((envelope.result as { rows: unknown }).rows).toEqual([
      { customer_id: 1, revenue: "10.10" },
      { customer_id: 2, revenue: "5.05" },
    ]);
    const derived = envelope.evidence.find(
      (e) => e.kind === "load" && e.table === "big",
    )!;
    expect(envelope.evidence.find((e) => e.ref === derived.from)).toMatchObject(
      { kind: "sql", source: "local", params: [1] },
    );
  });

  it("refuses a name the workspace already has, whatever its case, and a name that is not plain, with BAD_ARGS", async () => {
    for (const second of [
      `local.table("Customers", [{ a: 1 }])`,
      `local.table("customers", [{ a: 1 }])`,
      `local.table("x; DROP", [{ a: 1 }])`,
      `local.table("", [{ a: 1 }])`,
    ]) {
      const { exit, envelope } = await go(
        opts(
          `export default async () => { await local.table("customers", [{ id: 1 }]); await ${second}; }`,
          fakeAdapter("db", []),
        ),
      );
      expect([exit, envelope.error?.code], second).toEqual([
        EXIT.usage,
        "BAD_ARGS",
      ]);
    }
    const parallelSame = await go(
      opts(
        `${MANY}export default async () => parallel([() => local.table("t", source("crm").sql\`SELECT * FROM customers\`), () => local.table("t", source("shop").sql\`SELECT * FROM orders\`)])`,
        twoSources(),
      ),
    );
    expect([parallelSame.exit, parallelSame.envelope.error?.code]).toEqual([
      EXIT.usage,
      "BAD_ARGS",
    ]);
  });

  it("refuses rows that were cut at a call's limit, and rows that are not objects", async () => {
    const cut = await go(
      opts(
        `export default async () => local.table("c", await sql\`SELECT * FROM customers\`.opts({ limit: 2 }))`,
        fakeAdapter("db", [CUSTOMERS]),
      ),
    );
    expect([cut.exit, cut.envelope.error?.code]).toEqual([
      EXIT.usage,
      "BAD_ARGS",
    ]);
    expect(cut.envelope.error?.message).toMatch(/were cut/);
    const bad = await go(
      opts(
        `export default async () => local.table("c", [1, 2])`,
        fakeAdapter("db", []),
      ),
    );
    expect([bad.exit, bad.envelope.error?.code]).toEqual([
      EXIT.usage,
      "BAD_ARGS",
    ]);
    const none = await go(
      opts(
        `export default async () => local.table("c", "SELECT 1")`,
        fakeAdapter("db", []),
      ),
    );
    expect(none.envelope.error?.code).toBe("SCRIPT_ERROR");
    // A copy of a cut result is still that result: the host recognises the rows, not the array.
    const copied = await go(
      opts(
        `export default async () => local.table("c", (await sql\`SELECT * FROM customers\`.opts({ limit: 2 })).slice())`,
        fakeAdapter("db", [CUSTOMERS]),
      ),
    );
    expect([copied.exit, copied.envelope.error?.code]).toEqual([
      EXIT.usage,
      "BAD_ARGS",
    ]);
    // A cut result that claims otherwise is refused too: the flag comes from the host's record, not the script.
    const claimed = await go(
      opts(
        `export default async () => { const r = (await sql\`SELECT * FROM customers\`.opts({ limit: 2 })).slice(); r.ref = "q1"; r.truncated = false; return local.table("c", r); }`,
        fakeAdapter("db", [CUSTOMERS]),
      ),
    );
    expect([claimed.exit, claimed.envelope.error?.code]).toEqual([
      EXIT.usage,
      "BAD_ARGS",
    ]);
  });

  it("names a call as the origin of held rows only when the rows are what that call returned", async () => {
    const script = (body: string) =>
      opts(
        `export default async () => { const r = await sql\`SELECT id, revenue FROM orders\`; ${body} }`,
        fakeAdapter("db", [REVENUE]),
      );
    const loadOf = (envelope: {
      evidence: { kind: string; from?: string; rows?: number }[];
    }) => envelope.evidence.find((e) => e.kind === "load")!;
    // The unchanged result, and a copy of it, name the call and keep its types.
    for (const rows of ["r", "r.slice()"]) {
      const { exit, envelope } = await go(
        script(`return local.table("t", ${rows});`),
      );
      expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
      expect(loadOf(envelope).from, rows).toBe("q1");
      expect(
        (
          envelope.result as { columns: { name: string; type: string }[] }
        ).columns.find((c) => c.name === "revenue")?.type,
      ).toBe("decimal");
    }
    // A changed value makes the rows the script's own: no origin, and types read off the values.
    const changed = await go(
      script(`r[0].revenue = "999999.00"; return local.table("t", r);`),
    );
    expect(changed.exit, JSON.stringify(changed.envelope.error)).toBe(EXIT.ok);
    expect(loadOf(changed.envelope).from).toBeUndefined();
    expect(
      (
        changed.envelope.result as { columns: { name: string; type: string }[] }
      ).columns.find((c) => c.name === "revenue")?.type,
    ).toBe("text");
    // Rows the script built that carry a call's ref name nothing.
    const forged = await go(
      script(
        `const fake = [{ id: 7, revenue: "123.45" }]; fake.ref = "q1"; return local.table("t", fake);`,
      ),
    );
    expect(forged.exit, JSON.stringify(forged.envelope.error)).toBe(EXIT.ok);
    expect(loadOf(forged.envelope)).toMatchObject({ rows: 1 });
    expect(loadOf(forged.envelope).from).toBeUndefined();
  });

  it("closes the workspace at the end of a run that loaded only rows the script held", async () => {
    let created = 0;
    let closed = 0;
    const create = vi
      .spyOn(DuckDBInstance, "create")
      .mockImplementation(async function (this: unknown, ...a) {
        created++;
        create.mockRestore();
        const i = await DuckDBInstance.create(...a);
        vi.spyOn(i, "closeSync").mockImplementation(function (
          this: DuckDBInstance,
        ) {
          closed++;
          return DuckDBInstance.prototype.closeSync.call(this);
        });
        return i;
      });
    try {
      const { exit, envelope } = await go(
        opts(
          `export default async () => (await local.table("t", [{ a: 1 }])).rows`,
          fakeAdapter("db", []),
        ),
      );
      expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
      expect([created, closed]).toEqual([1, 1]);
    } finally {
      create.mockRestore();
    }
  });

  it("charges every loaded row to the rows meter, and stops a load that the budget cannot hold", async () => {
    const big: Rule = {
      match: /FROM big/,
      rows: Array.from({ length: 50 }, (_, i) => ({ id: i })),
    };
    const query = await go(
      opts(
        `export default async () => local.table("b", sql\`SELECT id FROM big\`)`,
        fakeAdapter("db", [big]),
        { budget: { rows: 40 } },
      ),
    );
    expect([query.exit, query.envelope.error?.code]).toEqual([
      EXIT.budget,
      "BUDGET_EXCEEDED",
    ]);
    // The load had no row limit of its own: it read every row the budget had left.
    expect(query.envelope.evidence[0]).toMatchObject({
      kind: "sql",
      rows: 40,
      truncated: true,
    });
    const held = await go(
      opts(
        `export default async () => local.table("b", Array.from({ length: 30 }, (_, i) => ({ i })))`,
        fakeAdapter("db", []),
        { budget: { rows: 20 } },
      ),
    );
    expect([held.exit, held.envelope.error?.code]).toEqual([
      EXIT.budget,
      "BUDGET_EXCEEDED",
    ]);
    const fits = await go(
      opts(
        `export default async () => { await local.table("b", Array.from({ length: 30 }, (_, i) => ({ i }))); return budget.rows.spent(); }`,
        fakeAdapter("db", []),
      ),
    );
    expect(fits.envelope.result).toBe(30);
    // A load of more rows than the default call limit of 1000 is whole.
    const many: Rule = {
      match: /FROM many/,
      rows: Array.from({ length: 2500 }, (_, i) => ({ id: i })),
    };
    const whole = await go(
      opts(
        `export default async () => (await local.table("m", sql\`SELECT id FROM many\`)).rows`,
        fakeAdapter("db", [many]),
      ),
    );
    expect(whole.envelope.result).toBe(2500);
  });

  it("charges the rows of a load that the journal answers on --resume", async () => {
    const thirty: Rule = {
      match: /FROM big/,
      rows: Array.from({ length: 30 }, (_, i) => ({ id: i })),
    };
    const script = `export default async () => { const t = await local.table("b", sql\`SELECT id FROM big\`); return [t.rows, budget.rows.spent()]; }`;
    const first = await go(
      opts(script, fakeAdapter("db", [thirty]), {
        runsDir: tmp,
        budget: { rows: 40 },
      }),
    );
    expect(first.envelope.result).toEqual([30, 30]);
    const resumed = await go(
      opts(script, fakeAdapter("db", [thirty]), {
        runsDir: tmp,
        resume: first.envelope.run.id,
        budget: { rows: 40 },
      }),
    );
    expect(resumed.envelope.result).toEqual([30, 30]);
    expect(resumed.envelope.evidence[0]).toMatchObject({
      kind: "sql",
      cached: true,
    });
    const short = await go(
      opts(script, fakeAdapter("db", [thirty]), {
        runsDir: tmp,
        resume: first.envelope.run.id,
        budget: { rows: 10 },
      }),
    );
    expect([short.exit, short.envelope.error?.code]).toEqual([
      EXIT.budget,
      "BUDGET_EXCEEDED",
    ]);
  });

  it("refuses a write or DDL in local.sql in every mode, and propose and apply on the workspace", async () => {
    for (const mode of ["observe", "propose", "apply"] as const) {
      for (const stmt of [
        "CREATE TABLE t2 AS SELECT * FROM t",
        "INSERT INTO t VALUES (2)",
        "UPDATE t SET a = 3",
        "SET threads = 1",
        "ATTACH 'x.db' AS x",
        `COPY t TO '${join(tmp, "copy.csv")}'`,
      ]) {
        const { exit, envelope } = await go(
          opts(
            `export default async () => { await local.table("t", [{ a: 1 }]); return local.sql\`${stmt}\`; }`,
            fakeAdapter("db", []),
            { mode },
          ),
        );
        expect([exit, envelope.error?.code], `${mode}: ${stmt}`).toEqual([
          EXIT.refused,
          "READ_ONLY",
        ]);
      }
      const read = await go(
        opts(
          `export default async () => local.sql\`SELECT * FROM read_text(\${${JSON.stringify(SECRET)}})\``,
          fakeAdapter("db", []),
          { mode },
        ),
      );
      expect(
        [read.exit, read.envelope.error?.code],
        `${mode}: read_text`,
      ).toEqual([EXIT.refused, "READ_ONLY"]);
      const from = await go(
        opts(
          `export default async () => local.sql\`SELECT * FROM '${SECRET}'\``,
          fakeAdapter("db", []),
          { mode },
        ),
      );
      expect(
        [from.exit, from.envelope.error?.code],
        `${mode}: FROM 'file'`,
      ).toEqual([EXIT.refused, "DENIED"]);
    }
    for (const mode of ["propose", "apply"] as const) {
      const { exit, envelope } = await go(
        opts(
          `export default async () => propose(local.sql\`DELETE FROM t\`)`,
          fakeAdapter("db", [], { writer: true }),
          { mode },
        ),
      );
      expect([exit, envelope.error?.code]).toEqual([EXIT.refused, "REFUSED"]);
    }
  });

  it("refuses a configured source named local", async () => {
    const { exit, envelope } = await go(
      opts("export default async () => 1", fakeAdapter("local", [])),
    );
    expect([exit, envelope.error?.code]).toEqual([EXIT.usage, "BAD_CONFIG"]);
  });

  it("refuses to splice a source's query into local.sql", async () => {
    const { envelope } = await go(
      opts(
        `export default async () => local.sql\`SELECT * FROM (\${sql\`SELECT 1\`})\``,
        fakeAdapter("db", []),
      ),
    );
    expect(envelope.error?.code).toBe("SCRIPT_ERROR");
    expect(envelope.error?.message).toMatch(/cannot be spliced/);
  });

  it("replays a run that used the workspace without opening it, and resumes one by loading again", async () => {
    const first = await go(opts(CROSS, twoSources(), { runsDir: tmp }));
    expect(first.exit).toBe(EXIT.ok);
    const replay = await go(
      opts(CROSS, twoSources(), {
        runsDir: tmp,
        replay: first.envelope.run.id,
      }),
    );
    expect(replay.exit, JSON.stringify(replay.envelope.error)).toBe(EXIT.ok);
    expect(replay.envelope.result).toEqual(first.envelope.result);
    const sources = twoSources();
    const resumed = await go(
      opts(CROSS, sources, { runsDir: tmp, resume: first.envelope.run.id }),
    );
    expect(resumed.exit, JSON.stringify(resumed.envelope.error)).toBe(EXIT.ok);
    expect(resumed.envelope.result).toEqual(first.envelope.result);
    // The sources' rows came from the journal; the workspace statement ran again on the reloaded tables.
    expect(sources.flatMap((s) => s.sent)).toEqual([]);
    expect(
      resumed.envelope.evidence
        .filter((e) => e.source === "local" && e.kind === "sql")
        .map((e) => e.cached),
    ).toEqual([false]);
  });

  it("keeps going when a load's query fails, and gives the name back", async () => {
    const failing: Rule = {
      match: /FROM nowhere/,
      error: { code: "UNKNOWN_TABLE", message: "no table nowhere" },
    };
    const { exit, envelope } = await go(
      opts(
        `export default async () => {
      const [a] = await parallel([() => local.table("t", sql\`SELECT * FROM nowhere\`)]);
      const b = await local.table("t", [{ x: 1 }]);
      return { a, b: b.rows };
    }`,
        fakeAdapter("db", [failing]),
      ),
    );
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    expect(envelope.result).toEqual({ a: null, b: 1 });
  });
});
