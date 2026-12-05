// Custom connectors: the adapter kit's contract copy and its defineAdapter, loading a connector through
// type: module, and the gate of phase 1's connector part: the SQLite example, packed and installed as a
// package in a project outside the repository, answers the revenue script with the oracle's numbers.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type AdapterDefinition, type DialectCard, defineAdapter } from "../../packages/adapter-kit/src/index.js";
import type { Adapter } from "../../spec/adapter.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const cli = join(root, "dist", "src", "cli", "main.js");
const tmp = mkdtempSync(join(tmpdir(), "nf-connector-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const card = (level: 1 | 2 | 3 = 1, style: "question" | "numbered" = "question"): DialectCard => ({
  contract: "1.0", engine: "test", version: "1", level,
  parameters: { style }, identifiers: { quote: '"', unquotedFold: "lower" }, limit: "limit", catalog: "INFORMATION_SCHEMA",
  features: { describe: false, describeExpressionTypes: false, exactDecimal: true, rowEstimate: false, returning: false, readOnly: "identity", concurrentStatements: true },
  guard: { sideEffectRoutines: [], sessionStatements: [] },
  notes: [],
});
const define = (def: Partial<AdapterDefinition>) => defineAdapter({ name: "t", card: card(), execute: () => ({ rows: [] }), ...def });
const OPTS = { maxRows: 100, timeoutMs: 5_000 };

describe("the kit's contract", () => {
  it("is the same file as spec/adapter.d.ts", () => {
    expect(readFileSync(join(root, "packages", "adapter-kit", "src", "contract.ts"), "utf8")).toBe(readFileSync(join(root, "spec", "adapter.d.ts"), "utf8"));
  });
});

