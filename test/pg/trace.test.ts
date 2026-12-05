// Trace tags on a real PostgreSQL: the comment reaches the server, where pg_stat_activity shows it as part of the
// statement, and the evidence of a run is the same with tags on and off. The command line switches them on with
// --sql-commenter or traceTags: true in nf.yaml.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  connectPostgres,
  type PostgresConfig,
} from "../../src/adapters/postgres/index.js";
import { loadConfig, resolveSource } from "../../src/cli/config.js";
import {
  type EvidenceEntry,
  type RunOptions,
  run,
} from "../../src/runtime/run.js";

const root = new URL("../../", import.meta.url).pathname;
const shop = resolveSource(
  loadConfig(join(root, "examples", "nf.yaml")),
  "shop",
);
const reader: PostgresConfig = { ...shop, writer: undefined };

const go = (script: string, extra: Partial<RunOptions> = {}) =>
  run({
    script,
    sources: { shop: { connect: () => connectPostgres(reader) } },
    runsDir: null,
    progress: () => {},
    ...extra,
  });
/** The evidence without the fields that change from run to run; an autoanalyze between two runs can change an estimate. */
const stable = (ev: EvidenceEntry[]) =>
  ev.map(({ elapsed_ms: _e, ran_at: _r, estimated_rows: _n, ...rest }) => rest);
const OWN_QUERY = `export const meta = { name: "own-query", description: "the statement as the server sees it" };
export default async function () {
  await sql\`SELECT 1 AS warm\`;
  const [row] = await sql\`SELECT query FROM pg_stat_activity WHERE pid = pg_backend_pid()\`;
  return row.query;
}`;

