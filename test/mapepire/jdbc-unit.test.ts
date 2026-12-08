// The type: jdbc source's parts that need neither Java nor a database: the generic profile (card, error mapping,
// refusals and fragments, built from what a driver reports), nf.yaml's jdbc sources, and the adapter's catalog and
// quoting on an engine whose tables sit in catalogs, against an in-process stand-in session. Runs with npm test.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, describe, expect, it } from "vitest";
import { fragmentsFor, jdbc } from "../../src/adapters/jdbc/profile.js";
import type {
  MapepireCatalogKind,
  MapepireCatalogOptions,
  MapepireConnectOptions,
  MapepireDbInfo,
  MapepireResult,
  MapepireSession,
} from "../../src/adapters/mapepire/client.js";
import { openMapepire } from "../../src/adapters/mapepire/index.js";
import type { SignOn } from "../../src/adapters/mapepire/profiles/profile.js";
import { loadConfig, resolveSource } from "../../src/cli/config.js";

const root = new URL("../../", import.meta.url).pathname;
const validateCard = new Ajv2020({ strict: false }).compile(
  JSON.parse(readFileSync(join(root, "spec", "card.schema.json"), "utf8")),
);

const info = (o: Partial<MapepireDbInfo>): MapepireDbInfo => ({
  product: null,
  productVersion: null,
  driver: null,
  driverVersion: null,
  user: null,
  schema: null,
  catalog: null,
  quote: '"',
  unquotedCase: "upper",
  schemasInTables: true,
  catalogsInTables: false,
  transactions: true,
  readOnly: true,
  keywords: null,
  numericFunctions: null,
  stringFunctions: null,
  timeFunctions: null,
  ...o,
});

const MYSQL = info({
  product: "MySQL",
  productVersion: "8.4.13",
  driver: "MySQL Connector/J",
  user: "nf_reader@%",
  catalog: "shop",
  quote: "`",
  unquotedCase: "mixed",
  schemasInTables: false,
  catalogsInTables: true,
  stringFunctions: "CONCAT,LOWER,UPPER",
});

const signOnOf = async (i: MapepireDbInfo): Promise<SignOn> =>
  jdbc.signOn(
    async () => [],
    { name: "x", url: "jdbc:x:" },
    async () => i,
  );

