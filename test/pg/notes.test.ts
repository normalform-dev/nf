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
import { loadToolbox } from "../../src/toolbox/load.js";

const root = new URL("../../", import.meta.url).pathname;
const cli = join(root, "dist", "src", "cli", "main.js");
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
const tmp = mkdtempSync(join(tmpdir(), "nf-pg-notes-"));
const notesDir = join(tmp, "notes");
const config = join(tmp, "nf.yaml");
const admin = new pg.Client({ connectionString: adminUrl });
const META = `export const meta = { name: "pg-notes", description: "a field notes test" };\n`;

async function go(text: string) {
  const out = await run({
    script: META + text,
    // The tests from before notes were accepted automatically run with accept: manual.
    sources: {
      shop: { connect: () => connectPostgres(shop), notesAccept: "manual" },
    },
    runsDir: null,
    notesDir,
    progress: () => {},
  });
  expect(validate(out.envelope), JSON.stringify(validate.errors)).toBe(true);
  return out;
}
/** nf notes, from the built CLI, against the same database through an nf.yaml that keeps its notes in the test's folder. */
function nf(...args: string[]) {
  const r = spawnSync(
    process.execPath,
    [cli, "notes", ...args, "--config", config],
    { encoding: "utf8", env: process.env },
  );
  return { exit: r.status, doc: JSON.parse(r.stdout) };
}
const readNote = (id: string) =>
  JSON.parse(
    readFileSync(join(notesDir, "shop", `${id}.json`), "utf8"),
  ) as Note;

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
  await admin.query(
    "CREATE TABLE notes_probe (id INTEGER PRIMARY KEY, kind VARCHAR(10) NOT NULL)",
  );
  await admin.query(
    "INSERT INTO notes_probe VALUES (1, 'a'), (2, 'b'), (3, 'a')",
  );
  const example = readFileSync(join(root, "examples", "nf.yaml"), "utf8");
  const withoutRunsDir = example.replace(/^runsDir:.*$/m, "");
  writeFileSync(
    config,
    `${withoutRunsDir}notes: ${JSON.stringify(notesDir)}\n`,
  );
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
    expect(proposed.exit, JSON.stringify(proposed.envelope.error)).toBe(
      EXIT.ok,
    );
    expect(proposed.envelope.run.mode).toBe("observe");
    [tableNote, columnNote] = proposed.envelope.result as [string, string];
    expect(proposed.envelope.notes).toEqual([tableNote, columnNote]);
    expect(readNote(tableNote)).toMatchObject({
      source: "shop",
      subject: { schema: "public", table: "notes_probe" },
      status: "proposed",
      evidence: ["q1"],
    });

    expect((await go(READ)).envelope.result).toEqual([]);
    expect(
      nf("list", "--status", "proposed")
        .doc.notes.map((n: Note) => n.id)
        .sort(),
    ).toEqual([tableNote, columnNote].sort());

    for (const id of [tableNote, columnNote])
      expect(nf("accept", id, "--by", "Ada")).toMatchObject({
        exit: 0,
        doc: { ok: true, note: { id, status: "accepted", accepted_by: "Ada" } },
      });
    const served = await go(READ);
    expect(served.envelope.result).toEqual(["(table)", "kind"]);
    expect(served.envelope.evidence[0]).toMatchObject({
      kind: "catalog",
      rows: 2,
    });
    expect(served.envelope.budget.rows.spent).toBe(2);
  });

  it("a note is marked stale when its table's columns change", async () => {
    await admin.query("ALTER TABLE notes_probe ADD COLUMN checked_on DATE");
    // The table note is stale; the note about kind, whose column did not change, is still served.
    expect((await go(READ)).envelope.result).toEqual(["kind"]);
    expect(readNote(tableNote).status).toBe("stale");
    expect(nf("accept", tableNote, "--by", "Ada")).toMatchObject({
      exit: 2,
      doc: { error: { message: expect.stringMatching(/stale/) } },
    });

    await admin.query(
      "ALTER TABLE notes_probe ALTER COLUMN kind TYPE VARCHAR(20)",
    );
    // nf notes check finds it before any run does, and writes the status.
    expect(nf("check")).toMatchObject({
      exit: 0,
      doc: { ok: true, checked: 2, stale: [columnNote] },
    });
    expect(readNote(columnNote).status).toBe("stale");
    expect((await go(READ)).envelope.result).toEqual([]);
  });

  it("refuses a ref that is not in the run, and a rejected note is never served", async () => {
    const bad = await go(
      `export default async () => notes.propose({ table: "notes_probe", text: "x", evidence: ["q1"] })`,
    );
    expect(bad.exit).toBe(EXIT.usage);
    expect(bad.envelope.error).toMatchObject({
      code: "BAD_ARGS",
      message: expect.stringMatching(/q1 is not an evidence entry of this run/),
    });

    // Proposed on the changed columns, the same text gets a new id beside the stale note.
    const again = await go(PROPOSE);
    const [fresh] = again.envelope.result as string[];
    expect(fresh).not.toBe(tableNote);
    expect(nf("reject", fresh!)).toMatchObject({
      exit: 0,
      doc: { note: { status: "rejected" } },
    });
    expect((await go(READ)).envelope.result).toEqual([]);
  });
});

