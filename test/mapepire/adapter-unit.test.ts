// The mapepire adapter's parts that need neither Java nor a database: the two engine profiles (cards, guard lists,
// type, value and error mapping), nf.yaml's mapepire sources, and the adapter's deadline, restart and cancel
// against fake-server.mjs. Runs with npm test.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { Column } from "../../spec/adapter.js";
import { MapepireClient } from "../../src/adapters/mapepire/client.js";
import { type MapepireAdapter, openMapepire, type StartClient } from "../../src/adapters/mapepire/index.js";
import { db2i } from "../../src/adapters/mapepire/profiles/db2i.js";
import { postgresql } from "../../src/adapters/mapepire/profiles/postgresql.js";
import { type EngineProfile, portableType, wireValue } from "../../src/adapters/mapepire/profiles/profile.js";
import { loadConfig, resolveSource } from "../../src/cli/config.js";
import { guardRefusal } from "../../src/runtime/guard.js";

const root = new URL("../../", import.meta.url).pathname;
const validateCard = new Ajv2020({ strict: false }).compile(JSON.parse(readFileSync(join(root, "spec", "card.schema.json"), "utf8")));

describe("engine profiles", () => {
  it("give cards that card.schema.json accepts, at the levels they can reach", () => {
    for (const card of [db2i.card("7.4", 2), postgresql.card("17", 2), postgresql.card("17", 3)]) {
      expect(validateCard(card), JSON.stringify(validateCard.errors)).toBe(true);
    }
    expect(db2i.card("7.4", 2)).toMatchObject({ level: 2, limit: "fetch-first", identifiers: { unquotedFold: "upper" }, features: { returning: false, rowEstimate: false } });
    expect(postgresql.card("17", 3)).toMatchObject({ level: 3, parameters: { style: "question" }, features: { returning: true, readOnly: "transaction" } });
  });

  it("refuse, on Db2 for i, each listed routine in any schema, SET and CALL, and let a plain query through", () => {
    const card = db2i.card("7.4", 2);
    for (const r of card.guard.sideEffectRoutines) {
      expect(guardRefusal(card, `SELECT QSYS2.${r.toUpperCase()}('x') FROM SYSIBM.SYSDUMMY1`), r).toMatchObject({ kind: "routine", entry: r });
      expect(guardRefusal(card, `SELECT ${r}('x') FROM SYSIBM.SYSDUMMY1`), r).toMatchObject({ kind: "routine", entry: r });
    }
    expect(guardRefusal(card, "SET SCHEMA QGPL")).toMatchObject({ kind: "statement", entry: "SET" });
    expect(guardRefusal(card, "SET PATH = QGPL")).toMatchObject({ kind: "statement", entry: "SET" });
    expect(guardRefusal(card, "CALL MYLIB.MYPGM('x')")).toMatchObject({ kind: "statement", entry: "CALL" });
    expect(guardRefusal(card, "call qsys.qcmdexc('DLTLIB X')")).not.toBeNull();
    expect(guardRefusal(card, "SELECT name FROM regions WHERE name <> 'QCMDEXC(x)'")).toBeNull();
    expect(guardRefusal(card, `SELECT r.name, VARCHAR_FORMAT("O"."ORDER_DATE", 'YYYY-MM') FROM orders o JOIN regions r ON 1 = 1`)).toBeNull();
  });

  it("map java.sql.Types codes and driver type names to the portable types", () => {
    expect([[-7, "bool"], [4, "INTEGER"], [-5, "int8"], [3, "DECIMAL"], [2, "numeric"], [8, "float8"], [12, "VARCHAR"], [1, "CHAR"], [91, "DATE"],
      [93, "timestamptz"], [92, "TIME"], [-3, "VARBINARY"], [2004, "BLOB"], [1111, "jsonb"], [1111, "uuid"], [1111, "point"], [2003, "_int4"]]
      .map(([code, name]) => portableType(code as number, name as string)))
      .toEqual(["boolean", "integer", "integer", "decimal", "decimal", "float", "text", "text", "date", "timestamp", "text", "bytes", "bytes", "json", "text", "unknown", "unknown"]);
  });

  it("write timestamps as ISO 8601, in UTC with Z when the driver gives a zone of +00", () => {
    const ts: Column = { name: "t", type: "timestamp", nativeType: "TIMESTAMP" };
    expect(wireValue("2025-01-31 10:00:00.123456", ts)).toBe("2025-01-31T10:00:00.123456");
    expect(wireValue("2025-01-31 04:00:00+00", ts)).toBe("2025-01-31T04:00:00Z");
    expect(wireValue("2025-01-31 04:00:00-06", ts)).toBe("2025-01-31T04:00:00-06:00");
    expect(wireValue("2025-01-31 04:00:00+05:30", ts)).toBe("2025-01-31T04:00:00+05:30");
    expect(wireValue("infinity", ts)).toBe("infinity");
    expect(wireValue("9007199254740993", { name: "b", type: "integer", nativeType: "int8" })).toBe("9007199254740993");
    expect(wireValue("42", { name: "b", type: "integer", nativeType: "int8" })).toBe(42);
    expect(wireValue('{"a":[1,2]}', { name: "j", type: "json", nativeType: "jsonb" })).toEqual({ a: [1, 2] });
  });

  it("give a Db2 for i column whose name an unquoted alias folded its lower-case name, and keep a quoted mixed-case one", () => {
    expect(["REGION", "ORDER_DATE", "Region", "00001"].map((n) => db2i.columnName(n))).toEqual(["region", "order_date", "Region", "00001"]);
    expect(postgresql.columnName("REGION")).toBe("REGION");
  });

  it("map each engine's errors to the common codes", () => {
    expect([["42703"], ["42704"], ["42601"], ["42505"], ["55019", -7008], ["42501"], ["57014"], ["22018"], ["42884"], ["58004"]]
      .map(([s, c]) => db2i.errorCode(s as string, c as number | undefined)))
      .toEqual(["UNKNOWN_COLUMN", "UNKNOWN_TABLE", "SYNTAX", "READ_ONLY", "READ_ONLY", "DENIED", "TIMEOUT", "TYPE", "TYPE", "OTHER"]);
    // jt400 refuses a statement that starts as neither a query nor a CALL with 42505; one that starts with no SQL word is a typo.
    expect(["SELEC 1", " /* x */ (selec 1", "INSERT INTO t VALUES (1)", "-- c\n set schema x"].map((t) => db2i.errorCode("42505", undefined, t)))
      .toEqual(["SYNTAX", "SYNTAX", "READ_ONLY", "READ_ONLY"]);
    expect(["42703", "42P01", "42601", "25006", "42501", "57014", "22P02", "XX000"].map((s) => postgresql.errorCode(s, undefined)))
      .toEqual(["UNKNOWN_COLUMN", "UNKNOWN_TABLE", "SYNTAX", "READ_ONLY", "DENIED", "TIMEOUT", "TYPE", "OTHER"]);
    expect(postgresql.errorDetail?.('ERROR: column "nme" does not exist\n  Hint: Perhaps you meant to reference the column "c.name".\n  Position: 8', []))
      .toEqual({ position: 8, candidates: ["c.name"] });
    expect(postgresql.errorDetail?.("ERROR: x\n  Position: 30", [1])).toEqual({});
  });

  it("refuse, through pgjdbc, a statement that dollar quoting would read differently", () => {
    expect(postgresql.refuse?.("SELECT 1 AS a, 'x' AS b")).toBeNull();
    expect(postgresql.refuse?.("SELECT $$ ' $$, pg_advisory_lock(1), $$ ' $$")).toMatch(/dollar-quoted/);
    expect(postgresql.refuse?.("SELECT $q$x$q$")).toMatch(/dollar-quoted/);
  });
});

