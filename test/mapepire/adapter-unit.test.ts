// The mapepire adapter's parts that need neither Java nor a database: the two engine profiles (cards, guard lists,
// type, value and error mapping), nf.yaml's mapepire sources, and the adapter's deadline, restart and cancel
// against fake-server.mjs. Runs with npm test.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { Adapter, Column } from "../../spec/adapter.js";
import { MapepireClient } from "../../src/adapters/mapepire/client.js";
import {
  type MapepireAdapter,
  mapepireDir,
  openMapepire,
  type StartClient,
} from "../../src/adapters/mapepire/index.js";
import { db2i } from "../../src/adapters/mapepire/profiles/db2i.js";
import { postgresql } from "../../src/adapters/mapepire/profiles/postgresql.js";
import {
  type EngineProfile,
  portableType,
  wireValue,
} from "../../src/adapters/mapepire/profiles/profile.js";
import { loadConfig, resolveSource } from "../../src/cli/config.js";
import { tablesDts } from "../../src/cli/typesgen.js";
import { guardRefusal } from "../../src/runtime/guard.js";

const root = new URL("../../", import.meta.url).pathname;
const validateCard = new Ajv2020({ strict: false }).compile(
  JSON.parse(readFileSync(join(root, "spec", "card.schema.json"), "utf8")),
);

