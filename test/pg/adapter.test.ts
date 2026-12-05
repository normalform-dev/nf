// The PostgreSQL adapter on its own, against the compose container (npm run db:up), through
// connectPostgres with the examples config. Every statement here only reads: the writer runs plain
// SELECTs in transactions that are rolled back, so nothing needs restoring and nothing is reseeded.
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Adapter, AdapterError } from "../../spec/adapter.js";
import {
  connectPostgres,
  type PostgresConfig,
} from "../../src/adapters/postgres/index.js";
import { loadConfig, resolveSource } from "../../src/cli/config.js";

const root = new URL("../../", import.meta.url).pathname;
const shop = resolveSource(
  loadConfig(join(root, "examples", "nf.yaml")),
  "shop",
);
const read = (a: Adapter, text: string) =>
  a.execute(text, [], { maxRows: 100, timeoutMs: 10_000 });
const failure = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error("expected a failure");
    },
    (e: AdapterError) => e,
  );

let a: Adapter;
beforeAll(async () => {
  a = await connectPostgres(shop);
});
afterAll(async () => {
  await a?.close();
});

describe("columns that share a name", () => {
  it("refuses the statement and asks for aliases, on execute, describe and the writer path", async () => {
    for (const e of [
      await failure(read(a, "SELECT 1 AS id, 2 AS id")),
      await failure(a.describe("SELECT 1 AS id, 2 AS id")),
      await failure(
        a.transaction!((tx) => tx.execute("SELECT 1 AS id, 2 AS id", []), {
          commit: false,
          timeoutMs: 10_000,
        }),
      ),
    ]) {
      expect(e.code).toBe("OTHER");
      expect(e.message).toMatch(/more than one column named id.*alias/);
    }
  });
  it("reads distinct names by position", async () => {
    const r = await read(a, "SELECT 1 AS order_id, 70 AS customer_id");
    expect(r.rows).toEqual([{ order_id: 1, customer_id: 70 }]);
  });
});

describe("wire values", () => {
  it("sends non-finite floats as strings", async () => {
    const r = await read(
      a,
      "SELECT 'NaN'::float8 AS nan, 'Infinity'::float8 AS inf, '-Infinity'::real AS ninf, 1.5::float8 AS f, NULL::float8 AS n",
    );
    expect(r.rows).toEqual([
      { nan: "NaN", inf: "Infinity", ninf: "-Infinity", f: 1.5, n: null },
    ]);
    expect(r.columns.map((c) => c.type)).toEqual([
      "float",
      "float",
      "float",
      "float",
      "float",
    ]);
  });

  it("sends every array as a JSON array whose elements follow the scalar rules", async () => {
    const r = await read(
      a,
      `SELECT
      ARRAY[1, NULL, 3]::int[] AS ia,
      ARRAY[1, 9007199254740993, NULL]::int8[] AS i8a,
      ARRAY[1.50, NULL, 2]::numeric(10,2)[] AS na,
      ARRAY['2025-01-01'::date, NULL] AS da,
      ARRAY['2025-01-01 03:00:00.5'::timestamp, NULL] AS ta,
      ARRAY['2025-01-01 03:00:00+00'::timestamptz] AS tza,
      ARRAY['a', NULL, 'NULL', 'b,c', 'say "hi"'] AS txa,
      '{{1,2},{3,NULL}}'::int[] AS nested,
      ARRAY['NaN'::float8, 2.5] AS fa,
      ARRAY[true, NULL] AS ba,
      '{}'::int[] AS empty,
      NULL::int[] AS none`,
    );
    expect(r.rows[0]).toEqual({
      ia: [1, null, 3],
      i8a: [1, "9007199254740993", null],
      na: ["1.50", null, "2.00"],
      da: ["2025-01-01", null],
      ta: ["2025-01-01T03:00:00.5", null],
      tza: ["2025-01-01T03:00:00Z"],
      txa: ["a", null, "NULL", "b,c", 'say "hi"'],
      nested: [
        [1, 2],
        [3, null],
      ],
      fa: ["NaN", 2.5],
      ba: [true, null],
      empty: [],
      none: null,
    });
    expect(new Set(r.columns.map((c) => c.type))).toEqual(new Set(["unknown"]));
  });

  it("passes infinite and BC dates through as PostgreSQL's text, and the card says so", async () => {
    const r = await read(
      a,
      "SELECT 'infinity'::date AS dinf, '0044-03-15 BC'::date AS dbc, '0044-03-15 12:00:00 BC'::timestamp AS tbc, '-infinity'::timestamptz AS tinf",
    );
    expect(r.rows).toEqual([
      {
        dinf: "infinity",
        dbc: "0044-03-15 BC",
        tbc: "0044-03-15 12:00:00 BC",
        tinf: "-infinity",
      },
    ]);
    expect(a.card.notes.join("\n")).toMatch(/infinity.*BC/);
  });
});

