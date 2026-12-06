// Change tokens and budgets against a real server. This file does not reseed: each test reads the rows it
// changes through the admin connection first and puts them back in a finally block. It changes only
// orders.status of a few rows near the end of the table, which no other test reads.
//   NF_PGHOST, NF_PGPORT    default 127.0.0.1:54329
//   NF_ADMIN_URL            the admin connection
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectPostgres } from "../../src/adapters/postgres/index.js";
import { loadConfig, resolveSource } from "../../src/cli/config.js";
import { EXIT } from "../../src/runtime/errors.js";
import { type RunOptions, run } from "../../src/runtime/run.js";

const root = new URL("../../", import.meta.url).pathname;
const adminUrl =
  process.env.NF_ADMIN_URL ??
  `postgres://postgres:nf-admin-dev@${process.env.NF_PGHOST ?? "127.0.0.1"}:${process.env.NF_PGPORT ?? "54329"}/${process.env.NF_PGDATABASE ?? "shop"}`;
const shop = resolveSource(
  loadConfig(join(root, "examples", "nf.yaml")),
  "shop",
);
const validate = new Ajv2020({ strict: false }).compile(
  JSON.parse(readFileSync(join(root, "spec", "envelope.schema.json"), "utf8")),
);
const admin = new pg.Client({ connectionString: adminUrl });
const META = `export const meta = { name: "pg-changes", description: "change tokens against a real server" };\n`;

async function go(text: string, extra: Partial<RunOptions> = {}) {
  const out = await run({
    script: META + text,
    sources: { shop: { connect: () => connectPostgres(shop) } },
    runsDir: null,
    progress: () => {},
    ...extra,
  });
  expect(validate(out.envelope), JSON.stringify(validate.errors)).toBe(true);
  return out;
}

const statusOf = async (id: number) =>
  (await admin.query("SELECT status FROM orders WHERE id = $1", [id])).rows[0]
    .status as string;
/** Run `fn` with the row's status as it is now, and put that status back afterwards. */
async function keeping(id: number, fn: (original: string) => Promise<void>) {
  const original = await statusOf(id);
  try {
    await fn(original);
  } finally {
    await admin.query("UPDATE orders SET status = $1 WHERE id = $2", [
      original,
      id,
    ]);
  }
}
/** A status other than the ones given. */
const other = (...not: string[]) =>
  ["open", "shipped", "returned"].find((s) => !not.includes(s))!;

beforeAll(async () => {
  await admin.connect();
});
afterAll(async () => {
  await admin.end();
});

describe("change tokens", () => {
  it("refuses a statement that has its own RETURNING clause, and changes nothing", async () => {
    await keeping(19991, async (original) => {
      const { exit, envelope } = await go(
        `export default async () => propose(sql\`UPDATE orders SET status = \${${JSON.stringify(other(original))}} WHERE id = \${19991} RETURNING id\`)`,
        { mode: "propose" },
      );
      expect(exit).toBe(EXIT.refused);
      expect(envelope.error?.code).toBe("REFUSED");
      expect(envelope.error?.message).toMatch(/RETURNING/);
      expect(await statusOf(19991)).toBe(original);
    });
  });

  it("rolls back an approved UPDATE whose rows another session changed after it was proposed", async () => {
    await keeping(19992, async (original) => {
      // The UPDATE sets a constant, so the rows it leaves are the same whatever they held before.
      const target = other(original);
      const meddled = other(original, target);
      const update = `sql\`UPDATE orders SET status = \${${JSON.stringify(target)}} WHERE id = \${19992}\``;
      const first = await go(
        `export default async () => (await propose(${update})).token`,
        { mode: "propose" },
      );
      expect(first.exit).toBe(EXIT.ok);
      expect(first.envelope.sources[0]!.writer).toEqual({ user: "nf_writer" });
      const token = first.envelope.result as string;
      // The run proposes, waits on the database, then applies. Another session changes the row while it waits.
      const running = go(
        `export default async () => { const c = await propose(${update}); await sql\`SELECT pg_sleep(1.5)\`; return apply(c); }`,
        { mode: "apply", approve: [token] },
      );
      await new Promise((r) => setTimeout(r, 700));
      await admin.query("UPDATE orders SET status = $1 WHERE id = 19992", [
        meddled,
      ]);
      const { exit, envelope } = await running;
      expect(exit).toBe(EXIT.approval);
      expect(envelope.error?.code).toBe("CHANGE_DRIFTED");
      expect(await statusOf(19992)).toBe(meddled);
    });
  }, 20_000);

  it("does not apply an UPDATE that sets a constant twice across runs", async () => {
    await keeping(19993, async (original) => {
      const target = other(original);
      const script = `export default async () => { const c = await propose(sql\`UPDATE orders SET status = \${${JSON.stringify(target)}} WHERE id = \${19993}\`); return apply(c); }`;
      const proposed = await go(script, { mode: "apply" });
      expect(proposed.exit).toBe(EXIT.approval);
      const token = proposed.envelope.changes[0]!.token;
      const applied = await go(script, { mode: "apply", approve: [token] });
      expect(applied.exit).toBe(EXIT.ok);
      expect(await statusOf(19993)).toBe(target);
      // The rows before the change now hold the target, so the same statement has a new token.
      const again = await go(script, { mode: "apply", approve: [token] });
      expect(again.exit).toBe(EXIT.approval);
      expect(again.envelope.error?.code).toBe("APPROVAL_REQUIRED");
      expect(again.envelope.changes[0]!.token).not.toBe(token);
    });
  });

  it("warns about an approved token the run never proposed, exits 0 and changes nothing", async () => {
    await keeping(19994, async (original) => {
      const target = other(original);
      // The shape of examples/scripts/propose-change.ts: apply only when the token is approved.
      const script = `export default async () => { const c = await propose(sql\`UPDATE orders SET status = \${${JSON.stringify(target)}} WHERE id = \${19994}\`); if (!c.approved) return c.token; return apply(c); }`;
      const mistyped = "chg_0000000000000000";
      const { exit, envelope } = await go(script, {
        mode: "apply",
        approve: [mistyped],
      });
      expect(exit).toBe(EXIT.ok);
      expect(envelope.changes).toEqual([
        expect.objectContaining({ applied: false }),
      ]);
      expect(envelope.warnings).toContain(
        `approved token ${mistyped} was not proposed in this run, so nothing was applied for it; the person who approved it should check it against the token that the propose run gave`,
      );
      expect(await statusOf(19994)).toBe(original);
    });
  });
});

describe("budgets under parallel calls", () => {
  it("does not read more rows than the row budget", async () => {
    const { exit, envelope } = await go(
      "export default async () => parallel([1, 2, 3].map(() => () => sql`SELECT id FROM orders ORDER BY id LIMIT 8`))",
      { budget: { rows: 10 } },
    );
    expect(exit).toBe(EXIT.budget);
    expect(envelope.error?.code).toBe("BUDGET_EXCEEDED");
    expect(envelope.budget.rows.spent).toBeLessThanOrEqual(10);
  });

  it("does not send more statements than the statement budget while estimates are pending", async () => {
    const { exit, envelope } = await go(
      "export default async () => parallel([1, 2, 3, 4, 5].map((n) => () => sql`SELECT id FROM orders WHERE id = ${n}`))",
      { budget: { statements: 2, estimatedRows: 1_000_000 } },
    );
    expect(exit).toBe(EXIT.budget);
    expect(envelope.error?.code).toBe("BUDGET_EXCEEDED");
    expect(envelope.budget.statements.spent).toBeLessThanOrEqual(2);
  });
});