describe("engine profiles", () => {
  it("give cards that card.schema.json accepts, at the levels they can reach", () => {
    for (const card of [
      db2i.card("7.4", 2),
      postgresql.card("17", 2),
      postgresql.card("17", 3),
    ]) {
      expect(validateCard(card), JSON.stringify(validateCard.errors)).toBe(
        true,
      );
    }
    expect(db2i.card("7.4", 2)).toMatchObject({
      level: 2,
      limit: "fetch-first",
      identifiers: { unquotedFold: "upper" },
      features: { returning: false, rowEstimate: false },
    });
    expect(postgresql.card("17", 3)).toMatchObject({
      level: 3,
      parameters: { style: "question" },
      features: { returning: true, readOnly: "transaction" },
    });
  });

  it("refuse, on Db2 for i, SET by default and let CALL, QCMDEXC and a plain query through", () => {
    const card = db2i.card("7.4", 2);
    // The user profile is the command surface: the card lists no routine, and only SET as a session statement.
    expect(card.guard).toEqual({ sideEffectRoutines: [], sessionStatements: ["SET"] });
    expect(guardRefusal(card, "SET SCHEMA QGPL")).toMatchObject({
      kind: "statement",
      entry: "SET",
    });
    expect(guardRefusal(card, "SET PATH = QGPL")).toMatchObject({
      kind: "statement",
      entry: "SET",
    });
    expect(guardRefusal(card, "CALL MYLIB.MYPGM('x')")).toBeNull();
    expect(guardRefusal(card, "call qsys2.qcmdexc('DSPLIB X')")).toBeNull();
    expect(
      guardRefusal(
        card,
        `SELECT r.name, VARCHAR_FORMAT("O"."ORDER_DATE", 'YYYY-MM') FROM orders o JOIN regions r ON 1 = 1`,
      ),
    ).toBeNull();
  });

  it("match a block list on Db2 for i as the engine folds names, in any schema or the one it names", () => {
    const card = db2i.card("7.4", 2);
    const blocked = {
      ...card,
      guard: { sideEffectRoutines: ["qcmdexc", "systools.http_post"], sessionStatements: ["CALL"] },
    };
    expect(guardRefusal(blocked, "CALL MYLIB.MYPGM('x')")).toMatchObject({
      kind: "statement",
      entry: "CALL",
    });
    expect(
      guardRefusal(blocked, "SELECT QSYS2.QCMDEXC('DLTLIB X') FROM SYSIBM.SYSDUMMY1"),
    ).toMatchObject({ kind: "routine", entry: "qcmdexc" });
    expect(guardRefusal(blocked, "VALUES qcmdexc('x')")).toMatchObject({
      kind: "routine",
    });
    expect(
      guardRefusal(blocked, "VALUES SYSTOOLS.HTTP_POST('http://x', 'y', '')"),
    ).toMatchObject({ kind: "routine", entry: "systools.http_post" });
    // A qualified entry matches only that schema; a name inside a string is not a call.
    expect(guardRefusal(blocked, "VALUES QSYS2.HTTP_POST('http://x', 'y', '')")).toBeNull();
    expect(
      guardRefusal(blocked, "SELECT name FROM regions WHERE name <> 'QCMDEXC(x)'"),
    ).toBeNull();
  });

  it("map java.sql.Types codes and driver type names to the portable types", () => {
    expect(
      [
        [-7, "bool"],
        [4, "INTEGER"],
        [-5, "int8"],
        [3, "DECIMAL"],
        [2, "numeric"],
        [8, "float8"],
        [12, "VARCHAR"],
        [1, "CHAR"],
        [91, "DATE"],
        [93, "timestamptz"],
        [92, "TIME"],
        [-3, "VARBINARY"],
        [2004, "BLOB"],
        [1111, "jsonb"],
        [1111, "uuid"],
        [1111, "point"],
        [2003, "_int4"],
      ].map(([code, name]) => portableType(code as number, name as string)),
    ).toEqual([
      "boolean",
      "integer",
      "integer",
      "decimal",
      "decimal",
      "float",
      "text",
      "text",
      "date",
      "timestamp",
      "text",
      "bytes",
      "bytes",
      "json",
      "text",
      "unknown",
      "unknown",
    ]);
  });

  it("write timestamps as ISO 8601, in UTC with Z when the driver gives a zone of +00", () => {
    const ts: Column = {
      name: "t",
      type: "timestamp",
      nativeType: "TIMESTAMP",
    };
    expect(wireValue("2025-01-31 10:00:00.123456", ts)).toBe(
      "2025-01-31T10:00:00.123456",
    );
    expect(wireValue("2025-01-31 04:00:00+00", ts)).toBe(
      "2025-01-31T04:00:00Z",
    );
    expect(wireValue("2025-01-31 04:00:00-06", ts)).toBe(
      "2025-01-31T04:00:00-06:00",
    );
    expect(wireValue("2025-01-31 04:00:00+05:30", ts)).toBe(
      "2025-01-31T04:00:00+05:30",
    );
    expect(wireValue("infinity", ts)).toBe("infinity");
    expect(
      wireValue("9007199254740993", {
        name: "b",
        type: "integer",
        nativeType: "int8",
      }),
    ).toBe("9007199254740993");
    expect(
      wireValue("42", { name: "b", type: "integer", nativeType: "int8" }),
    ).toBe(42);
    expect(
      wireValue('{"a":[1,2]}', {
        name: "j",
        type: "json",
        nativeType: "jsonb",
      }),
    ).toEqual({ a: [1, 2] });
  });

  it("give a Db2 for i column whose name an unquoted alias folded its lower-case name, and keep a quoted mixed-case one", () => {
    expect(
      ["REGION", "ORDER_DATE", "Region", "00001"].map((n) =>
        db2i.columnName(n),
      ),
    ).toEqual(["region", "order_date", "Region", "00001"]);
    expect(postgresql.columnName("REGION")).toBe("REGION");
  });

  it("map each engine's errors to the common codes", () => {
    expect(
      [
        ["42703"],
        ["42704"],
        ["42601"],
        ["42505"],
        ["55019", -7008],
        ["42501"],
        ["57014"],
        ["22018"],
        ["42884"],
        ["58004"],
      ].map(([s, c]) => db2i.errorCode(s as string, c as number | undefined)),
    ).toEqual([
      "UNKNOWN_COLUMN",
      "UNKNOWN_TABLE",
      "SYNTAX",
      "READ_ONLY",
      "READ_ONLY",
      "DENIED",
      "TIMEOUT",
      "TYPE",
      "TYPE",
      "OTHER",
    ]);
    // jt400 refuses a statement that starts as neither a query nor a CALL with 42505; one that starts with no SQL word is a typo.
    expect(
      [
        "SELEC 1",
        " /* x */ (selec 1",
        "INSERT INTO t VALUES (1)",
        "-- c\n set schema x",
      ].map((t) => db2i.errorCode("42505", undefined, t)),
    ).toEqual(["SYNTAX", "SYNTAX", "READ_ONLY", "READ_ONLY"]);
    expect(
      [
        "42703",
        "42P01",
        "42601",
        "25006",
        "42501",
        "57014",
        "22P02",
        "XX000",
      ].map((s) => postgresql.errorCode(s, undefined)),
    ).toEqual([
      "UNKNOWN_COLUMN",
      "UNKNOWN_TABLE",
      "SYNTAX",
      "READ_ONLY",
      "DENIED",
      "TIMEOUT",
      "TYPE",
      "OTHER",
    ]);
    expect(
      postgresql.errorDetail?.(
        'ERROR: column "nme" does not exist\n  Hint: Perhaps you meant to reference the column "c.name".\n  Position: 8',
        [],
      ),
    ).toEqual({ position: 8, candidates: ["c.name"] });
    expect(postgresql.errorDetail?.("ERROR: x\n  Position: 30", [1])).toEqual(
      {},
    );
  });

  it("refuse, through pgjdbc, a statement that dollar quoting would read differently, and a JDBC escape", () => {
    expect(
      postgresql.refuse?.("SELECT 1 AS a, 'x' AS b, '{1,2}'::int[] AS c"),
    ).toBeNull();
    expect(
      postgresql.refuse?.("SELECT $$ ' $$, pg_advisory_lock(1), $$ ' $$")
        ?.message,
    ).toMatch(/dollar-quoted/);
    expect(postgresql.refuse?.("SELECT $q$x$q$")).toMatchObject({
      code: "SYNTAX",
    });
    expect(postgresql.refuse?.("{call pg_reload_conf}")).toMatchObject({
      code: "SYNTAX",
      message: expect.stringMatching(/JDBC escape/),
    });
  });

  it("refuse, on Db2 for i, a JDBC escape, which jt400 rewrites into a CALL the guard would not see", () => {
    const card = db2i.card("7.4", 2);
    for (const t of [
      "{call QGPL.P1}",
      "{CALL QGPL.P1('x')}",
      "{? = call QGPL.F1()}",
      " /* c */ {call QSYS.QCLRDTAQ('Q', 'L')}",
      "SELECT {fn UCASE('a')} FROM SYSIBM.SYSDUMMY1",
    ]) {
      // The guard alone misses the escaped CALL; the profile's refusal does not.
      if (t.startsWith("{")) expect(guardRefusal(card, t), t).toBeNull();
      expect(db2i.refuse?.(t), t).toMatchObject({ code: "SYNTAX" });
    }
    // A brace in a string literal, a quoted name or a comment is not an escape.
    expect(
      db2i.refuse?.(
        `SELECT '{"a":1}' AS j, 1 AS "{x}" /* {call X} */ FROM SYSIBM.SYSDUMMY1 -- {call X}`,
      ),
    ).toBeNull();
  });

  it("refuse, on Db2 for i, SET in every mode, and let CALL and system routines through to the profile's authority", () => {
    expect(db2i.refuse?.("SET SCHEMA QGPL")).toMatchObject({
      code: "READ_ONLY",
      message: expect.stringMatching(/SET statement/),
    });
    expect(db2i.refuse?.("CALL MYLIB.ANYPGM('x')")).toBeNull();
    expect(db2i.refuse?.("CALL QSYS2.QCMDEXC('DSPLIB QGPL')")).toBeNull();
    expect(
      db2i.refuse?.("VALUES SYSTOOLS.HTTP_POST('http://x', 'y', '')"),
    ).toBeNull();
    // The guard's leading keywords stop at a ? or a parenthesis; the profile reads the first word itself.
    expect(db2i.refuse?.("? = CALL QGPL.F1()")).toMatchObject({
      code: "SYNTAX",
    });
    expect(db2i.refuse?.("?=call QGPL.P1")).toMatchObject({ code: "SYNTAX" });
    expect(db2i.refuse?.("/* c */ ((SET SCHEMA QGPL))")).toMatchObject({
      code: "READ_ONLY",
    });
    expect(db2i.refuse?.(`"SELECT" 1`)).toMatchObject({ code: "SYNTAX" });
    expect(
      db2i.refuse?.("(SELECT 1 FROM SYSIBM.SYSDUMMY1) UNION (VALUES 2)"),
    ).toBeNull();
    expect(
      db2i.refuse?.(
        "SELECT r.name, COUNT(*) AS n FROM regions r GROUP BY r.name FETCH FIRST 5 ROWS ONLY",
      ),
    ).toBeNull();
  });

  it("report, on Db2 for i, a profile with a special authority as unsafe, whatever the source sets", async () => {
    const signOn = (own: string, checks: number[]) =>
      db2i.signOn(async () => [["NF", "NFSCRATCH", "7.4", own, ...checks]], {
        name: "ibmi",
        allowWritableReader: true,
      });
    const plain = await signOn("*JOBCTL", [0, 0, 0]);
    expect(plain.identity).toMatchObject({
      user: "NF",
      safe: true,
      canWrite: true,
    });
    const allobj = await signOn("*ALLOBJ *JOBCTL", [1, 0, 0]);
    expect(allobj.identity).toMatchObject({ safe: false, canWrite: true });
    expect(allobj.identity.reasons).toContain("special authority *ALLOBJ");
    // A group profile's authority counts too.
    expect((await signOn("", [0, 0, 1])).identity).toMatchObject({
      safe: false,
      reasons: expect.arrayContaining(["special authority *SERVICE"]),
    });
  });

  it("type a Db2 for i table's fields with the keys its rows have", async () => {
    const cols = [
      {
        schema: "NFSCRATCH",
        table: "ORDERS",
        name: "ORDER_DATE",
        position: 1,
        type: "date" as const,
        nativeType: "DATE",
        scale: null,
        nullable: false,
        default: null,
        primaryKey: false,
      },
    ];
    const adapter = {
      name: "ibmi",
      card: db2i.card("7.4", 2),
      rowKey: db2i.columnName,
      catalog: {
        tables: async () => [
          { schema: "NFSCRATCH", name: "ORDERS", kind: "table", rows: null },
        ],
        columns: async () => cols,
      },
    } as unknown as Adapter;
    const dts = await tablesDts(adapter);
    expect(dts).toContain(`  ${db2i.columnName("ORDER_DATE")}: string;`);
    expect(dts).not.toContain("ORDER_DATE:");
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
    expect(s).toMatchObject({
      type: "mapepire",
      engine: "db2i",
      library: "NFSCRATCH",
      jar: join(dir, "jars", "mapepire-server.jar"),
      java: "java",
      allowWritableReader: true,
    });
    expect(s).not.toHaveProperty("driver");
    expect(() =>
      loadConfig(
        write("sources:\n  x:\n    type: mapepire\n    engine: oracle\n"),
      ),
    ).toThrow(/db2i or postgresql/);
  });

  it("takes allowSpecialAuthorities only on a Db2 for i source, and only as a boolean", () => {
    expect(
      resolveSource(
        loadConfig(
          write(
            "sources:\n  x:\n    type: mapepire\n    engine: db2i\n    host: h\n    allowSpecialAuthorities: true\n",
          ),
        ),
        "x",
      ),
    ).toMatchObject({ allowSpecialAuthorities: true });
    for (const s of [
      "type: postgres",
      "type: mapepire\n    engine: postgresql",
      "type: module\n    module: ./x.js",
    ])
      expect(
        () =>
          loadConfig(
            write(
              `sources:\n  x:\n    ${s}\n    allowSpecialAuthorities: true\n`,
            ),
          ),
        s,
      ).toThrow(/only a mapepire source with engine db2i/);
    expect(() =>
      loadConfig(
        write(
          'sources:\n  x:\n    type: mapepire\n    engine: db2i\n    allowSpecialAuthorities: "true"\n',
        ),
      ),
    ).toThrow(/as true or false/);
  });

  it("looks for the jars where scripts/build-mapepire.sh writes them by default", () => {
    const saved = process.env.NF_MAPEPIRE_DIR;
    delete process.env.NF_MAPEPIRE_DIR;
    try {
      expect(mapepireDir()).toBe(join(root, ".nf", "mapepire"));
      process.env.NF_MAPEPIRE_DIR = "/elsewhere";
      expect(mapepireDir()).toBe("/elsewhere");
    } finally {
      if (saved === undefined) delete process.env.NF_MAPEPIRE_DIR;
      else process.env.NF_MAPEPIRE_DIR = saved;
    }
    expect(
      readFileSync(join(root, "scripts", "build-mapepire.sh"), "utf8"),
    ).toContain("out=${NF_MAPEPIRE_DIR:-$root/.nf/mapepire}");
  });
});