describe("the jdbc profile", () => {
  it("builds a level 1 card from the driver's metadata, which card.schema.json accepts", async () => {
    const s = await signOnOf(MYSQL);
    expect(s).toMatchObject({
      identity: { user: "nf_reader@%", canWrite: false },
      version: "8.4.13",
      defaultSchema: "shop",
      namespace: "catalog",
    });
    const card = jdbc.card(s.version, 1, s);
    expect(validateCard(card), JSON.stringify(validateCard.errors)).toBe(true);
    expect(card).toMatchObject({
      engine: "mysql",
      level: 1,
      limit: "limit",
      identifiers: { quote: "`", unquotedFold: "none" },
      features: { readOnly: "identity", returning: false, rowEstimate: false },
      guard: { sideEffectRoutines: [], sessionStatements: [] },
    });
    expect(card.notes.join("\n")).toContain("CONCAT, LOWER, UPPER");
  });

  it("guesses the limit style from the product, with FETCH FIRST for an engine it does not know", async () => {
    const limit = async (product: string) =>
      jdbc.card("1", 1, await signOnOf(info({ product }))).limit;
    expect(await limit("Microsoft SQL Server")).toBe("top");
    expect(await limit("SQLite")).toBe("limit");
    expect(await limit("Oracle")).toBe("fetch-first");
    expect(await limit("Apache Derby")).toBe("fetch-first");
  });

  it("puts every table of an engine without schemas or catalogs in one namespace", async () => {
    const s = await signOnOf(
      info({ product: "SQLite", schemasInTables: false }),
    );
    expect(s).toMatchObject({ namespace: "none", defaultSchema: "default" });
    expect(jdbc.card("3", 1, s).features.exactDecimal).toBe(false);
  });

  it("maps errors by SQLSTATE, and by message for a driver that sends none", () => {
    const code = (state: string | undefined, message: string) =>
      jdbc.errorCode(state, undefined, "SELECT 1", message);
    expect(code("42S22", "Unknown column 'x'")).toBe("UNKNOWN_COLUMN");
    expect(code("42S02", "Table 'shop.x' doesn't exist")).toBe("UNKNOWN_TABLE");
    expect(code("42601", "syntax")).toBe("SYNTAX");
    expect(code("22012", "division by zero")).toBe("TYPE");
    expect(code(undefined, "[SQLITE_ERROR] no such table: x")).toBe(
      "UNKNOWN_TABLE",
    );
    expect(
      code(
        "S1009",
        "Connection is read-only. Queries leading to data modification are not allowed.",
      ),
    ).toBe("READ_ONLY");
    expect(code(undefined, "something else")).toBe("OTHER");
  });

  it("refuses what engines read differently, and lets a plain statement through", () => {
    const refused = (text: string, quote: '"' | "`" = "`") =>
      jdbc.refuse?.(text, quote)?.message ?? null;
    expect(refused("SELECT 'a\\'' FROM t")).toMatch(/backslash/);
    expect(refused("SELECT 1 # comment")).toMatch(/#/);
    expect(refused("SELECT 1 --x")).toMatch(/--/);
    expect(refused("SELECT {fn NOW()}")).toMatch(/escape/);
    expect(refused("SELECT '#1', `a#b` FROM t -- note")).toBeNull();
    expect(refused("SELECT 1 /* /* */ , sleep(1) -- */")).toMatch(/comment/);
    expect(refused("SELECT 1 /*!, sleep(1) */")).toMatch(/comment/);
    expect(refused("SELECT 1 // x")).toMatch(/\/\//);
    expect(refused("SELECT $$'$$, pg_sleep(1) --'", '"')).toMatch(
      /cannot be used/,
    );
    expect(refused("SELECT $$a'$$, pg_sleep(1), 'x'", '"')).toMatch(/dollar/);
    expect(refused("SELECT '/* -- x */', '//', `a$$b` FROM t")).toBeNull();
    expect(refused('SELECT "a--b" FROM t', '"')).toBeNull();
  });

  it("writes the fragments in the product's own functions", () => {
    expect(fragmentsFor("MySQL").bucket("month", "d")).toBe(
      "DATE_FORMAT(d, '%Y-%m')",
    );
    expect(fragmentsFor("SQLite").bucket("day", "d")).toBe(
      "strftime('%Y-%m-%d', d)",
    );
    expect(fragmentsFor("SQLite").decimal("x", 2)).toBe("printf('%.2f', x)");
    expect(fragmentsFor("Oracle").bucket("year", "d")).toBe(
      "SUBSTRING(CAST(CAST(d AS DATE) AS VARCHAR(32)) FROM 1 FOR 4)",
    );
  });
});

describe("nf.yaml's jdbc sources", () => {
  const dir = mkdtempSync(join(tmpdir(), "nf-jdbc-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const write = (text: string) => {
    const path = join(dir, "nf.yaml");
    writeFileSync(path, text);
    return path;
  };

  it("loads a source and resolves its jars from the file's folder", () => {
    const s = resolveSource(
      loadConfig(
        write(`sources:
  my:
    type: jdbc
    url: jdbc:mysql://127.0.0.1:3306/shop
    user: nf_reader
    driver: [drivers/mysql.jar, drivers/extra.jar]
    jar: bridge.jar
    readOnlyAccount: true
`),
      ),
      "my",
    );
    expect(s).toMatchObject({
      type: "jdbc",
      url: "jdbc:mysql://127.0.0.1:3306/shop",
      driver: [join(dir, "drivers/mysql.jar"), join(dir, "drivers/extra.jar")],
      jar: join(dir, "bridge.jar"),
    });
  });

  it("refuses a source without readOnlyAccount: true, a url or a driver, and a writer", () => {
    const base = "sources:\n  x:\n    type: jdbc\n";
    expect(() =>
      loadConfig(write(`${base}    url: jdbc:x:y\n    driver: d.jar\n`)),
    ).toThrow(/readOnlyAccount/);
    expect(() =>
      loadConfig(
        write(`${base}    driver: d.jar\n    readOnlyAccount: true\n`),
      ),
    ).toThrow(/url/);
    expect(() =>
      loadConfig(
        write(`${base}    url: jdbc:x:y\n    readOnlyAccount: true\n`),
      ),
    ).toThrow(/driver/);
    expect(() =>
      loadConfig(
        write(
          `${base}    url: jdbc:x:y\n    driver: d.jar\n    readOnlyAccount: true\n    writer:\n      user: w\n`,
        ),
      ),
    ).toThrow(/writer is not a field/);
  });
});

/** A session over a MySQL-shaped catalog: tables in catalogs, every schema column null. */
function mysqlSession(seen: {
  connect?: MapepireConnectOptions;
  catalog: [MapepireCatalogKind, MapepireCatalogOptions][];
}): MapepireSession {
  const result = (rows: unknown[][]): MapepireResult => ({
    id: "r",
    requestId: "r",
    columns: [],
    rows,
    done: true,
    hasResults: true,
    updateCount: -1,
    executionMs: 0,
  });
  const ok = async () => ({ autocommit: false });
  return {
    job: null,
    dbinfo: async () => MYSQL,
    catalog: async (
      kind: MapepireCatalogKind,
      o: MapepireCatalogOptions = {},
    ) => {
      seen.catalog.push([kind, o]);
      if (kind === "catalogs") return result([["shop"], ["other"]]);
      if (kind === "tables")
        return result([
          ["shop", null, "orders", "TABLE"],
          ["other", null, "orders", "TABLE"],
        ]);
      if (kind === "primary_keys")
        return result([["shop", null, "orders", "id", 1, "PRIMARY"]]);
      return result([]);
    },
    query: async () => result([]),
    prepare: async () => ({ id: "p", columns: [], parameters: [] }),
    fetchMore: async () => result([]),
    closeQuery: async () => {},
    cancel: async () => ({ running: false }),
    commit: ok,
    rollback: ok,
    setAutoCommit: ok,
    close: async () => {},
  } as unknown as MapepireSession;
}

describe("the adapter over a jdbc source whose tables sit in catalogs", () => {
  it("asks for a read-only connection, lists catalogs as schemas and reads names in the engine's quotes", async () => {
    const seen: Parameters<typeof mysqlSession>[0] = { catalog: [] };
    const a = await openMapepire(
      {
        name: "my",
        engine: "jdbc",
        url: "jdbc:mysql://h/shop",
      },
      jdbc,
      async (_role, connect) => {
        seen.connect = connect;
        return mysqlSession(seen);
      },
    );
    try {
      expect(seen.connect).toMatchObject({ readOnly: true });
      expect(a.card.level).toBe(1);
      expect(a.fragments.bucket("year", "d")).toBe("DATE_FORMAT(d, '%Y')");
      expect(await a.catalog.schemas()).toEqual([
        { schema: "shop", default: true },
        { schema: "other", default: false },
      ]);
      expect(await a.catalog.tables()).toEqual([
        { schema: "shop", name: "orders", kind: "table", rows: null },
      ]);
      expect(await a.catalog.keys("`shop`.`orders`")).toMatchObject([
        { schema: "shop", table: "orders", kind: "primary", columns: ["id"] },
      ]);
      expect(seen.catalog).toContainEqual([
        "primary_keys",
        expect.objectContaining({ catalog: "shop", table: "orders" }),
      ]);
    } finally {
      await a.close();
    }
  });
});