describe("the evidence of a note, from named tools and the workspace", () => {
  const dir = join(tmp, "notes-evidence");
  const toolsFile = join(tmp, "tools.yaml");
  async function cite(text: string) {
    const out = await run({
      script: META + text,
      sources: {
        shop: { connect: () => connectPostgres(shop), notesAccept: "manual" },
      },
      toolbox: loadToolbox([toolsFile]),
      runsDir: null,
      notesDir: dir,
      progress: () => {},
    });
    expect(validate(out.envelope), JSON.stringify(validate.errors)).toBe(true);
    return out;
  }
  beforeAll(() => {
    // A Toolbox file whose source has the run's source's name, so that its tools run on shop.
    writeFileSync(
      toolsFile,
      [
        "kind: source\nname: shop\ntype: postgres\nhost: 127.0.0.1\nport: 5432\ndatabase: shop\nuser: nf_reader\npassword: unused",
        "kind: tool\nname: probe_kinds\ntype: postgres-sql\nsource: shop\ndescription: The probes of each kind.\nstatement: SELECT kind, count(*)::int AS n FROM notes_probe GROUP BY kind ORDER BY kind",
        "kind: tool\nname: probe_broken\ntype: postgres-sql\nsource: shop\ndescription: A tool whose statement fails.\nstatement: SELECT no_such_column FROM notes_probe",
      ].join("\n---\n"),
    );
  });

  it("accepts a named tool's call as evidence, because it ran on the note's source", async () => {
    const out = await cite(`export default async () => {
      const k = await tools.probe_kinds({});
      return (await notes.propose({ table: "notes_probe", column: "kind", text: "kind is a or b", evidence: [k.ref] })).id;
    }`);
    expect(out.exit, JSON.stringify(out.envelope.error)).toBe(EXIT.ok);
    expect(out.envelope.evidence[0]).toMatchObject({
      ref: "q1",
      kind: "tool",
      source: "shop",
    });
    expect(
      JSON.parse(
        readFileSync(join(dir, "shop", `${out.envelope.result}.json`), "utf8"),
      ),
    ).toMatchObject({ evidence: ["q1"], status: "proposed" });
  });

  it("refuses a load as evidence, whose source is the workspace, and accepts the statement that filled it", async () => {
    const load = `const l = await local.table("k", sql\`SELECT kind FROM notes_probe\`);`;
    const refused = await cite(
      `export default async () => { ${load} return notes.propose({ table: "notes_probe", text: "three probes", evidence: [l.ref] }); }`,
    );
    expect(refused.exit).toBe(EXIT.usage);
    expect(refused.envelope.error).toMatchObject({
      code: "BAD_ARGS",
      message: expect.stringMatching(
        /q2 ran on source local, and the note is about source shop/,
      ),
    });
    const accepted = await cite(
      `export default async () => { ${load} return (await notes.propose({ table: "notes_probe", text: "three probes", evidence: ["q1"] })).id; }`,
    );
    expect(accepted.exit, JSON.stringify(accepted.envelope.error)).toBe(
      EXIT.ok,
    );
    expect(
      accepted.envelope.evidence.map((e) => [e.ref, e.kind, e.source]),
    ).toEqual([
      ["q1", "sql", "shop"],
      ["q2", "load", "local"],
    ]);
  });

  it("refuses a named tool's call that failed, because it has no result that can support the note", async () => {
    const out = await cite(`export default async () => {
      try { await tools.probe_broken({}); } catch {}
      return notes.propose({ table: "notes_probe", text: "no such column", evidence: ["q1"] });
    }`);
    expect(out.envelope.evidence[0]).toMatchObject({
      kind: "tool",
      error: { code: "UNKNOWN_COLUMN" },
    });
    expect(out.exit).toBe(EXIT.usage);
    expect(out.envelope.error).toMatchObject({
      code: "BAD_ARGS",
      message: expect.stringMatching(/q1 failed with UNKNOWN_COLUMN/),
    });
  });
});