describe("defineAdapter", () => {
  it("reads at most maxRows + 1 rows and closes the iterator", async () => {
    let pulled = 0;
    let closed = false;
    function* rows() {
      try {
        for (let i = 0; i < 1000; i++) {
          pulled++;
          yield [i];
        }
      } finally {
        closed = true;
      }
    }
    const a = define({ execute: () => ({ columns: [{ name: "n", type: "integer" }], rows: rows() }) });
    const r = await a.execute("q", [], { ...OPTS, maxRows: 10 });
    expect(r.rows).toHaveLength(10);
    expect(r.truncated).toBe(true);
    expect(pulled).toBe(11);
    expect(closed).toBe(true);
  });

  it("stops a statement at its deadline and cancels it by call id", async () => {
    const cancelled: (string | undefined)[] = [];
    let signal: AbortSignal | undefined;
    const a = define({
      card: { ...card(2) },
      execute: (_t, _p, o) => {
        signal = o.signal;
        return new Promise(() => {});
      },
      describe: () => [],
      explain: async () => ({ estimatedRows: null, plan: "" }),
      cancel: (id) => void cancelled.push(id),
    });
    await expect(a.execute("q", [], { maxRows: 1, timeoutMs: 30, callId: "q7" })).rejects.toMatchObject({ code: "TIMEOUT" });
    expect(cancelled).toEqual(["q7"]);
    expect(signal?.aborted).toBe(true);
    // A call without an id still cancels only itself: cancel() with no id would stop every statement.
    await expect(a.execute("q", [], { maxRows: 1, timeoutMs: 30 })).rejects.toMatchObject({ code: "TIMEOUT" });
    expect(cancelled[1]).toEqual(expect.any(String));
  });

  it("checks the deadline between rows of a synchronous driver", async () => {
    function* slow() {
      for (let i = 0; i < 100; i++) {
        const until = performance.now() + 10;
        while (performance.now() < until) {}
        yield { n: i };
      }
    }
    const a = define({ execute: () => ({ rows: slow() }) });
    await expect(a.execute("q", [], { maxRows: 1000, timeoutMs: 50 })).rejects.toMatchObject({ code: "TIMEOUT" });
  });

  it("cancels one call and leaves another running", async () => {
    const a = define({
      execute: async (text, _p, o) => {
        await new Promise((ok) => setTimeout(ok, 50));
        if (o.signal.aborted) throw new Error("aborted");
        return { rows: [{ text }] };
      },
    });
    const one = a.execute("one", [], { ...OPTS, callId: "q1" });
    const two = a.execute("two", [], { ...OPTS, callId: "q2" });
    await a.cancel("q1");
    await expect(one).rejects.toMatchObject({ code: "TIMEOUT", message: "the statement was cancelled" });
    expect((await two).rows).toEqual([{ text: "two" }]);
  });

  it("maps SQLSTATE codes and classes to the common codes", async () => {
    const fails = (e: unknown) => define({ execute: () => { throw e; } }).execute("q", [], OPTS);
    await expect(fails(Object.assign(new Error("no such table"), { code: "42P01" }))).rejects.toMatchObject({ code: "UNKNOWN_TABLE", sqlstate: "42P01" });
    await expect(fails(Object.assign(new Error("no column"), { sqlstate: "42S22" }))).rejects.toMatchObject({ code: "UNKNOWN_COLUMN" });
    await expect(fails(Object.assign(new Error("division by zero"), { sqlstate: "22012" }))).rejects.toMatchObject({ code: "TYPE" });
    await expect(fails(Object.assign(new Error("bad"), { sqlstate: "42999", position: "7" }))).rejects.toMatchObject({ code: "SYNTAX", position: 7 });
    await expect(fails(Object.assign(new Error("password"), { sqlstate: "28000" }))).rejects.toMatchObject({ code: "DENIED" });
    await expect(fails(Object.assign(new Error("socket"), { code: "ECONNRESET" }))).rejects.toMatchObject({ code: "OTHER" });
    await expect(fails({ code: "READ_ONLY", message: "already in the common shape" })).rejects.toMatchObject({ code: "READ_ONLY" });
    const mapped = define({ execute: () => { throw new Error("no such column: x"); }, mapError: (e) => ({ code: "UNKNOWN_COLUMN", message: (e as Error).message }) });
    await expect(mapped.execute("q", [], OPTS)).rejects.toMatchObject({ code: "UNKNOWN_COLUMN", message: "no such column: x" });
  });

  it("converts values to the wire forms", async () => {
    const a = define({
      execute: () => ({
        columns: [
          { name: "small", type: "integer" }, { name: "big", type: "integer" }, { name: "dec", nativeType: "DECIMAL(12,2)" },
          { name: "nan", type: "float" }, { name: "bytes", type: "bytes" }, { name: "at", type: "timestamp" }, { name: "day", type: "date" },
          { name: "doc", type: "json" }, { name: "flag", nativeType: "BOOLEAN" }, { name: "other", type: "unknown" },
        ],
        rows: [[7n, 2n ** 60n, 10.1, NaN, new Uint8Array([1, 2, 3]), new Date("2025-01-02T03:04:05Z"), new Date("2025-01-02T00:00:00Z"), '{"a":1}', 1, [1n, 2]]],
      }),
    });
    const r = await a.execute("q", [], OPTS);
    expect(r.rows[0]).toEqual({
      small: 7, big: "1152921504606846976", dec: "10.10", nan: "NaN", bytes: "AQID", at: "2025-01-02T03:04:05.000Z", day: "2025-01-02",
      doc: { a: 1 }, flag: true, other: [1, 2],
    });
    expect(r.columns.find((c) => c.name === "dec")).toEqual({ name: "dec", type: "decimal", nativeType: "DECIMAL(12,2)", scale: 2 });
    expect(JSON.stringify(r)).toBeTruthy();
  });

  it("infers a column's type from its first value when the driver gives none", async () => {
    const a = define({ execute: () => ({ rows: [{ n: null, s: "x", f: 1.5 }, { n: 3n, s: "y", f: 2 }] }) });
    const r = await a.execute("q", [], OPTS);
    expect(r.columns).toEqual([
      { name: "n", type: "integer", nativeType: null, inferred: true },
      { name: "s", type: "text", nativeType: null, inferred: true },
      { name: "f", type: "float", nativeType: null, inferred: true },
    ]);
    expect(r.rows[1]).toEqual({ n: 3, s: "y", f: 2 });
  });

  it("refuses a result with two columns of one name", async () => {
    const a = define({ execute: () => ({ columns: [{ name: "x" }, { name: "x" }], rows: [[1, 2]] }) });
    await expect(a.execute("q", [], OPTS)).rejects.toMatchObject({ code: "OTHER", message: expect.stringContaining("more than one column named x") });
  });

  it("converts rows on the write path, maps driver errors, and passes the runtime's own errors through", async () => {
    const runtimeError = new Error("the runtime's refusal");
    const committed: boolean[] = [];
    const a = define({
      card: card(3),
      describe: () => [],
      explain: async () => ({ estimatedRows: null, plan: "" }),
      cancel: () => {},
      async transaction(fn, { commit }) {
        const out = await fn({
          execute: (text) => {
            if (text === "bad") throw Object.assign(new Error("duplicate key"), { sqlstate: "23505" });
            return { columns: [{ name: "id", type: "integer" }], rows: [[5n]], affectedRows: 1 };
          },
        });
        committed.push(commit);
        return out;
      },
    });
    expect(await a.transaction!((tx) => tx.execute("UPDATE t SET x = 1 RETURNING id", []), { commit: true, timeoutMs: 1000 })).toEqual({
      rows: [{ id: 5 }], columns: [{ name: "id", type: "integer", nativeType: null }], truncated: false, affectedRows: 1,
    });
    expect(committed).toEqual([true]);
    await expect(a.transaction!((tx) => tx.execute("bad", []), { commit: false, timeoutMs: 1000 })).rejects.toMatchObject({ code: "OTHER", sqlstate: "23505" });
    await expect(a.transaction!(async () => { throw runtimeError; }, { commit: false, timeoutMs: 1000 })).rejects.toBe(runtimeError);
  });

  it("refuses a card that claims a level its functions do not reach", () => {
    expect(() => define({ card: card(2) })).toThrow(/needs describe, explain, cancel/);
    expect(() => define({ card: card(3), describe: () => [], explain: async () => ({ estimatedRows: null, plan: "" }), cancel: () => {} })).toThrow(/needs transaction/);
  });

  it("reads the catalog from INFORMATION_SCHEMA through execute", async () => {
    const sent: { text: string; params: unknown[] }[] = [];
    const answers: [RegExp, Record<string, unknown>[]][] = [
      [/FROM information_schema\.schemata/, [{ SCHEMA_NAME: "app" }, { SCHEMA_NAME: "information_schema" }]],
      [/FROM information_schema\.tables/, [{ table_schema: "app", table_name: "orders", table_type: "BASE TABLE" }, { table_schema: "app", table_name: "v", table_type: "VIEW" }]],
      [/FROM information_schema\.columns/, [
        { table_schema: "app", table_name: "orders", column_name: "id", ordinal_position: 1, data_type: "integer", numeric_scale: 0, is_nullable: "NO", column_default: null },
        { table_schema: "app", table_name: "orders", column_name: "total", ordinal_position: 2, data_type: "numeric", numeric_scale: 2, is_nullable: "YES", column_default: "0" },
      ]],
      [/FROM information_schema\.referential_constraints/, [{ table_schema: "app", table_name: "customers", column_name: "id" }]],
      [/FROM information_schema\.table_constraints/, [
        { table_schema: "app", table_name: "orders", constraint_schema: "app", constraint_name: "orders_pkey", constraint_type: "PRIMARY KEY", column_name: "id" },
        { table_schema: "app", table_name: "orders", constraint_schema: "app", constraint_name: "orders_customer_fkey", constraint_type: "FOREIGN KEY", column_name: "customer_id" },
      ]],
    ];
    const a = defineAdapter({
      name: "t", card: card(1, "numbered"), defaultSchema: "app",
      execute: (text, params) => {
        sent.push({ text, params });
        return { rows: answers.find(([re]) => re.test(text))?.[1] ?? [] };
      },
    });
    expect(await a.catalog.schemas()).toEqual([{ schema: "app", default: true }]);
    expect(await a.catalog.tables()).toEqual([
      { schema: "app", name: "orders", kind: "table", rows: null },
      { schema: "app", name: "v", kind: "view", rows: null },
    ]);
    expect(sent.at(-1)).toMatchObject({ params: ["app"] });
    expect(sent.at(-1)!.text).toContain("$1");
    const cols = await a.catalog.columns("orders");
    expect(cols[1]).toEqual({ schema: "app", table: "orders", name: "total", position: 2, type: "decimal", nativeType: "numeric", scale: 2, nullable: true, default: "0", primaryKey: false });
    expect(cols[0]!.primaryKey).toBe(true);
    expect(await a.catalog.keys("app.orders")).toEqual([
      { schema: "app", table: "orders", kind: "primary", name: "orders_pkey", columns: ["id"], references: null },
      { schema: "app", table: "orders", kind: "foreign", name: "orders_customer_fkey", columns: ["customer_id"], references: { schema: "app", table: "customers", columns: ["id"] } },
    ]);
  });
});

