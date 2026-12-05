// A replay ends with the refusal that ended the original run, for refusals that only the original could find: a
// named tool's template parameter checked against the catalog, and a field note the original refused.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type RunOptions, run } from "../../src/runtime/run.js";
import { loadToolbox } from "../../src/toolbox/index.js";
import { fakeAdapter, opts, shopDatabase } from "./fake.js";

const tmp = mkdtempSync(join(tmpdir(), "nf-replay-refusal-"));
const shop = shopDatabase();
const dead = {
  shop: {
    connect: () => Promise.reject(new Error("a replay connects to nothing")),
  },
};
const outcome = (o: Awaited<ReturnType<typeof run>>) => ({
  exit: o.exit,
  code: o.envelope.error?.code,
  message: o.envelope.error?.message,
});

async function originalAndReplay(script: string, extra: Partial<RunOptions>) {
  const runsDir = join(tmp, "runs" + Math.random());
  const first = await run(
    opts(script, fakeAdapter("shop", [], { shop }), { runsDir, ...extra }),
  );
  const again = await run({
    ...opts(script, []),
    sources: dead,
    runsDir,
    replay: first.envelope.run.id,
    ...extra,
  });
  return { first: outcome(first), again: outcome(again) };
}

describe("a replay ends with the refusal the original run ended with", () => {
  it("of a tool's template parameter that names no table", async () => {
    const file = join(tmp, "tools.yaml");
    writeFileSync(
      file,
      `kind: source
name: shop
type: postgres
host: 127.0.0.1
port: 5432
database: shop
user: reader
password: secret
---
kind: tool
name: rows_of
type: postgres-sql
source: shop
description: Rows of a table.
statement: "SELECT * FROM {{.tbl}}"
templateParameters:
  - name: tbl
    type: string
    description: a table
`,
    );
    const toolbox = loadToolbox([file], {});
    const { first, again } = await originalAndReplay(
      "export default async () => (await tools.rows_of({ tbl: 'nosuchtable' })).length",
      { toolbox },
    );
    expect(first).toMatchObject({ exit: 2, code: "BAD_ARGS" });
    expect(again).toEqual(first);
  });

  it("of a note about a table the source does not have", async () => {
    const notesDir = join(tmp, "notes");
    const script =
      "export default async () => { const r = await sql`SELECT id FROM orders LIMIT 1`; await notes.propose({ table: 'nosuchtable', text: 'x', evidence: [r.ref] }); }";
    const { first, again } = await originalAndReplay(script, { notesDir });
    expect(first).toMatchObject({ exit: 2, code: "BAD_ARGS" });
    expect(again).toEqual(first);
  });

  it("of a note proposed by a run with no notes folder", async () => {
    const script =
      "export default async () => { const r = await sql`SELECT id FROM orders LIMIT 1`; await notes.propose({ table: 'orders', text: 'x', evidence: [r.ref] }); }";
    const { first, again } = await originalAndReplay(script, {});
    expect(first).toMatchObject({ exit: 4, code: "REFUSED" });
    expect(again).toEqual(first);
  });
});
