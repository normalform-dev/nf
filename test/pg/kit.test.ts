// The adapter kit against a real server: a connector that supplies only execute, over node-postgres, gets its
// catalog from INFORMATION_SCHEMA and its errors in the common codes. It signs on as the admin role, because
// PostgreSQL's information_schema.table_constraints hides the keys of a table on which a role holds only SELECT.
//   NF_ADMIN_URL   default postgres://postgres:nf-admin-dev@127.0.0.1:54329/$NF_PGDATABASE
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defineAdapter } from "../../packages/adapter-kit/src/index.js";
import type { Adapter } from "../../spec/adapter.js";

const adminUrl =
  process.env.NF_ADMIN_URL ??
  `postgres://postgres:nf-admin-dev@${process.env.NF_PGHOST ?? "127.0.0.1"}:${process.env.NF_PGPORT ?? "54329"}/${process.env.NF_PGDATABASE ?? "shop"}`;
const client = new pg.Client({ connectionString: adminUrl });
let a: Adapter;

beforeAll(async () => {
  await client.connect();
  a = defineAdapter({
    name: "kit",
    card: {
      contract: "1.0",
      engine: "postgresql",
      version: "test",
      level: 1,
      parameters: { style: "numbered" },
      identifiers: { quote: '"', unquotedFold: "lower" },
      limit: "limit",
      catalog: "information_schema",
      features: {
        describe: false,
        describeExpressionTypes: false,
        exactDecimal: true,
        rowEstimate: false,
        returning: true,
        readOnly: "identity",
        concurrentStatements: false,
      },
      guard: { sideEffectRoutines: [], sessionStatements: [] },
      notes: [],
    },
    defaultSchema: "public",
    async execute(text, params) {
      const r = await client.query({ text, values: params, rowMode: "array" });
      return {
        columns: r.fields.map((f) => ({ name: f.name })),
        rows: r.rows as unknown[][],
      };
    },
  });
});
afterAll(() => client.end());

describe("the INFORMATION_SCHEMA catalog", () => {
  it("lists the shop's tables in the default schema", async () => {
    expect(await a.catalog.schemas()).toContainEqual({
      schema: "public",
      default: true,
    });
    expect((await a.catalog.tables()).map((t) => t.name)).toEqual(
      expect.arrayContaining(["customers", "order_lines", "orders", "regions"]),
    );
  });

  it("reads columns with their portable types", async () => {
    const cols = await a.catalog.columns("order_lines");
    expect(cols.map((c) => c.name)).toEqual([
      "id",
      "order_id",
      "sku",
      "quantity",
      "amount",
    ]);
    expect(cols[0]).toMatchObject({
      schema: "public",
      table: "order_lines",
      position: 1,
      type: "integer",
      primaryKey: true,
      nullable: false,
    });
    expect(cols[2]).toMatchObject({
      type: "text",
      nativeType: "character varying",
      scale: null,
    });
    expect(cols[4]).toMatchObject({
      type: "decimal",
      nativeType: "numeric",
      scale: 2,
    });
  });

  it("reads the primary and foreign keys", async () => {
    const keys = await a.catalog.keys("public.orders");
    expect(keys.find((k) => k.kind === "primary")).toMatchObject({
      columns: ["id"],
      references: null,
    });
    expect(keys.find((k) => k.kind === "foreign")).toMatchObject({
      columns: ["customer_id"],
      references: { schema: "public", table: "customers", columns: ["id"] },
    });
  });
});

describe("rows and errors through the kit", () => {
  it("converts values and infers types the driver did not give", async () => {
    const r = await a.execute(
      "SELECT 1.5::float8 AS f, 9007199254740993::bigint AS big, 'x' AS s, NULL AS n FROM generate_series(1, 3)",
      [],
      { maxRows: 2, timeoutMs: 5_000 },
    );
    expect(r.truncated).toBe(true);
    expect(r.rows).toHaveLength(2);
    // node-postgres returns a bigint as a string, so from its values alone the kit can only see text.
    expect(r.rows[0]).toEqual({
      f: 1.5,
      big: "9007199254740993",
      s: "x",
      n: null,
    });
    expect(r.columns.map((c) => [c.name, c.type, c.inferred])).toEqual([
      ["f", "float", true],
      ["big", "text", true],
      ["s", "text", true],
      ["n", "unknown", true],
    ]);
  });

  it("maps SQLSTATE to the common codes", async () => {
    await expect(
      a.execute("SELECT nope FROM orders", [], {
        maxRows: 1,
        timeoutMs: 5_000,
      }),
    ).rejects.toMatchObject({ code: "UNKNOWN_COLUMN", sqlstate: "42703" });
    await expect(
      a.execute("SELECT * FROM nope", [], { maxRows: 1, timeoutMs: 5_000 }),
    ).rejects.toMatchObject({ code: "UNKNOWN_TABLE", sqlstate: "42P01" });
    await expect(
      a.execute("SELECT 1 / 0", [], { maxRows: 1, timeoutMs: 5_000 }),
    ).rejects.toMatchObject({ code: "TYPE", sqlstate: "22012" });
  });
});