/** Run the built CLI in a folder and parse the one JSON document on stdout. Warnings on stderr do not matter. */
function nf(cwd: string, ...args: string[]) {
  const r = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
  let doc: Record<string, any>;
  try {
    doc = JSON.parse(r.stdout);
  } catch {
    throw new Error(`stdout is not one JSON document: ${r.stdout}\nstderr: ${r.stderr}`);
  }
  return { exit: r.status, doc };
}

const SCRIPT = `export const meta = { name: "s", description: "s" };
export default async function () {
  const rows = await sql\`SELECT n FROM numbers\`;
  return rows.map((r) => r.n);
}
`;
const FAILING = `export const meta = { name: "f", description: "f" };
export default async function () {
  await sql\`SELECT n FROM nowhere\`;
}
`;

describe("type: module sources", () => {
  const dir = join(tmp, "paths");
  beforeAll(() => {
    // Other files may have type errors while they are being edited; tsc still emits, so a failed build is tolerated.
    try {
      execFileSync("npm", ["run", "build"], { cwd: root, stdio: "ignore" });
    } catch {}
    mkdirSync(join(dir, "adapters"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
    // A hand-written connector: no kit, a level of its choosing, and an error in the common shape.
    writeFileSync(join(dir, "adapters", "x.js"), `
export default async function connect(options) {
  const card = { contract: "1.0", engine: "x", version: "1", level: options.level, parameters: { style: "question" },
    identifiers: { quote: '"', unquotedFold: "lower" }, limit: "limit", catalog: "none",
    features: { describe: true, describeExpressionTypes: true, exactDecimal: true, rowEstimate: false, returning: false, readOnly: "identity", concurrentStatements: true },
    guard: { sideEffectRoutines: [], sessionStatements: [] }, notes: [options.greeting, options.configDir] };
  return {
    name: "ignored", card, identity: { user: "x", safe: true, canWrite: false, reasons: [] },
    fragments: { bucket: (u, e) => e, decimal: (e) => e },
    async describe() { return [{ name: "n", type: "integer", nativeType: "int" }]; },
    async execute(text) {
      if (text.includes("nowhere")) throw Object.assign(new Error("no table nowhere"), { code: "UNKNOWN_TABLE" });
      return { rows: [{ n: 1 }, { n: 2 }], columns: [{ name: "n", type: "integer", nativeType: "int" }], truncated: false };
    },
    async explain() { return { estimatedRows: null, plan: "" }; },
    catalog: { async schemas() { return []; }, async tables() { return []; }, async columns() { return []; }, async keys() { return []; } },
    async cancel() {},
    async close() {},
  };
}
`);
    writeFileSync(join(dir, "s.ts"), SCRIPT);
    writeFileSync(join(dir, "f.ts"), FAILING);
    const source = (level: number, extra = "") => `    type: module\n    module: ./adapters/x.js\n    level: ${level}\n    greeting: \${NF_CONNECTOR_TEST_GREETING:-hello}\n${extra}`;
    writeFileSync(join(dir, "level2.yaml"), `sources:\n  db:\n${source(2)}`);
    writeFileSync(join(dir, "level1.yaml"), `sources:\n  db:\n${source(1)}`);
    writeFileSync(join(dir, "level1-declared.yaml"), `sources:\n  db:\n${source(1, "    readOnlyAccount: true\n")}`);
    writeFileSync(join(dir, "missing.yaml"), "sources:\n  db:\n    type: module\n    module: ./adapters/nope.js\n");
    writeFileSync(join(dir, "nopackage.yaml"), "sources:\n  db:\n    type: module\n    module: nf-connector-not-installed\n");
  }, 120_000);

  it("loads a connector by a path relative to nf.yaml and passes it the source's fields", () => {
    const { exit, doc } = nf(tmp, "run", join(dir, "s.ts"), "--config", join(dir, "level2.yaml"), "--no-journal", "--quiet");
    expect(exit).toBe(0);
    expect(doc.result).toEqual([1, 2]);
    expect(doc.sources[0]).toMatchObject({ name: "db", engine: "x", level: 2 });
    const cat = nf(tmp, "catalog", "--config", join(dir, "level2.yaml"));
    expect(cat.doc.card.notes).toEqual(["hello", dir]);
    expect(cat.doc.source).toBe("db");
  });

  it("reports a connector's error with its common code, not as a fault in nf", () => {
    const { exit, doc } = nf(tmp, "run", join(dir, "f.ts"), "--config", join(dir, "level2.yaml"), "--no-journal", "--quiet");
    expect(doc.error).toMatchObject({ code: "UNKNOWN_TABLE" });
    expect(exit).toBe(3);
  });

  it("refuses a level 1 connector whose source does not set readOnlyAccount", () => {
    const { exit, doc } = nf(tmp, "run", join(dir, "s.ts"), "--config", join(dir, "level1.yaml"), "--no-journal", "--quiet");
    expect(exit).toBe(2);
    expect(doc.error.code).toBe("BAD_CONFIG");
    expect(doc.error.message).toMatch(/readOnlyAccount: true/);
    expect(nf(tmp, "run", join(dir, "s.ts"), "--config", join(dir, "level1-declared.yaml"), "--no-journal", "--quiet").doc.result).toEqual([1, 2]);
  });

  it("turns a connector's errors on the write path into DbError, and leaves the runtime's own errors alone", async () => {
    const { connectSource } = await import("../../src/cli/connector.js");
    const { DbError } = await import("../../src/runtime/errors.js");
    writeFileSync(join(dir, "adapters", "tx.js"), `
import connectX from "./x.js";
export default async function connect(options) {
  const a = await connectX({ ...options, level: 3 });
  return { ...a, card: { ...a.card, level: 3 }, async transaction(fn) {
    return fn({ async execute(text) { throw Object.assign(new Error("bad value"), { code: "TYPE", sqlstate: "22P02" }); } });
  } };
}
`);
    const a = await connectSource({ name: "db", type: "module", module: "./adapters/tx.js" } as never, join(dir, "nf.yaml"));
    const failure = await a.transaction!((tx) => tx.execute("UPDATE t SET x = 1", []), { commit: false, timeoutMs: 1000 }).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(DbError);
    expect(failure).toMatchObject({ code: "TYPE", sqlstate: "22P02" });
    const own = new Error("the runtime's refusal");
    await expect(a.transaction!(async () => { throw own; }, { commit: false, timeoutMs: 1000 })).rejects.toBe(own);
    await a.close();
  });

  it("reports a module it cannot find as BAD_CONFIG", () => {
    for (const file of ["missing.yaml", "nopackage.yaml"]) {
      const { exit, doc } = nf(tmp, "run", join(dir, "s.ts"), "--config", join(dir, file), "--no-journal", "--quiet");
      expect(doc.error.code).toBe("BAD_CONFIG");
      expect(exit).toBe(2);
    }
  });
});

describe("the SQLite example connector, installed as a package", () => {
  const project = join(tmp, "project");
  const packs = join(tmp, "packs");
  beforeAll(() => {
    try {
      execFileSync("npm", ["run", "build"], { cwd: root, stdio: "ignore" });
    } catch {}
    mkdirSync(project, { recursive: true });
    mkdirSync(packs, { recursive: true });
    // npm pack builds the kit first (its prepack script).
    const pack = (folder: string) => execFileSync("npm", ["pack", "--silent", "--pack-destination", packs], { cwd: join(root, folder), encoding: "utf8" }).trim().split("\n").at(-1)!;
    const kit = pack("packages/adapter-kit");
    const connector = pack("examples/connectors/sqlite");
    writeFileSync(join(project, "package.json"), JSON.stringify({ name: "nf-connector-gate", private: true }));
    execFileSync("npm", ["install", "--offline", "--no-audit", "--no-fund", "--silent", join(packs, kit), join(packs, connector)], { cwd: project, stdio: "ignore" });
    execFileSync(process.execPath, [join(root, "examples", "connectors", "sqlite", "seed.mjs"), join(project, "shop.db")], { stdio: "ignore" });
    // The connector reports a file this process can write as an identity that may write.
    chmodSync(join(project, "shop.db"), 0o444);
    writeFileSync(join(project, "nf.yaml"), "sources:\n  shop:\n    type: module\n    module: nf-connector-sqlite\n    file: ./shop.db\n    readOnlyAccount: true\n");
  }, 300_000);

  it("returns the oracle's revenue numbers through the built CLI", () => {
    const { exit, doc } = nf(project, "run", join(root, "examples", "scripts", "revenue.ts"), "--args", '{"year":2025}', "--no-journal", "--quiet");
    expect(doc.error).toBeUndefined();
    expect(exit).toBe(0);
    expect(doc.result.byRegion.Central).toBe("1463915.10");
    expect(doc.result.byRegion).toEqual({ Central: "1463915.10", East: "1619740.69", North: "1300494.52", South: "1530335.57", West: "1587669.66" });
    expect(doc.result.byMonth).toHaveLength(60);
    expect(doc.result.byMonth[0]).toEqual({ region: "Central", month: "2025-01", orders: 148, revenue: "111447.48" });
    expect(doc.sources[0]).toMatchObject({ name: "shop", engine: "sqlite", level: 1, identity: { can_write: false }, read_only: ["identity", "connection"] });
  });

  describe("the connector itself", () => {
    let a: Adapter & { connector?: unknown };
    beforeAll(async () => {
      const { connectSource } = await import("../../src/cli/connector.js");
      a = await connectSource({ name: "shop", type: "module", module: "nf-connector-sqlite", file: "./shop.db", readOnlyAccount: true } as never, join(project, "nf.yaml"));
    });
    afterAll(() => a?.close());

    it("records the connector's package and version", () => {
      expect(a.connector).toMatchObject({ module: "nf-connector-sqlite", package: "nf-connector-sqlite", version: "0.1.0" });
    });

    it("refuses what a read-only SQLite connection lets through", async () => {
      const out = join(project, "copy.db");
      await expect(a.execute(`VACUUM INTO '${out}'`, [], OPTS)).rejects.toMatchObject({ code: "READ_ONLY" });
      await expect(a.execute("SELECT 1; DELETE FROM orders", [], OPTS)).rejects.toMatchObject({ code: "SYNTAX" });
      await expect(a.execute("PRAGMA query_only = 0", [], OPTS)).rejects.toMatchObject({ code: "READ_ONLY" });
      await expect(a.execute("WITH x AS (SELECT 1) DELETE FROM orders", [], OPTS)).rejects.toMatchObject({ code: "READ_ONLY" });
      expect((await a.execute("SELECT ';' AS semi -- ; DELETE\n", [], OPTS)).rows).toEqual([{ semi: ";" }]);
    });

    it("maps SQLite's errors to the common codes", async () => {
      await expect(a.execute("SELECT nope FROM orders", [], OPTS)).rejects.toMatchObject({ code: "UNKNOWN_COLUMN" });
      await expect(a.execute("SELECT * FROM nope", [], OPTS)).rejects.toMatchObject({ code: "UNKNOWN_TABLE" });
      await expect(a.describe("SELEC 1")).rejects.toMatchObject({ code: "SYNTAX" });
    });

    it("describes, binds and types values", async () => {
      expect(await a.describe("SELECT id, amount, COUNT(*) AS n FROM order_lines")).toEqual([
        { name: "id", type: "integer", nativeType: "INTEGER" },
        { name: "amount", type: "decimal", nativeType: "DECIMAL(12,2)", scale: 2 },
        { name: "n", type: "unknown", nativeType: null },
      ]);
      const r = await a.execute("SELECT id, amount, ? AS flag FROM order_lines WHERE id = ?", [true, 1], OPTS);
      expect(r.rows).toEqual([{ id: 1, amount: expect.stringMatching(/^\d+\.\d\d$/), flag: 1 }]);
      expect(r.columns[2]).toMatchObject({ name: "flag", type: "integer", inferred: true });
      expect(await a.explain("SELECT * FROM orders WHERE id = ?", [1])).toMatchObject({ estimatedRows: null, plan: expect.stringContaining("orders") });
    });

    it("reads its catalog from sqlite_master and pragma table_info", async () => {
      expect((await a.catalog.tables()).map((t) => t.name)).toEqual(["customers", "order_lines", "orders", "regions"]);
      expect((await a.catalog.columns("order_lines")).find((c) => c.name === "amount")).toMatchObject({ type: "decimal", scale: 2, nullable: false });
      expect(await a.catalog.keys("orders")).toEqual([
        { schema: "main", table: "orders", kind: "primary", name: null, columns: ["id"], references: null },
        { schema: "main", table: "orders", kind: "foreign", name: null, columns: ["customer_id"], references: { schema: "main", table: "customers", columns: ["id"] } },
      ]);
    });
  });

  it("is refused when the file is writable and the source does not allow a writable reader", () => {
    const writable = join(project, "writable.db");
    writeFileSync(writable, readFileSync(join(project, "shop.db")));
    chmodSync(writable, 0o644);
    writeFileSync(join(project, "writable.yaml"), "sources:\n  shop:\n    type: module\n    module: nf-connector-sqlite\n    file: ./writable.db\n    readOnlyAccount: true\n");
    const { exit, doc } = nf(project, "run", join(root, "examples", "scripts", "revenue.ts"), "--config", "writable.yaml", "--args", '{"year":2025}', "--no-journal", "--quiet");
    expect(doc.error.code).toBe("IDENTITY_MAY_WRITE");
    expect(exit).toBe(5);
  });
});