describe("nf.yaml", () => {
  const dir = mkdtempSync(join(tmpdir(), "nf-mapepire-config-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const write = (text: string) => {
    const path = join(dir, "nf.yaml");
    writeFileSync(path, text);
    return path;
  };

  it("loads a mapepire source, resolves its jar paths from the file's folder, and checks its engine", () => {
    const path = write(`sources:
  ibmi:
    type: mapepire
    engine: db2i
    host: example
    library: NFSCRATCH
    jar: jars/mapepire-server.jar
    driver: \${NF_TEST_NO_SUCH_DRIVER:-}
    java: java
    allowWritableReader: true
`);
    const s = resolveSource(loadConfig(path), "ibmi");
    expect(s).toMatchObject({ type: "mapepire", engine: "db2i", library: "NFSCRATCH", jar: join(dir, "jars", "mapepire-server.jar"), java: "java", allowWritableReader: true });
    expect(s).not.toHaveProperty("driver");
    expect(() => loadConfig(write("sources:\n  x:\n    type: mapepire\n    engine: oracle\n"))).toThrow(/db2i or postgresql/);
  });
});

/** A profile for the stand-in server, which answers every statement with its own text. */
const fakeProfile: EngineProfile = {
  ...postgresql,
  async signOn() {
    return { identity: { user: "fake", safe: true, canWrite: false, reasons: [] }, version: "0", defaultSchema: "public" };
  },
  refuse: () => null,
};
const fake = new URL("./fake-server.mjs", import.meta.url).pathname;

describe("deadline, restart and cancel, against a stand-in server", () => {
  const started: MapepireClient[] = [];
  const adapters: MapepireAdapter[] = [];
  const start: StartClient = async (_role, connect) => {
    const c = new MapepireClient(spawn(process.execPath, [fake], { stdio: ["pipe", "pipe", "pipe"] }));
    started.push(c);
    await c.connect(connect);
    return c;
  };
  const open = async () => {
    const a = await openMapepire({ name: "fake", engine: "postgresql", url: "jdbc:postgresql://fake/db", user: "u", password: "p" }, fakeProfile, start);
    adapters.push(a);
    return a;
  };
  const opts = (timeoutMs: number, callId?: string) => ({ maxRows: 10, timeoutMs, ...(callId ? { callId } : {}) });
  const failure = async (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e as { code?: string; message: string });

  afterEach(async () => {
    await Promise.all(adapters.splice(0).map((a) => a.close()));
    await Promise.all(started.splice(0).map((c) => c.close()));
  });

  it("answers, and refuses a second statement before it reaches the server", async () => {
    const a = await open();
    expect((await a.execute("hello", [], opts(2000))).rows).toEqual([{ v: "hello" }]);
    expect(await failure(a.execute("SELECT 1; SELECT 2", [], opts(2000)))).toMatchObject({ code: "SYNTAX" });
    expect(await a.execute("SELECT 1;", [], opts(2000))).toMatchObject({ rows: [{ v: "SELECT 1;" }] });
  });

  it("fails a call at its deadline, and starts a new server when the old one does not answer the cancel", async () => {
    const a = await open();
    const t0 = Date.now();
    expect(await failure(a.execute("sleep 10000", [], opts(300)))).toMatchObject({ code: "TIMEOUT" });
    // The deadline, then two seconds for the cancel, then the server is stopped.
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(started).toHaveLength(1);
    expect((await a.execute("after", [], opts(2000))).rows).toEqual([{ v: "after" }]);
    expect(started).toHaveLength(2);
  }, 15_000);

  it("runs one statement at a time, and cancels a waiting call by its id without touching the running one", async () => {
    const a = await open();
    const first = a.execute("sleep 400", [], opts(5000, "q1"));
    const second = a.execute("sleep 10", [], opts(5000, "q2"));
    const third = a.execute("third", [], opts(5000, "q3"));
    await a.cancel("q2");
    expect(await failure(second)).toMatchObject({ code: "TIMEOUT" });
    expect((await first).rows).toEqual([{ v: "sleep 400" }]);
    expect((await third).rows).toEqual([{ v: "third" }]);
    expect(started).toHaveLength(1);
  }, 15_000);
});
