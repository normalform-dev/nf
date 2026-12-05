// Catalog content with fake sources: catalog.search over table names, column names and accepted notes; catalog.sample
// and catalog.profile through the sql path, with the guard, the budgets, the journal, replay and restricted columns.
// The fake's shop mode answers from the seeded shop in SQLite, and one source is a seeded DuckDB, so that the
// statements a sample and a profile build run on two real engines here. test/pg/catalog-content.test.ts runs the gate.
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { DuckDBInstance } from "@duckdb/node-api";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error: a plain JavaScript module without types
import { DDL, generate } from "../../examples/seed.mjs";
import type { CatalogColumn, DialectCard } from "../../spec/adapter.js";
import {
  createLockedInstance,
  openDuckdb,
} from "../../src/adapters/duckdb/index.js";
import { columnsDigest, type Note, noteId } from "../../src/notes/index.js";
import {
  measuresOf,
  profileParts,
  SEARCH_LIMIT,
} from "../../src/runtime/catalog-content.js";
import { EXIT } from "../../src/runtime/errors.js";
import { render } from "../../src/runtime/render.js";
import { TOKEN } from "../../src/runtime/restricted.js";
import { type RunOptions, run } from "../../src/runtime/run.js";
import {
  type Fake,
  fakeAdapter,
  opts,
  type Rule,
  shopDatabase,
} from "./fake.js";

const validate = new Ajv2020({ strict: false }).compile(
  JSON.parse(
    readFileSync(
      new URL("../../spec/envelope.schema.json", import.meta.url),
      "utf8",
    ),
  ),
);
const tmp = mkdtempSync(join(tmpdir(), "nf-catalog-content-"));
const shop = shopDatabase();
// A table whose stored name holds a quote and capitals, which only a name quoted exactly as stored reaches.
const ODD = 'Odd "Name"';
{
  const db = new DatabaseSync(shop.uri);
  db.exec(
    `CREATE TABLE "Odd ""Name""" (id INTEGER PRIMARY KEY, label TEXT, flag INTEGER)`,
  );
  db.exec(
    `INSERT INTO "Odd ""Name""" VALUES (1, 'a', 1), (2, 'a', NULL), (3, 'b', NULL), (4, NULL, NULL)`,
  );
  db.close();
}
let duck: DuckDBInstance;
beforeAll(async () => {
  duck = await createLockedInstance();
  const c = await duck.connect();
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
});
afterAll(() => {
  shop.close();
  duck?.closeSync();
  rmSync(tmp, { recursive: true, force: true });
});

const shopSource = (name = "shop", card: Partial<DialectCard> = {}) =>
  fakeAdapter(name, [], { shop, card });
async function go(o: RunOptions) {
  const out = await run(o);
  expect(validate(out.envelope), JSON.stringify(validate.errors)).toBe(true);
  return out;
}
/** A fake source with rules, whose catalog knows the odd table with three integer columns, and customers. */
function plainSource(rules: Rule[], card: Partial<DialectCard> = {}): Fake {
  const a = fakeAdapter("shop", rules, { card });
  const column = (
    table: string,
    name: string,
    position: number,
    type: CatalogColumn["type"] = "integer",
  ): CatalogColumn => ({
    schema: "main",
    table,
    name,
    position,
    type,
    nativeType: type,
    scale: null,
    nullable: true,
    default: null,
    primaryKey: position === 1,
  });
  Object.assign(a.catalog, {
    columns: async (t: string) =>
      t === ODD
        ? ["id", "label", "flag"].map((n, i) => column(ODD, n, i + 1))
        : t === "customers" || t === "main.customers"
          ? [
              column("customers", "id", 1),
              column("customers", "name", 2, "text"),
            ]
          : [],
  });
  return a;
}
const statementsOf = (a: Fake) =>
  a.sent.filter((s) => !s.startsWith("describe ") && !s.startsWith("explain "));
/** Count the catalog reads that reach the adapter: the tables() reads and each columns() read by the name it was given. */
function countReads(a: Fake) {
  const reads = { tables: 0, columns: [] as string[] };
  const { tables, columns } = a.catalog;
  Object.assign(a.catalog, {
    tables: (schema?: string) => {
      reads.tables++;
      return tables(schema);
    },
    columns: (t: string) => {
      reads.columns.push(t);
      return columns(t);
    },
  });
  return reads;
}

