// A script reads the statements and rows meters through `budget`. A call the journal answers on --replay or --resume
// spends nothing, but the script must read the meters as the original run did, or a script that adapts to its
// budget makes other calls than the run it repeats.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type RunOptions, run } from "../../src/runtime/run.js";
import { fakeAdapter, opts, shopDatabase } from "./fake.js";

const shop = shopDatabase();
const dead = {
  shop: {
    connect: () => Promise.reject(new Error("a replay connects to nothing")),
  },
};

async function threeWays(script: string, extra: Partial<RunOptions> = {}) {
  const runsDir = mkdtempSync(join(tmpdir(), "nf-budget-replay-"));
  const first = await run(
    opts(script, fakeAdapter("shop", [], { shop }), { runsDir, ...extra }),
  );
  expect(first.exit, JSON.stringify(first.envelope.error)).toBe(0);
  const replay = await run({
    ...opts(script, []),
    sources: dead,
    runsDir,
    replay: first.envelope.run.id,
    ...extra,
  });
  const resume = await run(
    opts(script, fakeAdapter("shop", [], { shop }), {
      runsDir,
      resume: first.envelope.run.id,
      ...extra,
    }),
  );
  // A resumed run journals the costs it took from the earlier run, so a replay of it reads the same meters too.
  const replayOfResume = await run({
    ...opts(script, []),
    sources: dead,
    runsDir,
    replay: resume.envelope.run.id,
    ...extra,
  });
  return { first, replay, resume, replayOfResume };
}

describe("the script's budget meters on --replay and --resume", () => {
  it("read the same as in the run they repeat", async () => {
    const script = `export default async () => {
      const seen = [];
      seen.push([budget.statements.spent(), budget.rows.spent()]);
      await sql\`SELECT id FROM orders ORDER BY id LIMIT 2\`;
      seen.push([budget.statements.spent(), budget.rows.spent()]);
      await catalog.sample("orders", 3);
      seen.push([budget.statements.spent(), budget.rows.spent()]);
      await catalog.profile("regions");
      seen.push([budget.statements.spent(), budget.rows.spent()]);
      await local.table("t", sql\`SELECT id FROM regions\`);
      await local.table("u", [{ a: 1 }, { a: 2 }]);
      seen.push([budget.statements.spent(), budget.rows.spent()]);
      await local.sql\`SELECT count(*) AS n FROM t\`;
      seen.push([budget.statements.spent(), budget.rows.spent(), budget.statements.remaining(), budget.rows.remaining()]);
      return seen;
    }`;
    const { first, replay, resume, replayOfResume } = await threeWays(script);
    const want = first.envelope.result as number[][];
    expect(want[1]).toEqual([1, 2]);
    for (const again of [replay, resume, replayOfResume]) {
      expect(again.exit, JSON.stringify(again.envelope.error)).toBe(0);
      expect(again.envelope.result).toEqual(want);
    }
    // The run's own meters still count only what it spent: a replay spends nothing.
    expect(replay.envelope.budget.statements.spent).toBe(0);
  });

  it("let a script that pages on its budget make the same calls", async () => {
    const script = `export default async () => {
      const seen = [];
      let page = 0;
      while (budget.statements.remaining() > 197) {
        const r = await sql\`SELECT id FROM orders ORDER BY id LIMIT 2 OFFSET \${page * 2}\`;
        seen.push(...r.map((x) => Number(x.id)));
        page++;
      }
      return seen;
    }`;
    const { first, replay, resume } = await threeWays(script);
    expect(first.envelope.result).toEqual([1, 2, 3, 4, 5, 6]);
    expect(first.envelope.evidence).toHaveLength(3);
    for (const again of [replay, resume]) {
      expect(again.exit, JSON.stringify(again.envelope.error)).toBe(0);
      expect(again.envelope.result).toEqual([1, 2, 3, 4, 5, 6]);
      expect(again.envelope.evidence).toHaveLength(3);
    }
  });

  it("read the same after an awaited pipeline or parallel, where no call is in flight", async () => {
    // Inside a pipeline stage the readings can differ: the journal answers every pending call at once, while the
    // original counted each call when its rows arrived. docs/reference.md promises equal readings only here.
    const script = `export default async () => {
      const lengths = await pipeline([1, 2, 3, 4, 5], (i) => sql\`SELECT id FROM orders ORDER BY id LIMIT \${i}\`, async (r) => r.length);
      const a = [budget.statements.spent(), budget.rows.spent()];
      await parallel([() => sql\`SELECT id FROM regions\`, () => sql\`SELECT id FROM orders ORDER BY id LIMIT 2\`]);
      return [lengths, a, [budget.statements.spent(), budget.rows.spent()]];
    }`;
    const { first, replay, resume, replayOfResume } = await threeWays(script);
    expect(first.envelope.result).toEqual([
      [1, 2, 3, 4, 5],
      [5, 15],
      [7, 22],
    ]);
    for (const again of [replay, resume, replayOfResume]) {
      expect(again.exit, JSON.stringify(again.envelope.error)).toBe(0);
      expect(again.envelope.result).toEqual(first.envelope.result);
    }
  });

  it("count a proposed change and a note as the original did", async () => {
    const script = `export default async () => {
      const r = await sql\`SELECT id FROM orders ORDER BY id LIMIT 1\`;
      await notes.propose({ table: "orders", text: "ids start at 1", evidence: [r.ref] });
      const a = budget.statements.spent();
      await propose(sql\`DELETE FROM order_lines WHERE id = 1\`);
      return [a, budget.statements.spent(), budget.rows.spent()];
    }`;
    const runsDir = mkdtempSync(join(tmpdir(), "nf-budget-replay-"));
    const extra = {
      runsDir,
      mode: "propose" as const,
      notesDir: join(runsDir, "notes"),
    };
    const first = await run(
      opts(script, fakeAdapter("shop", [], { shop, writer: true }), extra),
    );
    expect(first.exit, JSON.stringify(first.envelope.error)).toBe(0);
    expect(first.envelope.result).toEqual([2, 3, 1]);
    const replay = await run({
      ...opts(script, []),
      sources: dead,
      ...extra,
      replay: first.envelope.run.id,
    });
    expect(replay.envelope.result).toEqual(first.envelope.result);
  });
});
