import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "../../src/runtime/run.js";
import { fakeAdapter, opts, shopDatabase } from "./fake.js";

describe("catalog.profile answered from the journal", () => {
  it("gives the elapsedMs of the run that journaled it, as catalog.sample does, on --replay and --resume", async () => {
    const runsDir = mkdtempSync(join(tmpdir(), "nf-profile-elapsed-"));
    const script =
      "export default async () => { const s = await catalog.sample('orders', 2); const p = await catalog.profile('orders'); return { sample: s.elapsedMs, profile: p.elapsedMs, cached: p.cached }; }";
    const shop = shopDatabase();
    const shopSource = () => fakeAdapter("shop", [], { shop });
    const first = await run(opts(script, shopSource(), { runsDir }));
    expect(first.exit).toBe(0);
    const a = first.envelope.result as {
      sample: number;
      profile: number;
      cached: boolean;
    };
    expect(a.cached).toBe(false);

    const dead = {
      shop: {
        connect: () => Promise.reject(new Error("no database on replay")),
      },
    };
    const replay = await run({
      ...opts(script, []),
      sources: dead,
      runsDir,
      replay: first.envelope.run.id,
    });
    expect(replay.exit).toBe(0);
    expect(replay.envelope.result).toEqual({ ...a, cached: true });

    const resume = await run(
      opts(script, shopSource(), { runsDir, resume: first.envelope.run.id }),
    );
    expect(resume.exit).toBe(0);
    expect(resume.envelope.result).toEqual({ ...a, cached: true });
    // The resumed run journals the profile's time again, so that it can itself be replayed.
    const again = await run({
      ...opts(script, []),
      sources: dead,
      runsDir,
      replay: resume.envelope.run.id,
    });
    expect(again.envelope.result).toEqual({ ...a, cached: true });
  });
});