describe("catalog.search", () => {
  it("finds tables, then columns, by part of their name in any case, and sends no statement", async () => {
    const a = shopSource();
    const { exit, envelope } = await go(
      opts("export default async () => [...await catalog.search('ORDER')]", a),
    );
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    const rows = envelope.result as {
      source: string;
      kind: string;
      schema: string;
      table: string;
      column: string | null;
      text: string;
    }[];
    expect(rows.filter((r) => r.kind === "table").map((r) => r.table)).toEqual([
      "order_lines",
      "orders",
    ]);
    expect(
      rows
        .filter((r) => r.kind === "column")
        .map((r) => `${r.table}.${r.column}`),
    ).toEqual(["order_lines.order_id", "orders.order_date"]);
    expect(rows.map((r) => r.kind)).toEqual([
      "table",
      "table",
      "column",
      "column",
    ]);
    expect(rows[0]).toEqual({
      source: "shop",
      kind: "table",
      schema: "main",
      table: "order_lines",
      column: null,
      text: "order_lines",
    });
    expect(statementsOf(a)).toEqual([]);
    expect(envelope.evidence).toMatchObject([
      {
        ref: "q1",
        kind: "catalog",
        source: "shop",
        statement: 'catalog.search("ORDER")',
        rows: 4,
        truncated: false,
      },
    ]);
    expect(envelope.budget.rows.spent).toBe(4);
    // The call costs one statement; its catalog reads cost none, as the design note has the search send no statement.
    expect(envelope.budget.statements.spent).toBe(1);
  });

  it("caches its catalog reads for the rest of the run, so a second search reads nothing again", async () => {
    const a = shopSource();
    const reads = countReads(a);
    const { envelope } = await go(
      opts(
        "export default async () => [(await catalog.search('id')).length, (await catalog.search('name')).length]",
        a,
      ),
    );
    expect(envelope.result).toEqual([8, 3]);
    expect(reads.tables).toBe(1);
    expect(reads.columns).toHaveLength(5);
    expect(new Set(reads.columns).size).toBe(5);
    expect(envelope.budget.statements.spent).toBe(2);
  });

  it("finishes on a schema with more tables than the statement budget, at the cost of one statement", async () => {
    const many = fakeAdapter("db", []);
    const tables = Array.from({ length: 250 }, (_, i) => ({
      schema: "s",
      name: `t${i}`,
      kind: "table" as const,
      rows: null,
    }));
    Object.assign(many.catalog, {
      tables: async () => tables,
      columns: async (t: string) => [
        {
          schema: "s",
          table: t.split(".")[1],
          name: t === "s.t249" ? "signup_date" : "c",
          position: 1,
          type: "date",
          nativeType: "date",
          scale: null,
          nullable: true,
          default: null,
          primaryKey: false,
        },
      ],
    });
    const reads = countReads(many);
    const { exit, envelope } = await go(
      opts(
        "export default async () => [...await catalog.search('signup')].map((r) => r.table)",
        many,
      ),
    );
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    expect(envelope.result).toEqual(["t249"]);
    expect(reads.columns).toHaveLength(250);
    expect(envelope.budget.statements.spent).toBe(1);
  });

  it("shares its reads with a sample or a profile that names the table without its schema, in either order", async () => {
    for (const script of [
      "export default async () => { await catalog.search('status'); await catalog.sample('orders', 1); await catalog.profile('orders'); }",
      "export default async () => { await catalog.sample('orders', 1); await catalog.profile('orders'); await catalog.search('status'); }",
    ]) {
      const a = shopSource();
      const reads = countReads(a);
      const { exit, envelope } = await go(opts(script, a));
      expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
      expect(
        reads.columns.filter((t) => t === "orders" || t === "main.orders"),
      ).toHaveLength(1);
    }
  });

  it("charges a sample's lookup of its table only when no earlier call has read it", async () => {
    const after = await go(
      opts(
        "export default async () => { await catalog.search('status'); await catalog.sample('orders', 1); }",
        shopSource(),
      ),
    );
    // The search's own statement and the sample's statement: the search already read the columns of main.orders.
    expect(after.envelope.budget.statements.spent).toBe(2);
    const alone = await go(
      opts(
        "export default async () => { await catalog.sample('orders', 1); }",
        shopSource(),
      ),
    );
    // The lookup and the sample's statement.
    expect(alone.envelope.budget.statements.spent).toBe(2);
  });

  it("searches every source of the run, tables of all sources before any column", async () => {
    const many = `export const meta = { name: "s", description: "two sources", sources: "many" };\n`;
    const { exit, envelope } = await go(
      opts(
        `${many}export default async () => [...await source("b").catalog.search("region")].map((r) => [r.source, r.kind, r.column ?? r.table])`,
        [shopSource("a"), shopSource("b")],
        { concurrency: 1 },
      ),
    );
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    expect(envelope.result).toEqual([
      ["a", "table", "regions"],
      ["b", "table", "regions"],
      ["a", "column", "region_id"],
      ["b", "column", "region_id"],
    ]);
    // The entry is on the source the script called it through.
    expect(envelope.evidence[0]).toMatchObject({
      kind: "catalog",
      source: "b",
    });
  });

  it("returns at most 50 rows, cut but not stopped", async () => {
    // Every column of every table matches the empty-looking but real text "_" or a letter; "e" matches more than 50 here.
    const many = fakeAdapter("db", []);
    const tables = Array.from({ length: 30 }, (_, i) => ({
      schema: "s",
      name: `t${String(i).padStart(2, "0")}_e`,
      kind: "table" as const,
      rows: null,
    }));
    Object.assign(many.catalog, {
      tables: async () => tables,
      columns: async (t: string) => [
        {
          schema: "s",
          table: t.split(".")[1],
          name: "e1",
          position: 1,
          type: "integer",
          nativeType: "int",
          scale: null,
          nullable: true,
          default: null,
          primaryKey: false,
        },
      ],
    });
    const reads = countReads(many);
    const { exit, envelope } = await go(
      opts(
        "export default async () => { const r = await catalog.search('e'); return [r.length, r.truncated, r.filter((x) => x.kind === 'table').length]; }",
        many,
      ),
    );
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    expect(envelope.result).toEqual([SEARCH_LIMIT, true, 30]);
    expect(envelope.evidence[0]).toMatchObject({ rows: 50, truncated: true });
    // It read the columns only until it had more than 50 rows: 21 tables' columns, which cost no statement.
    expect(reads.columns).toHaveLength(21);
    expect(envelope.budget.statements.spent).toBe(1);
  });

  it("finds accepted notes by their text, and never a proposed one", async () => {
    const dir = join(tmp, "notes");
    const a = shopSource();
    const columns = await a.catalog.columns("main.orders");
    const write = (text: string, status: Note["status"], column?: string) => {
      const subject = {
        schema: "main",
        table: "orders",
        ...(column ? { column } : {}),
      };
      const digest = columnsDigest(columns, column);
      const note: Note = {
        id: noteId("shop", subject, text, digest),
        source: "shop",
        subject,
        text,
        evidence: ["q1"],
        status,
        run: "run_00000000",
        accepted_by: status === "accepted" ? "Ada" : null,
        accepted_at: status === "accepted" ? "2026-12-01T00:00:00.000Z" : null,
        columns_digest: digest,
      };
      mkdirSync(join(dir, "shop"), { recursive: true });
      writeFileSync(join(dir, "shop", `${note.id}.json`), JSON.stringify(note));
    };
    write("Returned orders are refunded within a week", "accepted", "status");
    write("Returned is a guess", "proposed");
    const { envelope } = await go(
      opts(
        "export default async () => [...await catalog.search('RETURNED')]",
        a,
        { notesDir: dir },
      ),
    );
    expect(envelope.result).toEqual([
      {
        source: "shop",
        kind: "note",
        schema: "main",
        table: "orders",
        column: "status",
        text: "Returned orders are refunded within a week",
      },
    ]);
  });

  it("refuses blank text, no text and text that is not a string with BAD_ARGS", async () => {
    for (const args of ["'  '", "", "5", "null"]) {
      const { exit, envelope } = await go(
        opts(
          `export default async () => catalog.search(${args})`,
          shopSource(),
        ),
      );
      expect([args, exit, envelope.error?.code]).toEqual([
        args,
        EXIT.usage,
        "BAD_ARGS",
      ]);
    }
  });

  it("counts its rows against the rows budget, and stops when they do not fit", async () => {
    const { exit, envelope } = await go(
      opts(
        "export default async () => [...await catalog.search('order')]",
        shopSource(),
        { budget: { rows: 3 } },
      ),
    );
    expect([exit, envelope.error?.code]).toEqual([
      EXIT.budget,
      "BUDGET_EXCEEDED",
    ]);
  });

  it("is answered from the journal on --replay, and read afresh on --resume", async () => {
    const runsDir = join(tmp, "runs-search");
    const script =
      "export default async () => [...await catalog.search('status')]";
    const first = await go(opts(script, shopSource(), { runsDir }));
    const replayed = await go({
      ...opts(script, []),
      sources: { shop: { connect: () => Promise.reject(new Error("no")) } },
      runsDir,
      replay: first.envelope.run.id,
    });
    expect(replayed.envelope.result).toEqual(first.envelope.result);
    const resumed = await go(
      opts(script, shopSource(), { runsDir, resume: first.envelope.run.id }),
    );
    expect(resumed.envelope.evidence[0]!.cached).toBe(false);
  });
});

