// The PostgreSQL adapter and arrays whose elements are not separated by commas. PostgreSQL writes box[] with
// ";" between elements, so the adapter keeps such an array as PostgreSQL's own text rather than splitting it at
// commas. Every statement here is a SELECT of literals, so it needs no seed data and changes nothing.
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Adapter } from "../../spec/adapter.js";
import { connectPostgres } from "../../src/adapters/postgres/index.js";
import { loadConfig, resolveSource } from "../../src/cli/config.js";

const root = new URL("../../", import.meta.url).pathname;
const shop = resolveSource(
  loadConfig(join(root, "examples", "nf.yaml")),
  "shop",
);

let a: Adapter;
beforeAll(async () => {
  a = await connectPostgres(shop);
});
afterAll(async () => {
  await a?.close();
});

describe("arrays with a delimiter other than a comma", () => {
  const text = `SELECT ARRAY[box '((1,1),(0,0))', box '((3,3),(2,2))'] AS boxes,
    ARRAY[ARRAY[box '((1,1),(0,0))'], ARRAY[NULL::box]] AS grid, NULL::box[] AS none, ARRAY[1, 2] AS ints`;

  it("keeps a box[] as PostgreSQL's array text with type unknown, on the read path", async () => {
    const r = await a.execute(text, [], { maxRows: 10, timeoutMs: 10_000 });
    expect(r.rows).toEqual([
      {
        boxes: "{(1,1),(0,0);(3,3),(2,2)}",
        grid: "{{(1,1),(0,0)};{NULL}}",
        none: null,
        ints: [1, 2],
      },
    ]);
    expect(r.columns.map((c) => c.type)).toEqual([
      "unknown",
      "unknown",
      "unknown",
      "unknown",
    ]);
  });

  it("does the same on the writer path", async () => {
    const r = await a.transaction!((tx) => tx.execute(text, []), {
      commit: false,
      timeoutMs: 10_000,
    });
    expect(r.rows[0]).toEqual({
      boxes: "{(1,1),(0,0);(3,3),(2,2)}",
      grid: "{{(1,1),(0,0)};{NULL}}",
      none: null,
      ints: [1, 2],
    });
  });

  it("says so in the card's notes", () => {
    expect(
      a.card.notes?.some((n) => n.includes("box") && n.includes("array text")),
    ).toBe(true);
  });
});