/** A profile for the stand-in server, which answers every statement with its own text. */
const fakeProfile: EngineProfile = {
  ...postgresql,
  async signOn() {
    return {
      identity: { user: "fake", safe: true, canWrite: false, reasons: [] },
      version: "0",
      defaultSchema: "public",
    };
  },
  refuse: () => null,
};
const fake = new URL("./fake-server.mjs", import.meta.url).pathname;

describe("deadline, restart and cancel, against a stand-in server", () => {
  const started: MapepireClient[] = [];
  const adapters: MapepireAdapter[] = [];
  const start: StartClient = async (_role, connect) => {
    const c = new MapepireClient(
      spawn(process.execPath, [fake], { stdio: ["pipe", "pipe", "pipe"] }),
    );
    started.push(c);
    await c.connect(connect);
    return c;
  };
  const open = async () => {
    const a = await openMapepire(
      {
        name: "fake",
        engine: "postgresql",
        url: "jdbc:postgresql://fake/db",
        user: "u",
        password: "p",
      },
      fakeProfile,
      start,
    );
    adapters.push(a);
    return a;
  };
  const opts = (timeoutMs: number, callId?: string) => ({
    maxRows: 10,
    timeoutMs,
    ...(callId ? { callId } : {}),
  });
  const failure = async (p: Promise<unknown>) =>
    p.then(
      () => undefined,
      (e: unknown) => e as { code?: string; message: string },
    );

  afterEach(async () => {
    await Promise.all(adapters.splice(0).map((a) => a.close()));
    await Promise.all(started.splice(0).map((c) => c.close()));
  });

  it("answers, and refuses a second statement before it reaches the server", async () => {
    const a = await open();
    expect((await a.execute("hello", [], opts(2000))).rows).toEqual([
      { v: "hello" },
    ]);
    expect(
      await failure(a.execute("SELECT 1; SELECT 2", [], opts(2000))),
    ).toMatchObject({ code: "SYNTAX" });
    expect(await a.execute("SELECT 1;", [], opts(2000))).toMatchObject({
      rows: [{ v: "SELECT 1;" }],
    });
  });

  it("refuses, on Db2 for i, an escaped CALL and SET before they reach the server, in execute, describe and explain, and sends a plain CALL", async () => {
    const profile: EngineProfile = { ...db2i, signOn: fakeProfile.signOn };
    const a = await openMapepire(
      {
        name: "fake",
        engine: "db2i",
        url: "jdbc:as400:fake",
        user: "u",
        password: "p",
      },
      profile,
      start,
    );
    adapters.push(a);
    expect(
      await failure(a.execute("{call QGPL.P1}", [], opts(2000))),
    ).toMatchObject({ code: "SYNTAX" });
    // A plain CALL reaches the stand-in, which answers with the statement's text.
    expect((await a.execute("CALL QGPL.P1", [], opts(2000))).rows).toEqual([
      { v: "CALL QGPL.P1" },
    ]);
    expect(await failure(a.describe("{? = call QGPL.F1()}"))).toMatchObject({
      code: "SYNTAX",
    });
    expect(
      await failure(a.explain("SET SCHEMA QGPL", [])),
    ).toMatchObject({ code: "READ_ONLY" });
    // A plain query reaches the stand-in, which answers with the statement's text.
    expect(
      (await a.execute("SELECT 1 AS n FROM SYSIBM.SYSDUMMY1", [], opts(2000)))
        .rows,
    ).toEqual([{ v: "SELECT 1 AS n FROM SYSIBM.SYSDUMMY1" }]);
    expect(a.rowKey("ORDER_DATE")).toBe("order_date");
  });

  it("fails a call at its deadline, and starts a new server when the old one does not answer the cancel", async () => {
    const a = await open();
    const t0 = Date.now();
    expect(
      await failure(a.execute("sleep 10000", [], opts(300))),
    ).toMatchObject({ code: "TIMEOUT" });
    // The deadline, then two seconds for the cancel, then the server is stopped.
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(started).toHaveLength(1);
    expect((await a.execute("after", [], opts(2000))).rows).toEqual([
      { v: "after" },
    ]);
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