describe("notes accepted automatically, the default (#65)", () => {
  const dir = join(tmp, "notes-auto");
  const auto = async (text: string, args?: unknown) => {
    const out = await run({
      script: META + text,
      args,
      sources: { shop: { connect: () => connectPostgres(shop) } },
      runsDir: null,
      notesDir: dir,
      progress: () => {},
    });
    expect(validate(out.envelope), JSON.stringify(validate.errors)).toBe(true);
    return out;
  };
  const NOTE = `export default async () => {
  const kinds = await sql\`SELECT DISTINCT kind FROM notes_auto ORDER BY kind\`;
  return (await notes.propose({ table: "notes_auto", column: "kind", text: "kind is a or b", evidence: [kinds.ref] })).id;
}`;
  const SERVED = `export default async () => (await catalog.notes("notes_auto")).map((n) => [n.text, n.accepted_by])`;
  const file = (id: string) => join(dir, "shop", `${id}.json`);
  beforeAll(async () => {
    await admin.query("DROP TABLE IF EXISTS notes_auto");
    await admin.query(
      "CREATE TABLE notes_auto (id INTEGER PRIMARY KEY, kind VARCHAR(10) NOT NULL)",
    );
    await admin.query("INSERT INTO notes_auto VALUES (1, 'a'), (2, 'b')");
  });
  afterAll(async () => {
    await admin.query("DROP TABLE IF EXISTS notes_auto");
  });

  it("serves a note to the next run at once, accepted by auto:<run id>; a run updates it, and it goes stale when its column changes", async () => {
    const written = await auto(NOTE);
    expect(written.exit, JSON.stringify(written.envelope.error)).toBe(EXIT.ok);
    const id = written.envelope.result as string;
    expect((await auto(SERVED)).envelope.result).toEqual([
      ["kind is a or b", `auto:${written.envelope.run.id}`],
    ]);

    const updated = await auto(
      `export default async () => {
  const kinds = await sql\`SELECT DISTINCT kind FROM notes_auto ORDER BY kind\`;
  return (await notes.update(args.id, { text: "kind is a or b, in lower case", evidence: [kinds.ref] })).id;
}`,
      { id },
    );
    expect(updated.exit, JSON.stringify(updated.envelope.error)).toBe(EXIT.ok);
    expect((await auto(SERVED)).envelope.result).toEqual([
      ["kind is a or b, in lower case", `auto:${updated.envelope.run.id}`],
    ]);

    await admin.query(
      "ALTER TABLE notes_auto ALTER COLUMN kind TYPE VARCHAR(20)",
    );
    expect((await auto(SERVED)).envelope.result).toEqual([]);
    expect((JSON.parse(readFileSync(file(id), "utf8")) as Note).status).toBe(
      "stale",
    );
  });

  it("never changes a note a person accepted", async () => {
    const id = (await auto(NOTE)).envelope.result as string;
    const accept = spawnSync(
      process.execPath,
      [
        cli,
        "notes",
        "accept",
        id,
        "--by",
        "Ada",
        "--config",
        config,
        "--notes-dir",
        dir,
      ],
      { encoding: "utf8", env: process.env },
    );
    expect(accept.status, accept.stdout).toBe(0);
    const before = readFileSync(file(id), "utf8");
    const refused = await auto(
      "export default async () => (await notes.delete(args.id)).id;",
      { id },
    );
    expect(refused.exit).toBe(EXIT.refused);
    expect(refused.envelope.error).toMatchObject({ code: "REFUSED" });
    expect(readFileSync(file(id), "utf8")).toBe(before);
  });
});