describe("trace tags", () => {
  it("reach the server: the session's own statement, as pg_stat_activity shows it, ends with the run's comment", async () => {
    const script = OWN_QUERY;
    const on = await go(script, { traceTags: true });
    expect(on.envelope.ok, JSON.stringify(on.envelope.error)).toBe(true);
    expect(on.envelope.result).toBe(
      `SELECT query FROM pg_stat_activity WHERE pid = pg_backend_pid()\n/*nf_run='${on.envelope.run.id}',nf_ref='q2'*/`,
    );
    expect(on.envelope.evidence[1]!.statement).toBe(
      "SELECT query FROM pg_stat_activity WHERE pid = pg_backend_pid()",
    );
    const off = await go(script);
    expect(off.envelope.result).toBe(
      "SELECT query FROM pg_stat_activity WHERE pid = pg_backend_pid()",
    );
  });

  it("leave the evidence and the result of the revenue question as they are without tags", async () => {
    const script = readFileSync(
      join(root, "examples", "scripts", "revenue.ts"),
      "utf8",
    );
    const off = await go(script, {
      args: { year: 2025 },
      budget: { estimatedRows: 1_000_000 },
    });
    const on = await go(script, {
      args: { year: 2025 },
      budget: { estimatedRows: 1_000_000 },
      traceTags: true,
    });
    expect(on.envelope.ok, JSON.stringify(on.envelope.error)).toBe(true);
    expect(
      (on.envelope.result as { byRegion: Record<string, string> }).byRegion
        .Central,
    ).toBe("1463915.10");
    expect(on.envelope.result).toEqual(off.envelope.result);
    expect(stable(on.envelope.evidence)).toEqual(stable(off.envelope.evidence));
    expect(JSON.stringify(on.envelope)).not.toContain("nf_run");
  });

  it("are switched on by --sql-commenter and by traceTags: true in nf.yaml, and are off otherwise", () => {
    const tmp = mkdtempSync(join(tmpdir(), "nf-trace-"));
    try {
      const example = readFileSync(
        join(root, "examples", "nf.yaml"),
        "utf8",
      ).replace(/^runsDir:.*$/m, "");
      const script = join(tmp, "own.ts");
      writeFileSync(script, OWN_QUERY);
      const nf = (config: string, extra: string[] = []) => {
        writeFileSync(join(tmp, "nf.yaml"), config);
        const env = { ...process.env };
        delete env.NF_CONFIG;
        const r = spawnSync(
          process.execPath,
          [
            join(root, "dist", "src", "cli", "main.js"),
            "run",
            script,
            "--no-journal",
            "--quiet",
            ...extra,
          ],
          { cwd: tmp, encoding: "utf8", env },
        );
        return JSON.parse(r.stdout) as {
          ok: boolean;
          result?: string;
          run?: { id: string };
          error?: { code: string };
        };
      };
      const off = nf(example);
      expect(off).toMatchObject({
        ok: true,
        result:
          "SELECT query FROM pg_stat_activity WHERE pid = pg_backend_pid()",
      });
      const flag = nf(example, ["--sql-commenter"]);
      expect(flag.result).toBe(
        `SELECT query FROM pg_stat_activity WHERE pid = pg_backend_pid()\n/*nf_run='${flag.run!.id}',nf_ref='q2'*/`,
      );
      const config = nf(`${example}\ntraceTags: true\n`);
      expect(config.result).toBe(
        `SELECT query FROM pg_stat_activity WHERE pid = pg_backend_pid()\n/*nf_run='${config.run!.id}',nf_ref='q2'*/`,
      );
      expect(nf(`${example}\ntraceTags: "yes"\n`)).toMatchObject({
        ok: false,
        error: { code: "BAD_CONFIG" },
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("leave the evidence of statements the engine rejects as it is without tags", async () => {
    const script = `export const meta = { name: "rejected", description: "statements PostgreSQL refuses" };
export default async function () {
  const statements = [
    () => sql\`SELECT 'x AS n\`, () => sql\`SELECT 1 AS n /* open\`, () => sql\`SELECT $$x AS n\`,
    () => sql\`SELECT 1 AS n FROM\`, () => sql\`SELECT 1 AS n FROM;\`, () => sql\`SELECT 1 AS n FROM  ;  \\n\`,
    () => sql\`
      SELECT 1 AS n
      FROM
    \`,
    () => sql\`SELECT nope FROM regions\`,
    () => sql\`SELECT nope FROM regions\`.describe(), () => sql\`SELECT 1 AS n FROM\`.describe(),
    () => sql\`SELECT nope FROM regions\`.explain(), () => sql\`SELECT 1 AS n FROM\`.explain(),
  ];
  const out = [];
  for (const q of statements) {
    try { await q(); out.push(null); } catch (e) { out.push(e.code); }
  }
  return out;
}`;
    // The estimate's EXPLAIN runs before each sql call, so a failing statement fails there first; the second pair of
    // runs sends the statements themselves.
    for (const budget of [{ estimatedRows: 1_000_000 }, {}]) {
      const off = await go(script, { budget });
      const on = await go(script, { budget, traceTags: true });
      expect(off.envelope.ok, JSON.stringify(off.envelope.error)).toBe(true);
      expect(off.envelope.result).toEqual([
        ...Array(7).fill("SYNTAX"),
        "UNKNOWN_COLUMN",
        "UNKNOWN_COLUMN",
        "SYNTAX",
        "UNKNOWN_COLUMN",
        "SYNTAX",
      ]);
      expect(on.envelope.result).toEqual(off.envelope.result);
      expect(off.envelope.evidence[0]!.error!.message).toMatch(
        /unterminated quoted string/,
      );
      expect(on.envelope.evidence.map((e) => e.error)).toEqual(
        off.envelope.evidence.map((e) => e.error),
      );
      expect(JSON.stringify(on.envelope)).not.toMatch(/nf_run=|nf_ref=/);
    }
  });

  it("leave the evidence of a write the engine rejects as it is without tags", async () => {
    const script = `export const meta = { name: "rejected-write", description: "a write PostgreSQL refuses" };
export default async function () {
  try { await propose(sql\`UPDATE orders SET nope = 1 WHERE id = 7\`); } catch (e) { return e.code; }
}`;
    const write = (traceTags: boolean) =>
      run({
        script,
        mode: "propose",
        sources: { shop: { connect: () => connectPostgres(shop) } },
        runsDir: null,
        progress: () => {},
        traceTags,
      });
    const off = await write(false);
    const on = await write(true);
    expect(off.envelope.result).toBe("UNKNOWN_COLUMN");
    expect(on.envelope.result).toBe("UNKNOWN_COLUMN");
    expect(on.envelope.evidence.map((e) => e.error)).toEqual(
      off.envelope.evidence.map((e) => e.error),
    );
    expect(JSON.stringify(on.envelope)).not.toMatch(/nf_run=|nf_ref=/);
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
