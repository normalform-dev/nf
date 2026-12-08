import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Source } from "../../src/config.js";
import { type Connection, DbError } from "../../src/drivers.js";
import { loggedQuery, logPath } from "../../src/log.js";

const source = (): Source => ({
  name: "s",
  driver: "postgres",
  readOnly: true,
  dir: join(mkdtempSync(join(tmpdir(), "nf-")), ".nf", "s"),
  conn: {},
});

// A connection that returns two batches of rows, or fails, without a database.
const fake = (fail?: Error): Connection => ({
  async query() {
    if (fail) throw fail;
    return {
      columns: ["id", "name"],
      affected: () => null,
      batches: (async function* () {
        yield [[1, "secret-a"]];
        yield [[2, "secret-b"]];
      })(),
    };
  },
  close: async () => {},
});

const records = (src: Source) =>
  readFileSync(logPath(src), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));

describe("query log", () => {
  it("records the statement, columns and row count once the rows are read, and never a value", async () => {
    const src = source();
    const res = await loggedQuery(fake(), src, "select * from t where x = $1", [
      "param-secret",
    ]);
    for await (const _ of res.batches);
    expect(readFileSync(logPath(src), "utf8")).not.toMatch(/secret/);
    expect(records(src)[0]).toMatchObject({
      sql: "select * from t where x = $1",
      ok: true,
      columns: ["id", "name"],
      rows: 2,
    });
    expect(readFileSync(join(src.dir, "..", ".gitignore"), "utf8")).toBe("*\n");
  });

  it("records a failure with its SQLSTATE and message", async () => {
    const src = source();
    await expect(
      loggedQuery(fake(new DbError("boom", "42703")), src, "select x", []),
    ).rejects.toThrow("boom");
    expect(records(src)[0]).toMatchObject({
      ok: false,
      sqlstate: "42703",
      error: "boom",
      rows: 0,
    });
  });

  it("keeps no message for a data error, which can quote a parameter value", async () => {
    const src = source();
    await expect(
      loggedQuery(
        fake(
          new DbError(
            'invalid input syntax for type integer: "param-secret"',
            "22P02",
          ),
        ),
        src,
        "select * from t where id = $1",
        ["param-secret"],
      ),
    ).rejects.toThrow();
    expect(readFileSync(logPath(src), "utf8")).not.toMatch(/secret/);
    expect(records(src)[0]).toMatchObject({ ok: false, sqlstate: "22P02" });
  });
});
