// A proposed DELETE returns whole rows in its before sample. On a source with restricted columns those rows must
// leave the host with the restricted values as tokens, however the statement names the table it writes: by its
// name, as U&"..." with Unicode escapes, through an updatable view, or on a table whose rule replaces the DELETE
// with one on the restricted table. The test searches the envelope and every file of the run folder for the raw values.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectPostgres } from "../../src/adapters/postgres/index.js";
import { loadConfig, resolveSource } from "../../src/cli/config.js";
import { EXIT } from "../../src/runtime/errors.js";
import { TOKEN } from "../../src/runtime/restricted.js";
import { run } from "../../src/runtime/run.js";
// @ts-expect-error: a plain JavaScript module without types
import { seed } from "../../examples/seed.mjs";

const root = new URL("../../", import.meta.url).pathname;
const adminUrl =
  process.env.NF_ADMIN_URL ??
  `postgres://postgres:nf-admin-dev@${process.env.NF_PGHOST ?? "127.0.0.1"}:${process.env.NF_PGPORT ?? "54329"}/${process.env.NF_PGDATABASE ?? "shop"}`;
const shop = resolveSource(
  loadConfig(join(root, "examples", "nf.yaml")),
  "shop",
);
const admin = new pg.Client({ connectionString: adminUrl });
const tmp = mkdtempSync(join(tmpdir(), "nf-before-sample-"));
const META = `export const meta = { name: "probe", description: "proposes a delete of three order lines" };\n`;
let raw: string[] = [];

async function attempt(text: string) {
  const runsDir = join(tmp, "runs" + Math.random());
  const out = await run({
    script: META + text,
    sources: {
      shop: {
        connect: () => connectPostgres(shop),
        restricted: ["public.order_lines.sku"],
      },
    },
    runsDir,
    tokenKeyFile: join(tmp, ".nf", "token.key"),
    progress: () => {},
    mode: "propose",
  });
  const files = readdirSync(runsDir, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) => readFileSync(join(d.parentPath, d.name), "utf8"))
    .join("\n");
  const env = JSON.stringify(out.envelope);
  return {
    out,
    envLeaks: raw.filter((v) => env.includes(v)),
    fileLeaks: raw.filter((v) => files.includes(v)),
  };
}
type Change = {
  table: string;
  sample: { before: Record<string, unknown>[]; after: unknown[] };
};

beforeAll(async () => {
  await admin.connect();
  await admin.query("DROP VIEW IF EXISTS ol_view");
  await admin.query("DROP TABLE IF EXISTS ol_decoy");
  await seed(adminUrl);
  // nf_writer gets DELETE on the view through the default privileges that scripts/test-db.mjs and examples/db/roles.sql set.
  await admin.query("CREATE VIEW ol_view AS SELECT id, sku FROM order_lines");
  await admin.query("GRANT SELECT, DELETE ON ol_view TO nf_writer");
  // A DELETE from ol_decoy, which holds no restricted column, deletes order lines instead and returns their skus
  // under ol_decoy's column names, which the row description still gives as ol_decoy's columns.
  await admin.query(
    "CREATE TABLE ol_decoy (id int PRIMARY KEY, note varchar(12))",
  );
  await admin.query(
    "INSERT INTO ol_decoy SELECT g, 'd' || g FROM generate_series(1, 3) g",
  );
  await admin.query(
    "CREATE RULE ol_decoy_delete AS ON DELETE TO ol_decoy DO INSTEAD DELETE FROM order_lines WHERE order_lines.id = old.id RETURNING order_lines.id, order_lines.sku",
  );
  raw = (
    await admin.query("SELECT sku FROM order_lines WHERE id <= 3 ORDER BY id")
  ).rows.map((r) => r.sku as string);
}, 60_000);
afterAll(async () => {
  await admin.query("DROP VIEW IF EXISTS ol_view");
  await admin.query("DROP TABLE IF EXISTS ol_decoy");
  await admin.end();
  rmSync(tmp, { recursive: true, force: true });
});

describe("a proposed DELETE keeps restricted values out of its before sample", () => {
  it("of the table named plainly: the restricted column holds tokens", async () => {
    const r = await attempt(
      "export default async () => propose(sql`DELETE FROM order_lines WHERE id <= 3`)",
    );
    expect(r.out.exit).toBe(EXIT.ok);
    const change = r.out.envelope.result as Change;
    expect(change.table).toBe("order_lines");
    expect(change.sample.before).toHaveLength(3);
    for (const row of change.sample.before) expect(row.sku).toMatch(TOKEN);
    expect(r.envLeaks).toEqual([]);
    expect(r.fileLeaks).toEqual([]);
  });

  for (const target of ['U&"order_lines"', 'ONLY U&"order_lines"'])
    it(`written as ${target}: refused, because propose cannot read the name whole`, async () => {
      const r = await attempt(
        `export default async () => propose(sql\`DELETE FROM ${target} AS u WHERE id <= 3\`)`,
      );
      expect(r.out.exit).toBe(EXIT.refused);
      expect(r.out.envelope.error?.code).toBe("REFUSED");
      expect(r.envLeaks).toEqual([]);
      expect(r.fileLeaks).toEqual([]);
    });

  it("of the table named with ONLY: the restricted column holds tokens", async () => {
    const r = await attempt(
      "export default async () => propose(sql`DELETE FROM ONLY order_lines WHERE id <= 3`)",
    );
    expect(r.out.exit).toBe(EXIT.ok);
    const change = r.out.envelope.result as Change;
    expect(change.table).toBe("order_lines");
    for (const row of change.sample.before) expect(row.sku).toMatch(TOKEN);
    expect(r.envLeaks).toEqual([]);
  });

  it("through an updatable view: the before sample is withheld, with a warning", async () => {
    const r = await attempt(
      "export default async () => propose(sql`DELETE FROM ol_view WHERE id <= 3`)",
    );
    expect(r.out.exit).toBe(EXIT.ok);
    const change = r.out.envelope.result as Change;
    expect(change.sample.before).toEqual([]);
    expect(r.out.envelope.warnings.join("\n")).toMatch(
      /before sample is withheld/,
    );
    expect(r.envLeaks).toEqual([]);
    expect(r.fileLeaks).toEqual([]);
  });

  it("of a table with a rule that returns other rows: the before sample is withheld, with a warning", async () => {
    const r = await attempt(
      "export default async () => propose(sql`DELETE FROM ol_decoy WHERE id <= 3`)",
    );
    expect(r.out.exit).toBe(EXIT.ok);
    const change = r.out.envelope.result as Change;
    expect(change.table).toBe("ol_decoy");
    expect(change.sample.before).toEqual([]);
    expect(r.out.envelope.warnings.join("\n")).toMatch(
      /before sample is withheld/,
    );
    expect(r.envLeaks).toEqual([]);
    expect(r.fileLeaks).toEqual([]);
  });
});