describe("catalog.sample", () => {
  it("sends SELECT * with the card's limit form through the sql path, as one sql entry", async () => {
    const a = shopSource();
    const { exit, envelope } = await go(
      opts(
        "export default async () => { const r = await catalog.sample('orders', 3); return [r.length, r.ref, Object.keys(r[0])]; }",
        a,
      ),
    );
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    expect(envelope.result).toEqual([
      3,
      "q1",
      ["id", "customer_id", "order_date", "status"],
    ]);
    expect(envelope.evidence).toMatchObject([
      {
        ref: "q1",
        kind: "sql",
        label: 'catalog.sample("orders", 3)',
        statement: 'SELECT * FROM "main"."orders" LIMIT 3',
        rows: 3,
      },
    ]);
    expect(statementsOf(a)).toEqual(['SELECT * FROM "main"."orders" LIMIT 3']);
    expect(envelope.budget.rows.spent).toBe(3);
    // One statement to read the table's columns, one for the sample.
    expect(envelope.budget.statements.spent).toBe(2);
  });

  it("reads 10 rows when n is left out, and writes the other limit forms", async () => {
    const top = shopSource("shop", { limit: "top" });
    top.sent.length = 0;
    expect(
      (
        await go(
          opts(
            "export default async () => (await catalog.sample('regions')).length",
            shopSource(),
          ),
        )
      ).envelope.result,
    ).toBe(5);
    const fetch = await go(
      opts(
        "export default async () => catalog.sample('regions', 2)",
        shopSource("shop", { limit: "fetch-first" }),
      ),
    );
    expect(fetch.envelope.evidence[0]!.statement).toBe(
      'SELECT * FROM "main"."regions" FETCH FIRST 2 ROWS ONLY',
    );
    const t = await go(
      opts("export default async () => catalog.sample('regions', 2)", top),
    );
    expect(t.envelope.evidence[0]!.statement).toBe(
      'SELECT TOP (2) * FROM "main"."regions"',
    );
  });

  it("writes the catalog's name as a quoted identifier, never as the script's text", async () => {
    const { exit, envelope } = await go(
      opts(
        `export default async () => [...await catalog.sample(${JSON.stringify(ODD)}, 2)]`,
        shopSource(),
      ),
    );
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    expect(envelope.evidence[0]!.statement).toBe(
      'SELECT * FROM "main"."Odd ""Name""" LIMIT 2',
    );
    expect(envelope.result).toEqual([
      { id: 1, label: "a", flag: 1 },
      { id: 2, label: "a", flag: null },
    ]);
    // A name with SQL in it is only ever looked up in the catalog.
    const bad = await go(
      opts(
        `export default async () => catalog.sample("orders; DELETE FROM orders", 2)`,
        shopSource(),
      ),
    );
    expect([bad.exit, bad.envelope.error?.code]).toEqual([
      EXIT.usage,
      "BAD_ARGS",
    ]);
    expect(bad.envelope.evidence).toMatchObject([
      {
        kind: "sql",
        label: 'catalog.sample("orders; DELETE FROM orders", 2)',
        error: { code: "BAD_ARGS" },
      },
    ]);
  });

  it("refuses n above 100 or below 1, and a table the catalog does not know, with BAD_ARGS", async () => {
    for (const call of [
      "catalog.sample('orders', 101)",
      "catalog.sample('orders', 0)",
      "catalog.sample('orders', 2.5)",
      "catalog.sample('nope', 5)",
    ]) {
      const { exit, envelope } = await go(
        opts(`export default async () => ${call}`, shopSource()),
      );
      expect([call, exit, envelope.error?.code]).toEqual([
        call,
        EXIT.usage,
        "BAD_ARGS",
      ]);
    }
  });

  it("stops with BUDGET_EXCEEDED when its rows do not fit the rows budget", async () => {
    const { exit, envelope } = await go(
      opts(
        "export default async () => catalog.sample('orders', 50)",
        shopSource(),
        { budget: { rows: 20 } },
      ),
    );
    expect([exit, envelope.error?.code]).toEqual([
      EXIT.budget,
      "BUDGET_EXCEEDED",
    ]);
  });

  it("is checked by the guard of observe mode like any statement", async () => {
    // A table named like a routine with side effects is refused before anything is sent.
    const a = shopSource("shop", {
      guard: { sideEffectRoutines: ["regions"], sessionStatements: [] },
    });
    const { exit, envelope } = await go(
      opts("export default async () => catalog.sample('regions', 2)", a),
    );
    expect([exit, envelope.error?.code]).toEqual([EXIT.refused, "READ_ONLY"]);
  });

  it("is answered from the journal on --replay and --resume", async () => {
    const runsDir = join(tmp, "runs-sample");
    const script =
      "export default async () => [...await catalog.sample('orders', 2)]";
    const first = await go(opts(script, shopSource(), { runsDir }));
    const replayed = await go({
      ...opts(script, []),
      sources: { shop: { connect: () => Promise.reject(new Error("no")) } },
      runsDir,
      replay: first.envelope.run.id,
    });
    expect(replayed.envelope.result).toEqual(first.envelope.result);
    const resumed = await go(
      opts(script, shopSource(), { runsDir, resume: first.envelope.run.id }),
    );
    expect(resumed.envelope.evidence[0]).toMatchObject({ cached: true });
    expect(resumed.envelope.result).toEqual(first.envelope.result);
  });
});

