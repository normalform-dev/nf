// Trace tags on a real PostgreSQL: the comment reaches the server, where pg_stat_activity shows it as part of the
// statement, and the evidence of a run is the same with tags on and off.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { connectPostgres, type PostgresConfig } from "../../src/adapters/postgres/index.js";
import { loadConfig, resolveSource } from "../../src/cli/config.js";
import { type EvidenceEntry, run, type RunOptions } from "../../src/runtime/run.js";

const root = new URL("../../", import.meta.url).pathname;
const shop = resolveSource(loadConfig(join(root, "examples", "nf.yaml")), "shop");
const reader: PostgresConfig = { ...shop, writer: undefined };

const go = (script: string, extra: Partial<RunOptions> = {}) =>
  run({ script, sources: { shop: { connect: () => connectPostgres(reader) } }, runsDir: null, progress: () => {}, ...extra });
/** The evidence without the fields that change from run to run. */
const stable = (ev: EvidenceEntry[]) => ev.map(({ elapsed_ms: _e, ran_at: _r, ...rest }) => rest);

describe("trace tags", () => {
  it("reach the server: the session's own statement, as pg_stat_activity shows it, ends with the run's comment", async () => {
    const script = `export const meta = { name: "own-query", description: "the statement as the server sees it" };
export default async function () {
  await sql\`SELECT 1 AS warm\`;
  const [row] = await sql\`SELECT query FROM pg_stat_activity WHERE pid = pg_backend_pid()\`;
  return row.query;
}`;
    const on = await go(script, { traceTags: true });
    expect(on.envelope.ok, JSON.stringify(on.envelope.error)).toBe(true);
    expect(on.envelope.result).toBe(`SELECT query FROM pg_stat_activity WHERE pid = pg_backend_pid()\n/*nf_run='${on.envelope.run.id}',nf_ref='q2'*/`);
    expect(on.envelope.evidence[1]!.statement).toBe("SELECT query FROM pg_stat_activity WHERE pid = pg_backend_pid()");
    const off = await go(script);
    expect(off.envelope.result).toBe("SELECT query FROM pg_stat_activity WHERE pid = pg_backend_pid()");
  });

  it("leave the evidence and the result of the revenue question as they are without tags", async () => {
    const script = readFileSync(join(root, "examples", "scripts", "revenue.ts"), "utf8");
    const off = await go(script, { args: { year: 2025 }, budget: { estimatedRows: 1_000_000 } });
    const on = await go(script, { args: { year: 2025 }, budget: { estimatedRows: 1_000_000 }, traceTags: true });
    expect(on.envelope.ok, JSON.stringify(on.envelope.error)).toBe(true);
    expect((on.envelope.result as { byRegion: Record<string, string> }).byRegion.Central).toBe("1463915.10");
    expect(on.envelope.result).toEqual(off.envelope.result);
    expect(stable(on.envelope.evidence)).toEqual(stable(off.envelope.evidence));
    expect(JSON.stringify(on.envelope)).not.toContain("nf_run");
  });

  it("keep a statement with a trailing semicolon and a trailing line comment one valid statement", async () => {
    const script = `export const meta = { name: "endings", description: "statements that end in a semicolon or a comment" };
export default async function () {
  const a = await sql\`SELECT 1 AS n;\`;
  const b = await sql\`SELECT 2 AS n -- the end\`;
  return [a[0].n, b[0].n];
}`;
    const out = await go(script, { traceTags: true });
    expect(out.envelope.ok, JSON.stringify(out.envelope.error)).toBe(true);
    expect(out.envelope.result).toEqual([1, 2]);
  });
});
