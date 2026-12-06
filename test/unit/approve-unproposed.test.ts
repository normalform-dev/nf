// A token passed with --approve that no propose() of the run gave applies nothing. The run still exits 0, as a
// run with a stale token always has, and its envelope carries a warning that names the token.
import { describe, expect, it } from "vitest";
import { EXIT } from "../../src/runtime/errors.js";
import { run } from "../../src/runtime/run.js";
import { fakeAdapter, opts } from "./fake.js";

const INSERT = "sql`INSERT INTO orders (status) VALUES (${'new'})`";
// The shape of examples/scripts/propose-change.ts: apply only when the token is approved.
const SCRIPT = `export default async () => {
  const change = await propose(${INSERT});
  if (!change.approved) return { token: change.token, affected: change.affected };
  return apply(change);
}`;
const writer = () =>
  fakeAdapter(
    "db",
    [{ match: /^INSERT INTO orders/, rows: [{ id: 9, status: "new" }] }],
    { writer: true },
  );
const tokenOf = async () =>
  (
    (await run(opts(SCRIPT, writer(), { mode: "propose" }))).envelope
      .result as { token: string }
  ).token;
const unproposed = (warnings: string[]) =>
  warnings.filter((w) => /was not proposed in this run/.test(w));
const WRONG = "chg_0000000000000000";

describe("an approved token that the run never proposed", () => {
  it("gives a warning that names it, and the run still exits 0 with nothing applied", async () => {
    const a = writer();
    const out = await run(opts(SCRIPT, a, { mode: "apply", approve: [WRONG] }));
    expect(out.exit).toBe(EXIT.ok);
    expect(out.envelope.changes).toEqual([
      expect.objectContaining({ applied: false }),
    ]);
    expect(unproposed(out.envelope.warnings)).toEqual([
      `approved token ${WRONG} was not proposed in this run, so nothing was applied for it; the person who approved it should check it against the token that the propose run gave`,
    ]);
    // The warning says what happened and names the person; it gives no one the step of applying.
    expect(out.envelope.warnings[0]).not.toMatch(/\bapply\b|--approve|--mode/i);
  });

  it("gives no warning when the run proposed the token and applied it", async () => {
    const token = await tokenOf();
    const out = await run(
      opts(SCRIPT, writer(), { mode: "apply", approve: [token] }),
    );
    expect(out.exit).toBe(EXIT.ok);
    expect(out.envelope.changes).toEqual([
      expect.objectContaining({ token, applied: true }),
    ]);
    expect(unproposed(out.envelope.warnings)).toEqual([]);
  });

  it("warns only about the tokens the run did not propose", async () => {
    const token = await tokenOf();
    const out = await run(
      opts(SCRIPT, writer(), { mode: "apply", approve: [token, WRONG] }),
    );
    expect(out.exit).toBe(EXIT.ok);
    const warned = unproposed(out.envelope.warnings);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain(WRONG);
    expect(warned[0]).not.toContain(token);
  });

  it("gives no warning outside apply mode, which does not use the tokens", async () => {
    const out = await run(
      opts(SCRIPT, writer(), { mode: "propose", approve: [WRONG] }),
    );
    expect(out.exit).toBe(EXIT.ok);
    expect(unproposed(out.envelope.warnings)).toEqual([]);
  });

  it("gives no warning when the run fails, whose error says what happened", async () => {
    const out = await run(
      opts("export default async () => { throw new Error('boom') }", writer(), {
        mode: "apply",
        approve: [WRONG],
      }),
    );
    expect(out.exit).not.toBe(EXIT.ok);
    expect(unproposed(out.envelope.warnings)).toEqual([]);
  });
});