describe("the catalog", () => {
  it("gives every column row a scale, null when the column has none", async () => {
    const cols = await a.catalog.columns("order_lines");
    expect(cols.length).toBeGreaterThan(0);
    for (const c of cols) expect(c).toHaveProperty("scale");
    expect(Object.fromEntries(cols.map((c) => [c.name, c.scale]))).toEqual({
      id: null,
      order_id: null,
      sku: null,
      quantity: null,
      amount: 2,
    });
  });
});

describe("the url and the separate fields", () => {
  const {
    url: _url,
    host,
    port,
    database,
    user,
    password,
    writer,
    ...rest
  } = shop;
  it("lets host, port, database, user and password override the url's parts", async () => {
    const cfg: PostgresConfig = {
      ...rest,
      url: "postgres://nobody:wrong@203.0.113.1:1/nope",
      host,
      port,
      database,
      user,
      password,
      connectTimeoutMs: 3000,
    };
    const b = await connectPostgres(cfg);
    try {
      expect(b.identity.user).toBe("nf_reader");
      expect((await read(b, "SELECT current_database() AS db")).rows).toEqual([
        { db: process.env.NF_PGDATABASE ?? "shop" },
      ]);
    } finally {
      await b.close();
    }
  });
  it("takes the parts the fields leave out from the url, and keeps the url's credentials off the writer", async () => {
    const cfg: PostgresConfig = {
      ...rest,
      url: `postgres://${user}:${encodeURIComponent(password!)}@${host}:${port}/${database}`,
      writer,
    };
    const b = await connectPostgres(cfg);
    try {
      expect(b.identity.user).toBe("nf_reader");
      expect(b.writerUser).toBe("nf_writer");
      const u = await b.transaction!(
        (tx) => tx.execute("SELECT current_user AS u", []),
        { commit: false, timeoutMs: 10_000 },
      );
      expect(u.rows).toEqual([{ u: "nf_writer" }]);
    } finally {
      await b.close();
    }
  });
  it("signs on with a url that has no credentials and fields that have them", async () => {
    const b = await connectPostgres({
      ...rest,
      url: `postgres://${host}:${port}/${database}`,
      user,
      password,
    });
    try {
      expect(b.identity.user).toBe("nf_reader");
    } finally {
      await b.close();
    }
  });
});

describe("the writer", () => {
  it("does not sign on until a transaction needs it, and then fails with SIGN_ON_FAILED", async () => {
    const b = await connectPostgres({
      ...shop,
      writer: { user: "nf_writer", password: "not-the-password" },
    });
    try {
      expect(b.card.level).toBe(3);
      expect(b.writerUser).toBe("nf_writer");
      expect((await read(b, "SELECT 1 AS one")).rows).toEqual([{ one: 1 }]);
      const e = await failure(
        b.transaction!((tx) => tx.execute("SELECT 1 AS one", []), {
          commit: false,
          timeoutMs: 10_000,
        }),
      );
      expect(e.code).toBe("SIGN_ON_FAILED");
      expect(e.message).toMatch(/nf_writer/);
      // The read path is unharmed by the failed writer.
      expect((await read(b, "SELECT 2 AS two")).rows).toEqual([{ two: 2 }]);
    } finally {
      await b.close();
    }
  });

  it("is cancelled by cancel() like the read path", async () => {
    const t = performance.now();
    const p = failure(
      a.transaction!((tx) => tx.execute("SELECT pg_sleep(5) AS slept", []), {
        commit: false,
        timeoutMs: 20_000,
      }),
    );
    await new Promise((ok) => setTimeout(ok, 300));
    await a.cancel();
    const e = await p;
    expect(e.code).toBe("TIMEOUT");
    expect(performance.now() - t).toBeLessThan(3000);
  });
});