describe("catalog.profile", () => {
  const PROFILE = `export default async () => [...await catalog.profile(${JSON.stringify(ODD)})]`;

  it("measures each column with one statement, and the profile is an entry of its own", async () => {
    const a = shopSource();
    const { exit, envelope } = await go(opts(PROFILE, a));
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    const rows = envelope.result as Record<string, unknown>[];
    expect(rows).toEqual([
      {
        ref: "q2",
        column: "id",
        type: "integer",
        nativeType: "INTEGER",
        rows: 4,
        nullShare: 0,
        distinct: 4,
        min: 1,
        max: 4,
        top: [
          { value: 1, count: 1 },
          { value: 2, count: 1 },
          { value: 3, count: 1 },
          { value: 4, count: 1 },
        ],
        restricted: false,
        error: null,
      },
      {
        ref: "q3",
        column: "label",
        type: "text",
        nativeType: "TEXT",
        rows: 4,
        nullShare: 0.25,
        distinct: 2,
        min: "a",
        max: "b",
        top: [
          { value: "a", count: 2 },
          { value: null, count: 1 },
          { value: "b", count: 1 },
        ],
        restricted: false,
        error: null,
      },
      {
        ref: "q4",
        column: "flag",
        type: "integer",
        nativeType: "INTEGER",
        rows: 4,
        nullShare: 0.75,
        distinct: 1,
        min: 1,
        max: 1,
        top: [
          { value: null, count: 3 },
          { value: 1, count: 1 },
        ],
        restricted: false,
        error: null,
      },
    ]);
    expect(envelope.evidence.map((e) => [e.ref, e.kind, e.rows])).toEqual([
      ["q1", "catalog", 3],
      ["q2", "sql", 4],
      ["q3", "sql", 3],
      ["q4", "sql", 2],
    ]);
    expect(envelope.evidence[0]!.statement).toBe(
      `catalog.profile(${JSON.stringify(ODD)})`,
    );
    // Every row the statements returned counts, and the profile's own rows count nothing more.
    expect(envelope.budget.rows.spent).toBe(4 + 3 + 2);
    expect(envelope.budget.statements.spent).toBe(1 + 3);
    expect(statementsOf(a)).toHaveLength(3);
  });

  it("is kept for the rest of the run: a second profile sends nothing and adds no entry", async () => {
    const a = shopSource();
    const { envelope } = await go(
      opts(
        `export default async () => { const x = await catalog.profile("regions"); const y = await catalog.profile("regions"); return [x.ref, y.ref, JSON.stringify(x) === JSON.stringify(y)]; }`,
        a,
      ),
    );
    expect(envelope.result).toEqual(["q1", "q1", true]);
    expect(envelope.evidence).toHaveLength(3);
    expect(statementsOf(a)).toHaveLength(2);
  });

  it("stops with BUDGET_EXCEEDED when the rows budget is too small for its statements", async () => {
    const { exit, envelope } = await go(
      opts(
        `export default async () => catalog.profile("orders")`,
        shopSource(),
        { budget: { rows: 8 } },
      ),
    );
    expect([exit, envelope.error?.code]).toEqual([
      EXIT.budget,
      "BUDGET_EXCEEDED",
    ]);
  });

  it("runs on DuckDB, whose statements are the same portable SQL", async () => {
    const { adapter } = await openDuckdb("duck", duck);
    const { exit, envelope } = await go({
      ...opts(
        "export default async () => [[...await catalog.profile('orders')], [...await catalog.sample('regions', 2)]]",
        [],
      ),
      sources: { duck: { connect: async () => adapter } },
    });
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    const [profile, sample] = envelope.result as [
      Record<string, unknown>[],
      unknown[],
    ];
    expect(
      profile.map((r) => [r.column, r.rows, r.nullShare, r.distinct]),
    ).toEqual([
      ["id", 20000, 0, 20000],
      ["customer_id", 20000, 0, expect.any(Number)],
      ["order_date", 20000, 0, expect.any(Number)],
      ["status", 20000, 0, 3],
    ]);
    const status = profile.find((r) => r.column === "status")!;
    expect(status).toMatchObject({ min: "open", max: "shipped", error: null });
    expect(
      (status.top as { value: string }[]).map((t) => t.value).sort(),
    ).toEqual(["open", "returned", "shipped"]);
    expect((status.top as { value: string }[])[0]!.value).toBe("shipped");
    expect(sample).toHaveLength(2);
  });

  it("refuses a table the catalog does not know with BAD_ARGS, in an entry of its own", async () => {
    const { exit, envelope } = await go(
      opts(`export default async () => catalog.profile("nope")`, shopSource()),
    );
    expect([exit, envelope.error?.code]).toEqual([EXIT.usage, "BAD_ARGS"]);
    expect(envelope.evidence).toMatchObject([
      {
        kind: "catalog",
        statement: 'catalog.profile("nope")',
        error: { code: "BAD_ARGS" },
      },
    ]);
  });

  it("gives a column whose statement fails on the database its error code, and measures the others", async () => {
    const a = plainSource([
      {
        match: /COUNT\(DISTINCT "flag"\)/,
        error: { code: "TYPE", message: "no", sqlstate: "42804" },
      },
      {
        match: /COUNT/,
        rows: [
          {
            total: 4,
            nulls: 0,
            distinct_values: 4,
            min_value: 1,
            max_value: 4,
            value: 1,
            n: 1,
          },
        ],
      },
    ]);
    const { exit, envelope } = await go(opts(PROFILE, a));
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    const rows = envelope.result as {
      column: string;
      error: string | null;
      rows: number | null;
    }[];
    expect(rows.map((r) => [r.column, r.error, r.rows])).toEqual([
      ["id", null, 4],
      ["label", null, 4],
      ["flag", "TYPE", null],
    ]);
    expect(envelope.warnings.join(" ")).toMatch(/q4 .* failed: TYPE/);
  });

  it("gives json, bytes and large objects only their counts, and a range only to numbers, dates and strings", () => {
    const card = shopSource().card;
    const m = (
      type: CatalogColumn["type"],
      nativeType: string,
      restricted = false,
    ) => measuresOf({ type, nativeType }, restricted);
    expect([
      m("json", "jsonb"),
      m("bytes", "bytea"),
      m("unknown", "integer[]"),
      m("text", "CLOB"),
      m("text", "XML"),
      m("json", "json", true),
    ]).toEqual(["counts", "counts", "counts", "counts", "counts", "counts"]);
    expect([m("text", "text", true), m("integer", "integer", true)]).toEqual([
      "distinct",
      "distinct",
    ]);
    expect([m("boolean", "boolean"), m("text", "uuid")]).toEqual([
      "top",
      "top",
    ]);
    expect([
      m("integer", "INTEGER"),
      m("decimal", "numeric(10,2)"),
      m("float", "DOUBLE"),
      m("date", "DATE"),
      m("timestamp", "timestamptz"),
      m("text", "character varying(80)"),
      m("text", "VARGRAPHIC"),
    ]).toEqual(Array(7).fill("full"));
    const text = (measures: ReturnType<typeof measuresOf>) =>
      render(
        { card, fragments: { bucket: () => "", decimal: () => "" } },
        profileParts(card, "s", "t", "c", measures),
      ).text;
    expect(text("counts")).toBe(
      'SELECT COUNT(*) AS "total", COUNT(*) - COUNT("c") AS "nulls" FROM "s"."t"',
    );
    expect(text("distinct")).toBe(
      'SELECT COUNT(*) AS "total", COUNT(*) - COUNT("c") AS "nulls", COUNT(DISTINCT "c") AS "distinct_values" FROM "s"."t"',
    );
    expect(text("top")).not.toMatch(/MIN|MAX/);
    expect(text("full")).toBe(
      'SELECT s."total", s."nulls", s."distinct_values", s."min_value", s."max_value", t."value", t."n" FROM (SELECT COUNT(*) AS "total", COUNT(*) - COUNT("c") AS "nulls", COUNT(DISTINCT "c") AS "distinct_values", MIN("c") AS "min_value", MAX("c") AS "max_value" FROM "s"."t") s LEFT JOIN (SELECT "c" AS "value", COUNT(*) AS "n" FROM "s"."t" GROUP BY "c" ORDER BY 2 DESC, 1 LIMIT 5) t ON 1 = 1',
    );
  });

  it("is answered from the journal on --replay", async () => {
    const runsDir = join(tmp, "runs-profile");
    const first = await go(opts(PROFILE, shopSource(), { runsDir }));
    const replayed = await go({
      ...opts(PROFILE, []),
      sources: { shop: { connect: () => Promise.reject(new Error("no")) } },
      runsDir,
      replay: first.envelope.run.id,
    });
    expect(replayed.exit, JSON.stringify(replayed.envelope.error)).toBe(
      EXIT.ok,
    );
    expect(replayed.envelope.result).toEqual(first.envelope.result);
  });
});

