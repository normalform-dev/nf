// The nf command line: every failure it reports is one JSON document on stdout with a documented code and
// exit code, --budget refuses values the envelope cannot carry, and nf types gives every table a distinct,
// valid interface name. The CLI tests spawn the built CLI; no database is needed.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type {
  Adapter,
  CatalogColumn,
  CatalogTable,
} from "../../spec/adapter.js";
import { rowInterface, tablesDts } from "../../src/cli/typesgen.js";
import {
  columnsDigest,
  type Note,
  noteId,
  notePath,
  writeNote,
} from "../../src/notes/index.js";
import { CODES, type Code } from "../../src/runtime/errors.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const cli = join(root, "dist", "src", "cli", "main.js");
const tmp = mkdtempSync(join(tmpdir(), "nf-cli-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("nf command line", () => {
  const config = join(tmp, "nf.yaml");
  const script = join(tmp, "s.ts");
  beforeAll(() => {
    // test/unit/build.ts built dist before this file started.
    expect(existsSync(cli)).toBe(true);
    // Port 1 refuses at once, so a run that gets past the flags fails on sign-on, not on usage.
    writeFileSync(
      config,
      "sources:\n  db:\n    type: postgres\n    host: 127.0.0.1\n    port: 1\n    database: x\n    user: x\n    password: x\n",
    );
    writeFileSync(
      script,
      'export const meta = { name: "s", description: "s" };\nexport default async function () { return 1; }\n',
    );
  }, 120_000);

  function nf(...args: string[]) {
    const r = spawnSync(process.execPath, [cli, ...args], {
      cwd: tmp,
      encoding: "utf8",
    });
    const doc = JSON.parse(r.stdout);
    return { exit: r.status, doc };
  }

  /** A failure: one JSON document on stdout, ok false, a documented code, and that code's exit. */
  function fails(code: string, ...args: string[]) {
    const { exit, doc } = nf(...args);
    expect(doc.ok).toBe(false);
    expect(doc.error.code).toBe(code);
    // The one table of codes in errors.ts, which the runtime takes its exit codes from.
    expect(code in CODES).toBe(true);
    expect(exit).toBe(CODES[code as Code]);
    return doc;
  }

  it("reports a missing command on stdout", () => fails("USAGE"));
  it("reports an unknown option as a usage error", () =>
    fails("USAGE", "run", script, "--config", config, "--bogus"));
  it("reports a missing option value as a usage error", () =>
    fails("USAGE", "check", script, "--args"));
  it("reports an unreadable --args file as BAD_ARGS", () =>
    fails(
      "BAD_ARGS",
      "run",
      script,
      "--config",
      config,
      "--no-journal",
      "--args",
      `@${join(tmp, "nope.json")}`,
    ));
  it("reports a missing config as NO_CONFIG", () =>
    fails("NO_CONFIG", "run", script, "--config", join(tmp, "nope.yaml")));
  it("maps a failed sign-on outside a run to exit 5", () =>
    fails("SIGN_ON_FAILED", "catalog", "--config", config));

  describe("--budget", () => {
    const bad = [
      "rows=",
      "rows= ",
      "",
      "rows=1,",
      "rows",
      "=5",
      "bogus=1",
      "rows=-1",
      "rows=Infinity",
      "rows=1=2",
      "rows=0x10",
      "estimatedRows=2.5",
      "statements=1.5",
      "rows=2.5",
      "resultBytes=1.5",
      "artifactBytes=0.5",
      "seconds=1e3",
    ];
    for (const b of bad) {
      it(`refuses ${JSON.stringify(b)} before anything is created`, () => {
        const runs = join(tmp, `runs-${bad.indexOf(b)}`);
        fails(
          "USAGE",
          "run",
          script,
          "--config",
          config,
          "--runs-dir",
          runs,
          "--budget",
          b,
        );
        expect(existsSync(runs)).toBe(false);
      });
    }
    // Each accepted budget, and what the run's envelope then reports. artifactBytes has no meter in the envelope yet.
    const good: [string, (budget: Record<string, any>) => unknown, unknown][] =
      [
        ["rows=0", (b) => b.rows.total, 0],
        ["seconds=0.5", (b) => b.seconds.total, 0.5],
        [
          "estimatedRows=10,resultBytes=100",
          (b) => [b.estimated_rows.limit, b.result_bytes.total],
          [10, 100],
        ],
        [" rows = 3 ", (b) => b.rows.total, 3],
        ["artifactBytes=1000", () => null, null],
      ];
    for (const [b, pick, want] of good) {
      it(`accepts ${JSON.stringify(b)}`, () => {
        // The run gets past the flags and fails on sign-on, with the budget in its envelope.
        const { exit, doc } = nf(
          "run",
          script,
          "--config",
          config,
          "--no-journal",
          "--budget",
          b,
        );
        expect(doc.error.code).toBe("SIGN_ON_FAILED");
        expect(exit).toBe(5);
        expect(pick(doc.budget)).toEqual(want);
      });
    }
  });

  it("refuses a bad --mode before anything is created", () => {
    const runs = join(tmp, "runs-mode");
    fails(
      "USAGE",
      "run",
      script,
      "--config",
      config,
      "--runs-dir",
      runs,
      "--mode",
      "bogus",
    );
    expect(existsSync(runs)).toBe(false);
  });
});

