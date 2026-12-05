// Field notes against a real PostgreSQL: the gate items of phase 3. A note that a run proposes is not served to a
// later run until a person accepts it with nf notes accept, and a note is marked stale when its table's columns
// change. The test works on a table of its own, notes_probe, so that the shop's tables keep their shape.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectPostgres } from "../../src/adapters/postgres/index.js";
import { loadConfig, resolveSource } from "../../src/cli/config.js";
import type { Note } from "../../src/notes/index.js";
import { EXIT } from "../../src/runtime/errors.js";
import { run } from "../../src/runtime/run.js";

const root = new URL("../../", import.meta.url).pathname;
const cli = join(root, "dist", "src", "cli", "main.js");
const adminUrl = process.env.NF_ADMIN_URL ?? `postgres://postgres:nf-admin-dev@${process.env.NF_PGHOST ?? "127.0.0.1"}:${process.env.NF_PGPORT ?? "54329"}/${process.env.NF_PGDATABASE ?? "shop"}`;
const shop = resolveSource(loadConfig(join(root, "examples", "nf.yaml")), "shop");
const validate = new Ajv2020({ strict: false }).compile(JSON.parse(readFileSync(join(root, "spec", "envelope.schema.json"), "utf8")));
const tmp = mkdtempSync(join(tmpdir(), "nf-pg-notes-"));
const notesDir = join(tmp, "notes");
const config = join(tmp, "nf.yaml");
const admin = new pg.Client({ connectionString: adminUrl });
const META = `export const meta = { name: "pg-notes", description: "a field notes test" };\n`;

async function go(text: string) {
  const out = await run({ script: META + text, sources: { shop: { connect: () => connectPostgres(shop) } }, runsDir: null, notesDir, progress: () => {} });
  expect(validate(out.envelope), JSON.stringify(validate.errors)).toBe(true);
  return out;
}
/** nf notes, from the built CLI, against the same database through an nf.yaml that keeps its notes in the test's folder. */
function nf(...args: string[]) {
  const r = spawnSync(process.execPath, [cli, "notes", ...args, "--config", config], { encoding: "utf8", env: process.env });
  return { exit: r.status, doc: JSON.parse(r.stdout) };
}
const readNote = (id: string) => JSON.parse(readFileSync(join(notesDir, "shop", `${id}.json`), "utf8")) as Note;

const PROPOSE = `export default async () => {
  const kinds = await sql\`SELECT kind, count(*)::int AS n FROM notes_probe GROUP BY kind ORDER BY kind\`;
  const t = await notes.propose({ table: "notes_probe", text: "One row per probe; kind is a or b", evidence: [kinds.ref] });
  const c = await notes.propose({ table: "notes_probe", column: "kind", text: "b marks a probe that failed", evidence: [kinds.ref] });
  return [t.id, c.id];
}`;
const READ = `export default async () => (await catalog.notes("notes_probe")).map((n) => n.column ?? "(table)")`;

beforeAll(async () => {
  await admin.connect();
  await admin.query("DROP TABLE IF EXISTS notes_probe");
  await admin.query("CREATE TABLE notes_probe (id INTEGER PRIMARY KEY, kind VARCHAR(10) NOT NULL)");
  await admin.query("INSERT INTO notes_probe VALUES (1, 'a'), (2, 'b'), (3, 'a')");
  writeFileSync(config, readFileSync(join(root, "examples", "nf.yaml"), "utf8").replace(/^runsDir:.*$/m, "") + `notes: ${JSON.stringify(notesDir)}\n`);
}, 60_000);
afterAll(async () => {
  await admin.query("DROP TABLE IF EXISTS notes_probe");
  await admin.end();
  rmSync(tmp, { recursive: true, force: true });
});

describe("field notes on PostgreSQL", () => {
  let tableNote: string;
  let columnNote: string;

  it("a note that a run proposes, in observe mode, is not served to a later run until it is accepted", async () => {
    const proposed = await go(PROPOSE);
    expect(proposed.exit, JSON.stringify(proposed.envelope.error)).toBe(EXIT.ok);
    expect(proposed.envelope.run.mode).toBe("observe");
    [tableNote, columnNote] = proposed.envelope.result as [string, string];
    expect(proposed.envelope.notes).toEqual([tableNote, columnNote]);
    expect(readNote(tableNote)).toMatchObject({ source: "shop", subject: { schema: "public", table: "notes_probe" }, status: "proposed", evidence: ["q1"] });

    expect((await go(READ)).envelope.result).toEqual([]);
    expect(nf("list", "--status", "proposed").doc.notes.map((n: Note) => n.id).sort()).toEqual([tableNote, columnNote].sort());

    for (const id of [tableNote, columnNote]) expect(nf("accept", id, "--by", "Ada")).toMatchObject({ exit: 0, doc: { ok: true, note: { id, status: "accepted", accepted_by: "Ada" } } });
    const served = await go(READ);
    expect(served.envelope.result).toEqual(["(table)", "kind"]);
    expect(served.envelope.evidence[0]).toMatchObject({ kind: "catalog", rows: 2 });
    expect(served.envelope.budget.rows.spent).toBe(2);
  });

  it("a note is marked stale when its table's columns change", async () => {
    await admin.query("ALTER TABLE notes_probe ADD COLUMN checked_on DATE");
    // The table note is stale; the note about kind, whose column did not change, is still served.
    expect((await go(READ)).envelope.result).toEqual(["kind"]);
    expect(readNote(tableNote).status).toBe("stale");
    expect(nf("accept", tableNote, "--by", "Ada")).toMatchObject({ exit: 2, doc: { error: { message: expect.stringMatching(/stale/) } } });

    await admin.query("ALTER TABLE notes_probe ALTER COLUMN kind TYPE VARCHAR(20)");
    // nf notes check finds it before any run does, and writes the status.
    expect(nf("check")).toMatchObject({ exit: 0, doc: { ok: true, checked: 2, stale: [columnNote] } });
    expect(readNote(columnNote).status).toBe("stale");
    expect((await go(READ)).envelope.result).toEqual([]);
  });

  it("refuses a ref that is not in the run, and a rejected note is never served", async () => {
    const bad = await go(`export default async () => notes.propose({ table: "notes_probe", text: "x", evidence: ["q1"] })`);
    expect(bad.exit).toBe(EXIT.usage);
    expect(bad.envelope.error).toMatchObject({ code: "BAD_ARGS", message: expect.stringMatching(/q1 is not an evidence entry of this run/) });

    // Proposed on the changed columns, the same text gets a new id beside the stale note.
    const again = await go(PROPOSE);
    const [fresh] = again.envelope.result as string[];
    expect(fresh).not.toBe(tableNote);
    expect(nf("reject", fresh!)).toMatchObject({ exit: 0, doc: { note: { status: "rejected" } } });
    expect((await go(READ)).envelope.result).toEqual([]);
  });
});
