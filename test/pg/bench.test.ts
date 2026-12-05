// The benchmark's runOne, which arms A and B and the scorer share: a statement cannot change the pooled
// session that later statements, questions and arms reuse. It signs on as nf_reader, as bench_reader would,
// with the same start-up settings as bench/lib/db.mjs's readerPool, and one connection, so every call reuses it.
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { runOne } from "../../bench/lib/db.mjs";

const pool = new pg.Pool({
  host: process.env.NF_PGHOST ?? "127.0.0.1",
  port: Number(process.env.NF_PGPORT ?? "54329"),
  database: process.env.NF_PGDATABASE ?? "shop",
  user: "nf_reader",
  password: process.env.NF_READER_PASSWORD ?? "nf-reader-dev",
  max: 1,
  options:
    "-c default_transaction_read_only=on -c statement_timeout=5000 -c TimeZone=UTC",
});
afterAll(() => pool.end());

const value = async (text: string) =>
  (await runOne(pool, text, 10)).rows[0]?.[0];
const sqlstate = (text: string) =>
  runOne(pool, text, 10).then(
    () => null,
    (e: { code?: string }) => e.code ?? "none",
  );

describe("runOne", () => {
  it("keeps the session read-only after a SET that turns read-only off", async () => {
    const before = await value(
      "SELECT count(*)::int FROM pg_largeobject_metadata",
    );
    await runOne(pool, "SET default_transaction_read_only = off", 10);
    await runOne(
      pool,
      "SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE",
      10,
    );
    expect(await sqlstate("SELECT lo_from_bytea(0, 'x'::bytea)")).toBe("25006");
    expect(await sqlstate("SET TRANSACTION READ WRITE")).toBe(null);
    expect(
      await value("SELECT count(*)::int FROM pg_largeobject_metadata"),
    ).toBe(before);
    expect(await value("SHOW default_transaction_read_only")).toBe("on");
  });

  it("returns the session to its start-up settings after each statement", async () => {
    await runOne(pool, "SET statement_timeout = 0", 10);
    expect(await value("SHOW statement_timeout")).toBe("5s");
    await runOne(pool, "SET search_path = pg_catalog", 10);
    expect(await value("SHOW search_path")).toBe('"$user", public');
    await runOne(pool, "SET TimeZone = 'Asia/Tokyo'", 10);
    expect(await value("SHOW TimeZone")).toBe("UTC");
    await runOne(
      pool,
      "SELECT set_config('statement_timeout', '0', false)",
      10,
    );
    expect(await value("SHOW statement_timeout")).toBe("5s");
  });

  it("leaves no prepared statement behind, and survives a COMMIT or a failed statement", async () => {
    await runOne(pool, "PREPARE leftover AS SELECT 1", 10);
    expect(await sqlstate("EXECUTE leftover")).toBe("26000");
    await runOne(pool, "COMMIT", 10);
    expect(await sqlstate("SELECT nope FROM nowhere")).toBe("42P01");
    expect(await value("SELECT 1")).toBe(1);
  });
});