describe("nf types", () => {
  const col = (
    name: string,
    type: CatalogColumn["type"] = "integer",
  ): CatalogColumn =>
    ({
      name,
      type,
      nativeType: type === "integer" ? "integer" : "text",
      nullable: false,
      primaryKey: false,
    }) as CatalogColumn;
  const table = (schema: string, name: string): CatalogTable => ({
    schema,
    name,
    kind: "table",
    rows: null,
  });
  const tables = [
    table("public", "order_lines"),
    table("public", "OrderLines"),
    table("public", "orders"),
    table("sales", "orders"),
    table("public", "sales_orders"),
    table("public", "2024_sales"),
    table("2024", "class"),
    table("public", "class"),
    table("public", "日本"),
    table("public", "中国"),
    table("public", "a*/b"),
  ];
  const fake = {
    name: "pg",
    card: { engine: "fake", version: "1" },
    catalog: {
      // The tables arrive unsorted, so that the test also shows the names do not depend on catalog order.
      tables: async () => [...tables].reverse(),
      columns: async (t: string) => [
        col("id", t.includes("OrderLines") ? "text" : "integer"),
        col("2nd value", "text"),
      ],
    },
  } as unknown as Adapter;

  /** Type-check a declaration file the way the generated tsconfig does, and return the diagnostics. */
  function check(dts: string, extra = ""): string[] {
    const file = join(tmp, "tables.d.ts");
    const use = join(tmp, "use.ts");
    writeFileSync(file, dts);
    writeFileSync(use, `${extra}\nexport {};\n`);
    const program = ts.createProgram([file, use], {
      strict: true,
      noEmit: true,
      types: [],
      lib: ["lib.es2023.d.ts"],
      target: ts.ScriptTarget.ES2022,
    });
    return ts
      .getPreEmitDiagnostics(program)
      .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
  }

  it("gives every table a distinct, valid interface name", async () => {
    const dts = await tablesDts(fake);
    const names = [...dts.matchAll(/^interface (\S+) \{/gm)].map((m) => m[1]);
    expect(names).toHaveLength(tables.length);
    expect(new Set(names).size).toBe(tables.length);
    expect(check(dts)).toEqual([]);
    // The tables that keep the plain name, and the ones a schema and a number tell apart.
    expect(names).toContain("SalesOrdersRow");
    expect(names).toContain("SalesOrdersRow2");
    expect(names).toContain("PublicOrdersRow");
    expect(names).toContain("PublicOrderLinesRow");
    expect(names).toContain("PublicOrderLinesRow2");
    expect(names).toContain("T2024SalesRow");
    expect(names).toContain("T2024ClassRow");
    expect(names).toContain("PublicClassRow");
  });

  it("keeps each table's own columns under its own name, with the original name in the doc comment", async () => {
    const dts = await tablesDts(fake);
    expect(dts).toContain(
      "/** public.OrderLines, table, row count unknown */\ninterface PublicOrderLinesRow {",
    );
    expect(dts).toContain(
      "/** public.order_lines, table, row count unknown */\ninterface PublicOrderLinesRow2 {",
    );
    // public.OrderLines has a text id in the fake; a merged interface would give a type error here instead.
    expect(
      check(
        dts,
        'const a: PublicOrderLinesRow = { id: "x", "2nd value": "y" };\nconst b: PublicOrderLinesRow2 = { id: 1, "2nd value": "y" };\nvoid a; void b;',
      ),
    ).toEqual([]);
  });

  it("is the same whatever order the catalog returns tables in", async () => {
    const forward = {
      ...fake,
      catalog: { ...fake.catalog, tables: async () => tables },
    } as unknown as Adapter;
    expect(await tablesDts(forward)).toBe(await tablesDts(fake));
  });

  it("makes a valid name of a table that starts with a digit or is a reserved word", () => {
    for (const t of ["2024_sales", "class", "interface", "123", "!!!"])
      expect(check(rowInterface(t, [col("id")]))).toEqual([]);
  });

  it("comments each table with its keys and accepted notes, and each column with how its value arrives", async () => {
    const c = (
      name: string,
      position: number,
      type: CatalogColumn["type"],
      nativeType: string,
      extra: Partial<CatalogColumn> = {},
    ): CatalogColumn => ({
      schema: "public",
      table: "orders",
      name,
      position,
      type,
      nativeType,
      scale: null,
      nullable: false,
      default: null,
      primaryKey: false,
      ...extra,
    });
    const columns = [
      c("id", 1, "integer", "integer", { primaryKey: true }),
      c("customer_id", 2, "integer", "integer"),
      c("total", 3, "decimal", "numeric(12,2)", { scale: 2, nullable: true }),
      c("email", 4, "text", "character varying(80)"),
      c("big", 5, "integer", "bigint", { nullable: true }),
    ];
    const notesDir = join(tmp, "types-notes");
    mkdirSync(join(notesDir, "pg"), { recursive: true });
    const note = (
      text: string,
      column: string | undefined,
      status: Note["status"],
      digest = columnsDigest(columns, column),
    ) => {
      const subject = {
        schema: "public",
        table: "orders",
        ...(column ? { column } : {}),
      };
      const n: Note = {
        id: noteId("pg", subject, text, digest),
        source: "pg",
        subject,
        text,
        evidence: ["q1"],
        status,
        run: "run_0123456789ab",
        accepted_by: status === "accepted" ? "adam" : null,
        accepted_at: status === "accepted" ? "2026-12-01T00:00:00.000Z" : null,
        columns_digest: digest,
      };
      writeNote(notePath(notesDir, n), n);
    };
    note(
      "Orders before 2024 were migrated */ and may lack lines.\nCheck before summing.",
      undefined,
      "accepted",
    );
    note("total includes tax.", "total", "accepted");
    note("A proposed note that no person has accepted.", undefined, "proposed");
    note(
      "A note whose columns have changed since.",
      "id",
      "accepted",
      "0".repeat(64),
    );
    const adapter = {
      name: "pg",
      card: { engine: "fake", version: "1" },
      catalog: {
        tables: async () => [
          { schema: "public", name: "orders", kind: "table", rows: 20000 },
        ],
        columns: async () => columns,
        keys: async () => [
          {
            schema: "public",
            table: "orders",
            kind: "primary",
            name: "orders_pkey",
            columns: ["id"],
            references: null,
          },
          {
            schema: "public",
            table: "orders",
            kind: "foreign",
            name: "orders_customer_id_fkey",
            columns: ["customer_id"],
            references: {
              schema: "public",
              table: "customers",
              columns: ["id"],
            },
          },
        ],
      },
    } as unknown as Adapter;
    const dts = await tablesDts(adapter, undefined, {
      notesDir,
      restricted: ["public.orders.email", "public.other.email"],
    });
    expect(dts).toContain(
      [
        "/**",
        " * public.orders, table, about 20000 rows",
        " * Primary key: id",
        " * Foreign key: customer_id -> public.customers.id",
        " * Note: Orders before 2024 were migrated *\\/ and may lack lines. Check before summing.",
        " */",
        "interface OrdersRow {",
        "  /** integer -> a number, not null, primary key */",
        "  id: number;",
        "  /** integer -> a number, not null */",
        "  customer_id: number;",
        "  /**",
        '   * numeric(12,2) -> a decimal string such as "10.10", may be null',
        "   * Note: total includes tax.",
        "   */",
        "  total: string | null;",
        "  /** character varying(80) -> restricted: arrives as a keyed token, not null */",
        "  email: string;",
        "  /** bigint -> a number, or a decimal string above 2^53 - 1, may be null */",
        "  big: number | string | null;",
        "}",
      ].join("\n"),
    );
    expect(dts).not.toContain("proposed note");
    expect(dts).not.toContain("columns have changed");
    expect(check(dts)).toEqual([]);
    // Without a notes folder or restricted columns, the types carry neither.
    const plain = await tablesDts(adapter);
    expect(plain).not.toContain("Note:");
    expect(plain).toContain(
      "  /** character varying(80) -> a string, not null */\n  email: string;",
    );
  });
});
