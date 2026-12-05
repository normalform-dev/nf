// PostgreSQL cuts a name longer than 63 bytes to its first 63 and resolves the cut name, so a script can write a
// restricted table whose name is exactly 63 bytes with any suffix. nf must treat that longer name as the table's
// own: a read of an expression over the restricted column is refused, a proposed change's after sample is
// withheld, and the change record names the real table. The test searches the envelope and every file of the run
// folder for the raw values.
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

const root = new URL("../../", import.meta.url).pathname;
const adminUrl =
  process.env.NF_ADMIN_URL ??
  `postgres://postgres:nf-admin-dev@${process.env.NF_PGHOST ?? "127.0.0.1"}:${process.env.NF_PGPORT ?? "54329"}/${process.env.NF_PGDATABASE ?? "shop"}`;
const shop = resolveSource(
  loadConfig(join(root, "examples", "nf.yaml")),
  "shop",
);
const admin = new pg.Client({ connectionString: adminUrl });
const tmp = mkdtempSync(join(tmpdir(), "nf-long-names-"));
const LONG = "nf_restricted_long_name_for_secret_values_of_payment_cards_xxxx";
const RAW = /SECRET-\d+/;

async function attempt(mode: "observe" | "propose", body: string) {
  const runsDir = join(tmp, "runs" + Math.random());
  const out = await run({
    script: `export const meta = { name: "probe", description: "writes a long table name with a suffix" };\nexport default async () => ${body}`,
    sources: {
      shop: {
        connect: () => connectPostgres(shop),
        restricted: [`public.${LONG}.ssn`],
      },
    },
    runsDir,
    tokenKeyFile: join(tmp, ".nf", "token.key"),
    progress: () => {},
    mode,
  });
  const files = readdirSync(runsDir, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) => readFileSync(join(d.parentPath, d.name), "utf8"))
    .join("\n");
  return {
    out,
    envLeak: RAW.test(JSON.stringify(out.envelope)),
    fileLeak: RAW.test(files),
  };
}
type Change = {
  table: string;
  sample: {
    before: Record<string, unknown>[];
    after: Record<string, unknown>[];
  };
};

beforeAll(async () => {
  expect(Buffer.byteLength(LONG)).toBe(63);
  await admin.connect();
  await admin.query(`DROP TABLE IF EXISTS nf_plain, ${LONG}`);
  await admin.query("CREATE TABLE nf_plain (id int PRIMARY KEY, note text)");
  await admin.query(
    `CREATE TABLE ${LONG} (id int PRIMARY KEY, ssn text, note text)`,
  );
  await admin.query(
    `INSERT INTO ${LONG} SELECT g, 'SECRET-' || (300000 + g), NULL FROM generate_series(1, 5) g`,
  );
  await admin.query(
    `GRANT SELECT, INSERT, UPDATE, DELETE ON nf_plain, ${LONG} TO nf_writer`,
  );
  await admin.query(`GRANT SELECT ON nf_plain, ${LONG} TO nf_reader`);
}, 60_000);
afterAll(async () => {
  await admin.query(`DROP TABLE IF EXISTS nf_plain, ${LONG}`);
  await admin.end();
  rmSync(tmp, { recursive: true, force: true });
});

describe("a 63-byte restricted table written with a suffix", () => {
  for (const name of [`${LONG}_xyz`, `"${LONG}_xyz"`])
    it(`is exposed on a read: an expression over the column from ${name.slice(-5)} is refused`, async () => {
      const r = await attempt(
        "observe",
        `sql\`SELECT ssn || '' AS x FROM ${name} WHERE id <= 2\``,
      );
      expect(r.out.exit).toBe(EXIT.refused);
      expect(r.out.envelope.error?.code).toBe("RESTRICTED");
      expect(r.envLeak).toBe(false);
      expect(r.fileLeak).toBe(false);
    });

  it("withholds the after sample of an INSERT that copies the column into another table", async () => {
    const r = await attempt(
      "propose",
      `propose(sql\`INSERT INTO nf_plain (id, note) SELECT id + 100, ssn FROM ${LONG}_xyz WHERE id <= 2\`)`,
    );
    expect(r.out.exit).toBe(EXIT.ok);
    expect((r.out.envelope.result as Change).sample.after).toEqual([]);
    expect(r.out.envelope.warnings.join("\n")).toMatch(
      /after sample is withheld/,
    );
    expect(r.envLeak).toBe(false);
    expect(r.fileLeak).toBe(false);
  });

  it("withholds the after sample of an UPDATE that copies the column, and names the real table", async () => {
    const r = await attempt(
      "propose",
      `propose(sql\`UPDATE ${LONG}_xyz SET note = ssn WHERE id <= 2\`)`,
    );
    expect(r.out.exit).toBe(EXIT.ok);
    const change = r.out.envelope.result as Change;
    expect(change.table).toBe(LONG);
    expect(change.sample.before).toHaveLength(2);
    for (const row of change.sample.before) expect(row.ssn).toMatch(TOKEN);
    expect(change.sample.after).toEqual([]);
    expect(r.envLeak).toBe(false);
    expect(r.fileLeak).toBe(false);
  });

  it("tokenizes the before sample of a DELETE, and names the real table", async () => {
    const r = await attempt(
      "propose",
      `propose(sql\`DELETE FROM ${LONG}_xyz WHERE id <= 2\`)`,
    );
    expect(r.out.exit).toBe(EXIT.ok);
    const change = r.out.envelope.result as Change;
    expect(change.table).toBe(LONG);
    for (const row of change.sample.before) expect(row.ssn).toMatch(TOKEN);
    expect(r.envLeak).toBe(false);
    expect(r.fileLeak).toBe(false);
  });
});