describe("restricted columns", () => {
  // The fake's shop states columnOrigin and reports no origin at all, so a restricted table's every statement is exposed
  // with no origin: a plain statement on it is refused, and only a profile's built statements pass.
  const keyFile = join(tmp, ".nf", "token.key");
  const restrictedShop = (extra: Partial<RunOptions> = {}): RunOptions => ({
    ...opts("", []),
    sources: {
      shop: {
        connect: async () =>
          shopSource("shop", {
            features: { ...shopSource().card.features, columnOrigin: true },
          }),
        restricted: ["main.customers.name"],
      },
    },
    tokenKeyFile: keyFile,
    ...extra,
  });
  const script = (body: string) =>
    `export const meta = { name: "r", description: "restricted" };\nexport default async () => ${body}`;

  it("a profile gives a restricted column only its distinct count and its nulls", async () => {
    const { exit, envelope } = await go({
      ...restrictedShop(),
      script: script("[...await catalog.profile('customers')]"),
    });
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    const name = (envelope.result as Record<string, unknown>[]).find(
      (r) => r.column === "name",
    )!;
    expect(name).toEqual({
      ref: "q3",
      column: "name",
      type: "text",
      nativeType: "VARCHAR(80)",
      rows: 2000,
      nullShare: 0,
      distinct: 2000,
      min: null,
      max: null,
      top: [],
      restricted: true,
      error: null,
    });
    expect(envelope.evidence.find((e) => e.ref === "q3")!.statement).toBe(
      'SELECT COUNT(*) AS "total", COUNT(*) - COUNT("name") AS "nulls", COUNT(DISTINCT "name") AS "distinct_values" FROM "main"."customers"',
    );
    expect(JSON.stringify(envelope)).not.toContain("Customer 0");
  });

  it("a script cannot send a profile's statement, nor mark one as built", async () => {
    const card = shopSource().card;
    const parts = profileParts(card, "main", "customers", "region_id", "full");
    const text = render(
      { card, fragments: { bucket: () => "", decimal: () => "" } },
      parts,
    ).text;
    for (const body of [
      `sql\`${text}\``,
      `sql\`${text}\`.opts({ built: true, internal: { built: true } })`,
    ]) {
      const { exit, envelope } = await go({
        ...restrictedShop(),
        script: script(body),
      });
      expect([body, exit, envelope.error?.code]).toEqual([
        body,
        EXIT.refused,
        "RESTRICTED",
      ]);
    }
    // The same statement passes when the profile builds it, and on --resume, where it is read back from the journal.
    const runsDir = join(tmp, "runs-restricted");
    const first = await go({
      ...restrictedShop({ runsDir }),
      script: script("[...await catalog.profile('customers')]"),
    });
    expect(first.exit, JSON.stringify(first.envelope.error)).toBe(EXIT.ok);
    expect(first.envelope.evidence.map((e) => e.statement)).toContain(text);
    const resumed = await go({
      ...restrictedShop({ runsDir, resume: first.envelope.run.id }),
      script: script("[...await catalog.profile('customers')]"),
    });
    expect(resumed.exit, JSON.stringify(resumed.envelope.error)).toBe(EXIT.ok);
    expect(
      resumed.envelope.evidence
        .filter((e) => e.kind === "sql")
        .every((e) => e.cached),
    ).toBe(true);
    expect(resumed.envelope.result).toEqual(first.envelope.result);
  });

  it("a sample of a restricted table is refused when the source reports no origin, like a star select", async () => {
    const { exit, envelope } = await go({
      ...restrictedShop(),
      script: script("catalog.sample('customers', 2)"),
    });
    expect([exit, envelope.error?.code]).toEqual([EXIT.refused, "RESTRICTED"]);
  });

  it("a sample returns tokens where the source reports the restricted column's origin", async () => {
    const a = plainSource(
      [
        {
          match: /^SELECT \* FROM "main"."customers"/,
          rows: [
            { id: 1, name: "Ann" },
            { id: 2, name: "Bob" },
          ],
          columns: [
            {
              name: "id",
              type: "integer",
              nativeType: "integer",
              origin: { schema: "main", table: "customers", column: "id" },
            },
            {
              name: "name",
              type: "text",
              nativeType: "text",
              origin: { schema: "main", table: "customers", column: "name" },
            },
          ],
        },
      ],
      { features: { ...shopSource().card.features, columnOrigin: true } },
    );
    const { exit, envelope } = await go({
      ...restrictedShop(),
      sources: {
        shop: { connect: async () => a, restricted: ["main.customers.name"] },
      },
      script: script("[...await catalog.sample('customers', 2)]"),
    });
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    for (const r of envelope.result as { name: string }[])
      expect(r.name).toMatch(TOKEN);
    expect(JSON.stringify(envelope)).not.toMatch(/Ann|Bob/);
  });
});
