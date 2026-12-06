// Field notes with the fake adapter: a run proposes a note in any mode, the bridge refuses bad refs, a proposed or
// rejected note is never served, an accepted one is served by catalog.notes until its columns change, and the
// nf notes commands change a note's status. The gate items run against PostgreSQL in test/pg/notes.test.ts.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { CatalogColumn } from "../../spec/adapter.js";
import { loadConfig, resolveSource } from "../../src/cli/config.js";
import {
  acceptNote,
  checkNotes,
  columnsDigest,
  type Note,
  type NotesConnect,
  noteSearchRows,
  readNotes,
  rejectNote,
  writeNotes,
} from "../../src/notes/index.js";
import { EXIT } from "../../src/runtime/errors.js";
import { type RunOptions, run } from "../../src/runtime/run.js";
import { type Fake, fakeAdapter, opts } from "./fake.js";

const tmp = mkdtempSync(join(tmpdir(), "nf-notes-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const col = (
  name: string,
  position: number,
  extra: Partial<CatalogColumn> = {},
): CatalogColumn => ({
  schema: "public",
  table: "orders",
  name,
  position,
  type: "integer",
  nativeType: "integer",
  scale: null,
  nullable: false,
  default: null,
  primaryKey: position === 1,
  ...extra,
});

/** A fake source whose catalog knows one table, orders, with the columns in `table`. */
function source(name: string, table: { columns: CatalogColumn[] }): Fake {
  const a = fakeAdapter(name, [
    {
      match: /SELECT status/,
      rows: [{ status: "open" }, { status: "shipped" }],
    },
  ]);
  Object.assign(a.catalog, {
    columns: async (t: string) =>
      t === "orders" || t === "public.orders" ? table.columns : [],
  });
  return a;
}

let dir: string;
let table: { columns: CatalogColumn[] };
let n = 0;
beforeEach(() => {
  dir = join(tmp, `notes${++n}`);
  table = {
    columns: [
      col("id", 1),
      col("status", 2, { type: "text", nativeType: "text" }),
    ],
  };
});

/** Run options whose sources take `accept` as notes.accept in nf.yaml. */
const withAccept = (o: RunOptions, accept: "auto" | "manual"): RunOptions => ({
  ...o,
  sources: Object.fromEntries(
    Object.entries(o.sources).map(([k, v]) => [
      k,
      { ...v, notesAccept: accept },
    ]),
  ),
});
// The tests from before notes were accepted automatically run with accept: manual, where nf behaves as it did.
const go = (
  script: string,
  extra: Partial<RunOptions> = {},
  adapter: Fake | Fake[] = source("db", table),
) =>
  run(withAccept(opts(script, adapter, { notesDir: dir, ...extra }), "manual"));
const connect: NotesConnect = async () => ({
  columns: async (t) => (t === "public.orders" ? table.columns : []),
  close: async () => {},
});
const fileOf = (id: string, src = "db") => join(dir, src, `${id}.json`);
const readNote = (id: string, src = "db") =>
  JSON.parse(readFileSync(fileOf(id, src), "utf8")) as Note;

const PROPOSE = `export default async () => {
  const rows = await sql\`SELECT status FROM orders GROUP BY status\`;
  const t = await notes.propose({ table: "orders", text: "One row per order; status is open, shipped or returned", evidence: [rows.ref] });
  const c = await notes.propose({ table: "orders", column: "status", text: "returned means the customer sent it back", evidence: [rows.ref] });
  return [t.id, c.id];
}`;
const READ = `export default async () => { const n = await catalog.notes("orders"); return n.map((x) => ({ column: x.column, text: x.text, by: x.accepted_by })); }`;

describe("notes.propose", () => {
  it("writes the notes as proposed when the run returns, even in observe mode, and the envelope lists them", async () => {
    const { exit, envelope } = await go(PROPOSE);
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    expect(envelope.run.mode).toBe("observe");
    const ids = envelope.result as string[];
    expect(envelope.notes).toEqual(ids);
    expect(ids.every((id) => /^note_[0-9a-f]{16}$/.test(id))).toBe(true);
    const t = readNote(ids[0]!);
    expect(t).toMatchObject({
      source: "db",
      subject: { schema: "public", table: "orders" },
      evidence: ["q1"],
      status: "proposed",
      run: envelope.run.id,
      accepted_by: null,
      accepted_at: null,
    });
    expect(t.subject).not.toHaveProperty("column");
    expect(t.columns_digest).toBe(columnsDigest(table.columns));
    const c = readNote(ids[1]!);
    expect(c.subject).toEqual({
      schema: "public",
      table: "orders",
      column: "status",
    });
    expect(c.columns_digest).toBe(columnsDigest(table.columns, "status"));
    // A note is not evidence, but its read of the columns counts a statement: the SELECT and one per note.
    expect(envelope.evidence).toHaveLength(1);
    expect(envelope.budget.statements.spent).toBe(3);
  });

  it("counts each proposal against the statement budget", async () => {
    const { envelope } = await go(PROPOSE, { budget: { statements: 2 } });
    expect(envelope.error?.code).toBe("BUDGET_EXCEEDED");
    expect(envelope.notes).toBeUndefined();
    expect(existsSync(dir)).toBe(false);
  });

  it("keeps an existing note with the same id, and whatever a person decided about it", async () => {
    const first = await go(PROPOSE);
    const [id] = first.envelope.result as string[];
    rejectNote(dir, id!);
    const again = await go(PROPOSE);
    expect(again.envelope.notes).toEqual(first.envelope.notes);
    expect(readNote(id!).status).toBe("rejected");
    expect(again.envelope.warnings).toContainEqual(
      expect.stringContaining(`${id} already exists with status rejected`),
    );
  });

  it("proposes on another source through source(name).notes, with evidence from that source", async () => {
    const script = `export const meta = { name: "t", description: "t", sources: "many" };
export default async () => {
  const s = source("other");
  const rows = await s.sql\`SELECT status FROM orders\`;
  return (await s.notes.propose({ table: "orders", text: "from other", evidence: [rows.ref] })).id;
}`;
    const { exit, envelope } = await go(script, {}, [
      source("db", table),
      source("other", table),
    ]);
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    expect(readNote(envelope.result as string, "other").source).toBe("other");
  });

  const refused = async (
    body: string,
    code: string,
    message: RegExp,
    adapters?: Fake[],
  ) => {
    const meta = adapters
      ? `export const meta = { name: "t", description: "t", sources: "many" };\n`
      : "";
    const { exit, envelope } = await go(
      `${meta}export default async () => {
  const rows = await sql\`SELECT status FROM orders\`;
  try { await ${body}; } catch (e) { return "caught"; }
  return "proposed";
}`,
      {},
      adapters,
    );
    expect(envelope.error?.code, JSON.stringify(envelope)).toBe(code);
    expect(envelope.error?.message).toMatch(message);
    expect(exit).not.toBe(EXIT.ok);
    expect(existsSync(join(dir, "db"))).toBe(false);
    return envelope;
  };

  it("refuses bad evidence refs with BAD_ARGS, and the run ends even when the script catches it", async () => {
    await refused(
      `notes.propose({ table: "orders", text: "x", evidence: ["q9"] })`,
      "BAD_ARGS",
      /q9 is not an evidence entry of this run/,
    );
    await refused(
      `notes.propose({ table: "orders", text: "x", evidence: [] })`,
      "BAD_ARGS",
      /non-empty list/,
    );
    await refused(
      `notes.propose({ table: "orders", text: "x", evidence: ["q1", "q1"] })`,
      "BAD_ARGS",
      /q1 twice/,
    );
    await refused(
      `notes.propose({ table: "orders", text: "x", evidence: [1] })`,
      "BAD_ARGS",
      /not an evidence ref/,
    );
    await refused(
      `notes.propose({ table: "orders", text: "x", evidence: "q1" })`,
      "BAD_ARGS",
      /non-empty list/,
    );
    const other = await refused(
      `(async () => { const o = await source("other").sql\`SELECT status FROM orders\`; await notes.propose({ table: "orders", text: "x", evidence: [o.ref] }); })()`,
      "BAD_ARGS",
      /q2 ran on source other, and the note is about source db/,
      [source("db", table), source("other", table)],
    );
    expect(other.notes).toBeUndefined();
  });

  it("refuses as evidence a call that failed or has not finished, with BAD_ARGS", async () => {
    // The fake answers no rule for this statement, so the call fails with UNKNOWN_TABLE and the script catches it.
    await refused(
      `(async () => { try { await sql\`SELECT nope FROM no_such_table\`; } catch (e) {} await notes.propose({ table: "orders", text: "x", evidence: ["q2"] }); })()`,
      "BAD_ARGS",
      /q2 failed with UNKNOWN_TABLE/,
    );
    const slow = source("db", table);
    const rules = [
      { match: /SELECT status/, rows: [{ status: "open" }] },
      { match: /SELECT slow/, rows: [{ x: 1 }], delayMs: 200 },
    ];
    const withSlow = Object.assign(fakeAdapter("db", rules), {
      catalog: slow.catalog,
    });
    await refused(
      `(async () => { sql\`SELECT slow\`.then(() => {}); await notes.propose({ table: "orders", text: "x", evidence: ["q2"] }); })()`,
      "BAD_ARGS",
      /q2 has not finished/,
      [withSlow],
    );
  });

  it("refuses a text longer than 2000 characters with BAD_ARGS", async () => {
    await refused(
      `notes.propose({ table: "orders", text: "x".repeat(2001), evidence: ["q1"] })`,
      "BAD_ARGS",
      /text has 2001 characters, and a note allows at most 2000/,
    );
    const { exit, envelope } = await go(`export default async () => {
  const rows = await sql\`SELECT status FROM orders\`;
  return (await notes.propose({ table: "orders", text: "x".repeat(2000), evidence: [rows.ref] })).id;
}`);
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    expect(readNote(envelope.result as string).text).toHaveLength(2000);
  });

  it("writes each note on its own: a note that cannot be written leaves the others written and listed", async () => {
    const ids = (await go(PROPOSE)).envelope.notes!;
    rmSync(dir, { recursive: true });
    mkdirSync(join(dir, "db"), { recursive: true });
    writeFileSync(fileOf(ids[1]!), "garbage");
    const { exit, envelope } = await go(PROPOSE);
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    expect(envelope.notes).toEqual([ids[0]]);
    expect(readNote(ids[0]!).status).toBe("proposed");
    expect(envelope.warnings).toContainEqual(
      expect.stringMatching(
        new RegExp(
          `field note ${ids[1]} was not written: .*${ids[1]}\\.json exists and is not a valid note`,
        ),
      ),
    );
    expect(readFileSync(fileOf(ids[1]!), "utf8")).toBe("garbage");
  });

  it("replaces a stale note with a new proposal once its columns change back, so a person can accept it again", async () => {
    const first = await go(PROPOSE);
    const [tableNote] = first.envelope.notes!;
    await acceptNote(dir, tableNote!, "Ada", ["db"], connect);
    const original = table.columns;
    table.columns = [...original, col("x", 3)];
    await go(READ);
    expect(readNote(tableNote!).status).toBe("stale");
    table.columns = original;

    const again = await go(PROPOSE);
    expect(again.envelope.notes).toEqual(first.envelope.notes);
    expect(
      again.envelope.warnings.filter((w) => w.includes(tableNote!)),
    ).toEqual([]);
    expect(readNote(tableNote!)).toMatchObject({
      status: "proposed",
      run: again.envelope.run.id,
      accepted_by: null,
      accepted_at: null,
    });
    await acceptNote(dir, tableNote!, "Ada", ["db"], connect);
    expect(readNote(tableNote!).status).toBe("accepted");
  });

  it("refuses an unknown table or column and an empty text with BAD_ARGS", async () => {
    await refused(
      `notes.propose({ table: "nowhere", text: "x", evidence: ["q1"] })`,
      "BAD_ARGS",
      /has no table nowhere/,
    );
    await refused(
      `notes.propose({ table: "orders", column: "colour", text: "x", evidence: ["q1"] })`,
      "BAD_ARGS",
      /no column colour. Its columns: id, status/,
    );
    await refused(
      `notes.propose({ table: "orders", text: "  ", evidence: ["q1"] })`,
      "BAD_ARGS",
      /text is what the note says/,
    );
    await refused(
      `notes.propose({ text: "x", evidence: ["q1"] })`,
      "BAD_ARGS",
      /table is the name of a table/,
    );
  });

  it("writes nothing when the run fails after proposing", async () => {
    const { exit, envelope } = await go(`export default async () => {
  const rows = await sql\`SELECT status FROM orders\`;
  await notes.propose({ table: "orders", text: "x", evidence: [rows.ref] });
  throw new Error("boom");
}`);
    expect(exit).toBe(EXIT.script);
    expect(envelope.notes).toBeUndefined();
    expect(existsSync(dir)).toBe(false);
  });

  it("refuses a proposal in a run with no notes folder", async () => {
    const { envelope } = await go(PROPOSE, { notesDir: null });
    expect(envelope.error?.code).toBe("REFUSED");
  });

  it("is answered from the journal in a replay, which writes nothing", async () => {
    const runsDir = join(tmp, `runs${n}`);
    const first = await go(PROPOSE, { runsDir });
    const ids = first.envelope.notes!;
    rmSync(dir, { recursive: true });
    const replayed = await run({
      script: opts(PROPOSE, []).script,
      sources: { db: { connect: () => Promise.reject(new Error("no")) } },
      runsDir,
      replay: first.envelope.run.id,
      notesDir: dir,
      progress: () => {},
    });
    expect(replayed.exit, JSON.stringify(replayed.envelope.error)).toBe(
      EXIT.ok,
    );
    expect(replayed.envelope.notes).toEqual(ids);
    expect(existsSync(dir)).toBe(false);
  });
});

describe("catalog.notes", () => {
  it("serves a note only after a person accepts it, as an evidence entry of kind catalog that counts rows", async () => {
    const [tableNote, columnNote] = (await go(PROPOSE)).envelope
      .result as string[];
    expect((await go(READ)).envelope.result).toEqual([]);

    await acceptNote(
      dir,
      columnNote!,
      "Ada",
      ["db"],
      connect,
      new Date("2026-12-05T10:00:00Z"),
    );
    await acceptNote(dir, tableNote!, "Ada", ["db"], connect);
    expect(readNote(columnNote!)).toMatchObject({
      status: "accepted",
      accepted_by: "Ada",
      accepted_at: "2026-12-05T10:00:00.000Z",
    });
    const { envelope } = await go(READ);
    expect(envelope.result).toEqual([
      {
        column: null,
        text: "One row per order; status is open, shipped or returned",
        by: "Ada",
      },
      {
        column: "status",
        text: "returned means the customer sent it back",
        by: "Ada",
      },
    ]);
    expect(envelope.evidence).toEqual([
      expect.objectContaining({
        ref: "q1",
        kind: "catalog",
        statement: 'catalog.notes("orders")',
        rows: 2,
      }),
    ]);
    expect(envelope.budget.rows.spent).toBe(2);
    expect(envelope.budget.statements.spent).toBe(1);

    rejectNote(dir, columnNote!);
    expect(readNote(columnNote!)).toMatchObject({
      status: "rejected",
      accepted_by: null,
      accepted_at: null,
    });
    expect(((await go(READ)).envelope.result as unknown[]).length).toBe(1);
  });

  it("marks a note stale when its table's columns change, and stops serving it; a column note on an untouched column stays", async () => {
    const [tableNote, columnNote] = (await go(PROPOSE)).envelope
      .result as string[];
    await acceptNote(dir, tableNote!, "Ada", ["db"], connect);
    await acceptNote(dir, columnNote!, "Ada", ["db"], connect);
    table.columns = [
      ...table.columns,
      col("shipped_on", 3, {
        type: "date",
        nativeType: "date",
        nullable: true,
      }),
    ];
    const { envelope } = await go(READ);
    expect(envelope.result).toEqual([
      {
        column: "status",
        text: "returned means the customer sent it back",
        by: "Ada",
      },
    ]);
    expect(readNote(tableNote!).status).toBe("stale");
    expect(readNote(columnNote!).status).toBe("accepted");
    // A stale note is refused by accept, and a person may still reject it.
    await expect(
      acceptNote(dir, tableNote!, "Ada", ["db"], connect),
    ).rejects.toThrow(/stale/);
    // Changing the column itself makes its note stale too.
    table.columns = table.columns.map((c) =>
      c.name === "status" ? { ...c, nullable: true } : c,
    );
    expect((await go(READ)).envelope.result).toEqual([]);
    expect(readNote(columnNote!).status).toBe("stale");
  });

  it("marks a proposed note stale, and refuses to accept it", async () => {
    const [tableNote] = (await go(PROPOSE)).envelope.result as string[];
    table.columns = table.columns.slice(0, 1);
    await expect(
      acceptNote(dir, tableNote!, "Ada", ["db"], connect),
    ).rejects.toThrow(/stale/);
    expect(readNote(tableNote!).status).toBe("stale");
  });

  it("is read afresh on a resume, not from the journal", async () => {
    const runsDir = join(tmp, `runs${n}`);
    const [tableNote] = (await go(PROPOSE)).envelope.result as string[];
    const first = await go(READ, { runsDir });
    expect(first.envelope.result).toEqual([]);
    await acceptNote(dir, tableNote!, "Ada", ["db"], connect);
    const resumed = await go(READ, { runsDir, resume: first.envelope.run.id });
    expect((resumed.envelope.result as unknown[]).length).toBe(1);
    expect(resumed.envelope.evidence[0]!.cached).toBe(false);
  });

  it("needs a table, finds none for an unknown one, and none without a notes folder", async () => {
    expect(
      (await go(`export default async () => catalog.notes()`)).envelope.error
        ?.code,
    ).toBe("SCRIPT_BAD_STATEMENT");
    expect(
      (
        await go(
          `export default async () => (await catalog.notes("nowhere")).length`,
        )
      ).envelope.result,
    ).toBe(0);
    expect((await go(READ, { notesDir: null })).envelope.result).toEqual([]);
  });

  it("serves no invalid note file, and the run warns about it", async () => {
    mkdirSync(join(dir, "db"), { recursive: true });
    writeFileSync(
      join(dir, "db", "note_0000000000000000.json"),
      JSON.stringify({
        id: "note_0000000000000000",
        source: "db",
        status: "accepted",
      }),
    );
    const { envelope } = await go(READ);
    expect(envelope.result).toEqual([]);
    expect(envelope.warnings).toContainEqual(
      expect.stringMatching(
        /note_0000000000000000.json is not served: not a valid note/,
      ),
    );
  });
});

describe("the notes module", () => {
  it("digests the columns exactly as the schema says: position order, CatalogColumn's key order", () => {
    const rows = [col("status", 2), col("id", 1)];
    const shuffled = rows.map(
      (r) =>
        Object.fromEntries(
          Object.entries(r).reverse(),
        ) as unknown as CatalogColumn,
    );
    const text = JSON.stringify(
      [col("id", 1), col("status", 2)].map((r) => ({
        schema: r.schema,
        table: r.table,
        name: r.name,
        position: r.position,
        type: r.type,
        nativeType: r.nativeType,
        scale: r.scale,
        nullable: r.nullable,
        default: r.default,
        primaryKey: r.primaryKey,
      })),
    );
    expect(columnsDigest(shuffled)).toBe(
      createHash("sha256").update(text).digest("hex"),
    );
    expect(columnsDigest(rows, "status")).toBe(
      createHash("sha256")
        .update(JSON.stringify([JSON.parse(text)[1]]))
        .digest("hex"),
    );
    expect(columnsDigest(rows, "gone")).toBe(
      createHash("sha256").update("[]").digest("hex"),
    );
  });

  it("gives catalog.search the accepted, non-stale notes of a source as search rows", async () => {
    const [tableNote, columnNote] = (await go(PROPOSE)).envelope
      .result as string[];
    await acceptNote(dir, columnNote!, "Ada", ["db"], connect);
    expect(
      (
        await noteSearchRows(dir, "db", {
          columns: (t) => connect("db").then((c) => c.columns(t)),
        })
      ).rows,
    ).toEqual([
      {
        source: "db",
        kind: "note",
        schema: "public",
        table: "orders",
        column: "status",
        text: "returned means the customer sent it back",
      },
    ]);
    await acceptNote(dir, tableNote!, "Ada", ["db"], connect);
    table.columns = table.columns.slice(0, 1);
    expect(
      (
        await noteSearchRows(dir, "db", {
          columns: (t) => connect("db").then((c) => c.columns(t)),
        })
      ).rows,
    ).toEqual([]);
    expect(readNotes(dir).notes.map((f) => f.note.status)).toEqual([
      "stale",
      "stale",
    ]);
  });

  it("checks every note, leaves a rejected note rejected, and lists a source nf.yaml does not name as unchecked", async () => {
    const [tableNote, columnNote] = (await go(PROPOSE)).envelope
      .result as string[];
    rejectNote(dir, columnNote!);
    mkdirSync(join(dir, "gone"));
    writeFileSync(
      join(dir, "gone", `${tableNote}.json`),
      JSON.stringify({ ...readNote(tableNote!), source: "gone" }),
    );
    table.columns = [];
    const r = await checkNotes(dir, ["db"], connect);
    expect(r.stale).toEqual([tableNote]);
    expect(r.unchecked).toEqual(["gone"]);
    expect(r.invalid).toEqual([]);
    expect(readNote(columnNote!).status).toBe("rejected");
    expect(readNote(tableNote!, "gone").status).toBe("proposed");
  });
});

// Each test spawns the built nf a dozen times, and a process start can take seconds on a loaded machine, so these
// tests get the timeout the other tests that spawn nf have, not vitest's default of five seconds.
describe("nf notes", { timeout: 120_000 }, () => {
  const cli = join(
    fileURLToPath(new URL("../..", import.meta.url)),
    "dist",
    "src",
    "cli",
    "main.js",
  );
  const nf = (cwd: string, ...args: string[]) => {
    const r = spawnSync(process.execPath, [cli, "notes", ...args], {
      cwd,
      encoding: "utf8",
    });
    return { exit: r.status, doc: JSON.parse(r.stdout) };
  };

  it("lists, rejects and refuses through the command line, reading notes from the folder nf.yaml names", async () => {
    const project = join(tmp, `project${n}`);
    mkdirSync(project);
    // Port 1 refuses at once: a command that connects fails on sign-on.
    writeFileSync(
      join(project, "nf.yaml"),
      "sources:\n  db:\n    type: postgres\n    host: 127.0.0.1\n    port: 1\n    database: x\n    user: x\n    password: x\nnotes: kept/notes\n",
    );
    expect(nf(project, "list")).toEqual({
      exit: 0,
      doc: { notes: [], invalid: [], unchecked: [] },
    });

    dir = join(project, "kept", "notes");
    const [id] = (await go(PROPOSE)).envelope.result as string[];
    // A proposed note on a configured source needs its source to check its staleness.
    expect(nf(project, "list")).toMatchObject({
      exit: 5,
      doc: { ok: false, error: { code: "SIGN_ON_FAILED" } },
    });
    expect(nf(project, "reject", id!)).toMatchObject({
      exit: 0,
      doc: { ok: true, note: { id, status: "rejected" } },
    });
    expect(readNote(id!).status).toBe("rejected");
    // The column note is still proposed; rejecting it too leaves nothing to check, so list needs no connection.
    const other = readNotes(dir).notes.find((f) => f.note.id !== id)!.note.id;
    nf(project, "reject", other);
    expect(
      nf(project, "list", "--status", "rejected")
        .doc.notes.map((x: Note) => x.id)
        .sort(),
    ).toEqual([id, other].sort());
    expect(nf(project, "list", "--status", "accepted").doc.notes).toEqual([]);

    expect(nf(project, "list", "--status", "maybe")).toMatchObject({
      exit: 2,
      doc: { error: { code: "USAGE" } },
    });
    expect(nf(project, "accept", id!)).toMatchObject({
      exit: 2,
      doc: { error: { code: "USAGE", message: expect.stringMatching(/--by/) } },
    });
    expect(nf(project, "reject", "../../nf")).toMatchObject({
      exit: 2,
      doc: {
        error: { code: "USAGE", message: expect.stringMatching(/no note/) },
      },
    });
    expect(nf(project, "frobnicate")).toMatchObject({
      exit: 2,
      doc: { error: { code: "USAGE" } },
    });

    writeFileSync(join(dir, "db", "junk.json"), "{");
    expect(nf(project, "check")).toMatchObject({
      exit: 1,
      doc: {
        ok: false,
        invalid: [
          { path: expect.stringMatching(/kept\/notes\/db\/junk\.json$/) },
        ],
      },
    });
  });

  it("lists who accepted each note: a person, or auto:<run id> for a note nf accepted when that run wrote it", async () => {
    const project = join(tmp, `project-auto${n}`);
    mkdirSync(project);
    // The notes are about source db, which this nf.yaml does not name, so list reads them without connecting.
    writeFileSync(
      join(project, "nf.yaml"),
      "sources:\n  other:\n    type: postgres\n    host: 127.0.0.1\n    port: 1\n    database: x\n    user: x\n    password: x\nnotes: kept/notes\n",
    );
    dir = join(project, "kept", "notes");
    const out = await run(
      opts(PROPOSE, source("db", table), { notesDir: dir }),
    );
    const [tableNote, columnNote] = out.envelope.result as string[];
    await acceptNote(dir, columnNote!, "Ada", ["db"], connect);
    const listed = nf(project, "list");
    expect(listed.exit).toBe(0);
    expect(listed.doc.unchecked).toEqual(["db"]);
    expect(
      Object.fromEntries(
        listed.doc.notes.map((x: Note) => [x.id, [x.status, x.accepted_by]]),
      ),
    ).toEqual({
      [tableNote!]: ["accepted", `auto:${out.envelope.run.id}`],
      [columnNote!]: ["accepted", "Ada"],
    });
  });
});

describe("notes as the agent's working memory (accept: auto)", () => {
  /** A run on a source that takes nf's default, notes.accept: auto. */
  const auto = (
    script: string,
    extra: Partial<RunOptions> = {},
    adapter: Fake | Fake[] = source("db", table),
  ) => run(opts(script, adapter, { notesDir: dir, ...extra }));
  const NOTE = `export default async () => {
  const rows = await sql\`SELECT status FROM orders GROUP BY status\`;
  return (await notes.propose({ table: "orders", column: "status", text: args.text ?? "status is open or shipped", evidence: [rows.ref] })).id;
}`;
  const UPDATE = `export default async () => {
  const rows = await sql\`SELECT status FROM orders GROUP BY status\`;
  return (await notes.update(args.id, { text: args.text, evidence: [rows.ref] })).id;
}`;
  const DELETE = `export default async () => (await notes.delete(args.id)).id;`;
  const ok = (out: Awaited<ReturnType<typeof run>>) => {
    expect(out.exit, JSON.stringify(out.envelope.error)).toBe(EXIT.ok);
    return out.envelope;
  };

  it("writes a note as accepted by auto:<run id> by default, in observe mode, and the next run sees it", async () => {
    const first = ok(await auto(NOTE));
    expect(first.run.mode).toBe("observe");
    const id = first.result as string;
    expect(first.notes).toEqual([id]);
    const note = readNote(id);
    expect(note).toMatchObject({
      status: "accepted",
      run: first.run.id,
      evidence: ["q1"],
      accepted_by: `auto:${first.run.id}`,
    });
    expect(Date.parse(note.accepted_at!)).not.toBeNaN();
    expect(ok(await auto(READ)).result).toEqual([
      {
        column: "status",
        text: "status is open or shipped",
        by: `auto:${first.run.id}`,
      },
    ]);
  });

  it("confirms a note proposed again: the same file, with the new run, evidence and accepted_at", async () => {
    const first = ok(await auto(NOTE));
    const before = readNote(first.result as string);
    const again = ok(await auto(NOTE));
    expect(again.result).toBe(first.result);
    expect(again.warnings ?? []).toEqual([]);
    expect(readNotes(dir).notes).toHaveLength(1);
    const after = readNote(first.result as string);
    expect(after).toMatchObject({
      run: again.run.id,
      accepted_by: `auto:${again.run.id}`,
    });
    expect(after.accepted_at! >= before.accepted_at!).toBe(true);
  });

  it("updates a note in place, with the new text, evidence, run and accepted_at, and keeps its id", async () => {
    const id = ok(await auto(NOTE)).result as string;
    const up = ok(
      await auto(UPDATE, {
        args: { id, text: "status is open, shipped or returned" },
      }),
    );
    expect(up.result).toBe(id);
    expect(up.notes).toEqual([id]);
    expect(readNotes(dir).notes).toHaveLength(1);
    expect(readNote(id)).toMatchObject({
      id,
      subject: { schema: "public", table: "orders", column: "status" },
      text: "status is open, shipped or returned",
      evidence: ["q1"],
      run: up.run.id,
      status: "accepted",
      accepted_by: `auto:${up.run.id}`,
    });
    // Proposing the new text confirms the updated note; proposing the old text writes a new note beside it.
    const same = await auto(NOTE, {
      args: { text: "status is open, shipped or returned" },
    });
    expect(ok(same).result).toBe(id);
    const old = ok(await auto(NOTE)).result as string;
    expect(old).not.toBe(id);
    expect(readNote(old).text).toBe("status is open or shipped");
    expect(readNote(id).text).toBe("status is open, shipped or returned");
  });

  it("deletes a note's file when the run returns, and the next run no longer sees it", async () => {
    const id = ok(await auto(NOTE)).result as string;
    const del = ok(await auto(DELETE, { args: { id } }));
    expect(del.result).toBe(id);
    expect(del.notes).toBeUndefined();
    expect(existsSync(fileOf(id))).toBe(false);
    expect(ok(await auto(READ)).result).toEqual([]);
  });

  it("changes nothing when the run fails, deletes included", async () => {
    const id = ok(await auto(NOTE)).result as string;
    const before = readFileSync(fileOf(id), "utf8");
    const out = await auto(
      `export default async () => {
  const rows = await sql\`SELECT status FROM orders\`;
  await notes.update(args.id, { text: "changed", evidence: [rows.ref] });
  await notes.delete(args.id);
  throw new Error("boom");
}`,
      { args: { id } },
    );
    expect(out.exit).toBe(EXIT.script);
    expect(readFileSync(fileOf(id), "utf8")).toBe(before);
  });

  it("applies a run's changes in order: a note proposed and deleted in one run is never written", async () => {
    const out = ok(
      await auto(`export default async () => {
  const rows = await sql\`SELECT status FROM orders\`;
  const { id } = await notes.propose({ table: "orders", text: "first", evidence: [rows.ref] });
  await notes.update(id, { text: "second", evidence: [rows.ref] });
  const gone = await notes.propose({ table: "orders", text: "gone", evidence: [rows.ref] });
  await notes.delete(gone.id);
  return id;
}`),
    );
    expect(out.notes).toEqual([out.result]);
    expect(readNotes(dir).notes.map((f) => f.note.text)).toEqual(["second"]);
  });

  it("refuses to update or delete a note a person accepted, with REFUSED, and leaves it as it is", async () => {
    const id = ok(await auto(NOTE)).result as string;
    await acceptNote(dir, id, "Ada", ["db"], connect);
    const before = readFileSync(fileOf(id), "utf8");
    for (const [script, args] of [
      [UPDATE, { id, text: "changed" }],
      [DELETE, { id }],
    ] as const) {
      const out = await auto(script, { args });
      expect(out.exit).toBe(EXIT.refused);
      expect(out.envelope.error).toMatchObject({
        code: "REFUSED",
        message: expect.stringMatching(
          /Ada accepted note .*because a person decided about it/,
        ),
        next: expect.stringMatching(/Leave this note as it is/),
      });
    }
    // Proposing the same text again keeps the person's note, with a warning.
    const again = ok(await auto(NOTE));
    expect(again.notes).toEqual([id]);
    expect(again.warnings).toContainEqual(
      expect.stringContaining(`${id} already exists with status accepted`),
    );
    expect(readFileSync(fileOf(id), "utf8")).toBe(before);
  });

  it("never writes again a note a person rejected, even after its columns change, and refuses to update or delete it", async () => {
    const id = ok(await auto(NOTE)).result as string;
    rejectNote(dir, id);
    for (const [script, args] of [
      [UPDATE, { id, text: "changed" }],
      [DELETE, { id }],
    ] as const) {
      const out = await auto(script, { args });
      expect(out.envelope.error).toMatchObject({
        code: "REFUSED",
        message: expect.stringMatching(/a person rejected note/),
      });
    }
    table.columns.push(col("total", 3));
    const again = ok(await auto(NOTE));
    expect(again.warnings).toContainEqual(
      expect.stringContaining(`${id} already exists with status rejected`),
    );
    expect(readNotes(dir).notes.map((f) => [f.note.id, f.note.status])).toEqual(
      [[id, "rejected"]],
    );
    // An update cannot write a rejected note's text into another note either.
    const other = ok(await auto(NOTE, { args: { text: "something else" } }))
      .result as string;
    const up = ok(
      await auto(UPDATE, {
        args: { id: other, text: "status is open or shipped" },
      }),
    );
    expect(up.warnings).toContainEqual(
      `field note ${other} was left as it is: a person rejected note ${id}, which says the same, so no run writes it again`,
    );
    expect(readNote(other).text).toBe("something else");
  });

  it("checks a person's decision again when the run returns: a change to a note accepted meanwhile is not written", async () => {
    const id = ok(await auto(NOTE)).result as string;
    const note = readNote(id);
    await acceptNote(dir, id, "Ada", ["db"], connect);
    const changed: Note = {
      ...note,
      text: "changed",
      status: "proposed",
      accepted_by: null,
      accepted_at: null,
    };
    const out = writeNotes(dir, [
      { op: "update", note: changed, accept: "auto" },
      { op: "delete", source: "db", id },
    ]);
    expect(out.written).toEqual([]);
    expect(out.deleted).toEqual([]);
    expect(out.skipped.map((s) => s.reason)).toEqual([
      `Ada accepted note ${id}, so no run changes or deletes it`,
      `Ada accepted note ${id}, so no run changes or deletes it`,
    ]);
    expect(readNote(id)).toMatchObject({ text: note.text, accepted_by: "Ada" });
  });

  it("lets a note go stale when its columns change, and an update confirms it on the current columns", async () => {
    const id = ok(await auto(NOTE)).result as string;
    table.columns[1] = col("status", 2, {
      type: "text",
      nativeType: "varchar",
    });
    expect(ok(await auto(READ)).result).toEqual([]);
    expect(readNote(id).status).toBe("stale");
    const up = ok(
      await auto(UPDATE, { args: { id, text: "status is a varchar now" } }),
    );
    expect(readNote(id)).toMatchObject({
      status: "accepted",
      accepted_by: `auto:${up.run.id}`,
      columns_digest: columnsDigest(table.columns, "status"),
    });
    expect(ok(await auto(READ)).result).toHaveLength(1);
  });

  /** Make the status column a varchar, so that a note about it goes stale; returns a function that changes it back. */
  const changeStatus = () => {
    const status = table.columns[1]!;
    table.columns[1] = col("status", 2, {
      type: "text",
      nativeType: "varchar",
    });
    return () => {
      table.columns[1] = status;
    };
  };

  for (const back of [false, true])
    it(`never rewrites, accepts or deletes a stale note a person accepted, when the columns ${back ? "change back" : "stay changed"}: a proposal of the same text is a note of its own`, async () => {
      const id = ok(await auto(NOTE)).result as string;
      await acceptNote(dir, id, "Ada", ["db"], connect);
      const restore = changeStatus();
      ok(await auto(READ));
      expect(readNote(id)).toMatchObject({
        status: "stale",
        accepted_by: "Ada",
      });
      if (back) restore();
      const ada = readFileSync(fileOf(id), "utf8");
      const first = ok(await auto(NOTE));
      const mine = first.result as string;
      expect(mine).not.toBe(id);
      expect(first.notes).toEqual([mine]);
      expect(readNote(mine)).toMatchObject({
        status: "accepted",
        accepted_by: `auto:${first.run.id}`,
      });
      // A later run confirms the run's own note, and still cannot reach the person's.
      const again = ok(await auto(NOTE));
      expect(again.result).toBe(mine);
      const del = await auto(DELETE, { args: { id } });
      expect(del.envelope.error).toMatchObject({
        code: "REFUSED",
        message: expect.stringMatching(/Ada accepted note/),
      });
      expect(readFileSync(fileOf(id), "utf8")).toBe(ada);
      expect(readNotes(dir).notes).toHaveLength(2);
    });

  it("refuses to update or delete a person's note in a run that proposed the same text first", async () => {
    const id = ok(await auto(NOTE)).result as string;
    await acceptNote(dir, id, "Bob", ["db"], connect);
    const before = readFileSync(fileOf(id), "utf8");
    for (const call of [
      `notes.update(id, { text: "changed", evidence: [rows.ref] })`,
      `notes.delete(id)`,
    ]) {
      const out = await auto(`export default async () => {
  const rows = await sql\`SELECT status FROM orders GROUP BY status\`;
  const { id } = await notes.propose({ table: "orders", column: "status", text: "status is open or shipped", evidence: [rows.ref] });
  return (await ${call}).id;
}`);
      expect(out.exit, call).toBe(EXIT.refused);
      expect(out.envelope.error).toMatchObject({
        code: "REFUSED",
        message: expect.stringMatching(/Bob accepted note/),
      });
    }
    expect(readFileSync(fileOf(id), "utf8")).toBe(before);
  });

  it("writes a run's update of a note on file whatever order it updates and proposes the note in", async () => {
    const SCRIPT = (calls: string) => `export default async () => {
  const rows = await sql\`SELECT status FROM orders GROUP BY status\`;
  const ev = [rows.ref];
  ${calls}
  return args.id;
}`;
    const P = (text: string) =>
      `await notes.propose({ table: "orders", column: "status", text: ${JSON.stringify(text)}, evidence: ev });`;
    const U = (text: string) =>
      `await notes.update(args.id, { text: ${JSON.stringify(text)}, evidence: ev });`;
    const A = "status is open or shipped";
    for (const [calls, texts] of [
      // An update, then a proposal of the new text.
      [U("B") + P("B"), ["B"]],
      // A proposal that confirms the note, then an update.
      [P(A) + U("B"), ["B"]],
      // An update, then a proposal of the old text, which is a note of its own beside the updated one.
      [U("B") + P(A), ["B", A]],
    ] as const) {
      rmSync(dir, { recursive: true, force: true });
      const id = ok(await auto(NOTE)).result as string;
      const out = ok(await auto(SCRIPT(calls), { args: { id } }));
      expect(out.warnings ?? [], calls).toEqual([]);
      expect(readNote(id).text, calls).toBe("B");
      expect(readNote(id).run).toBe(out.run.id);
      expect(
        readNotes(dir)
          .notes.map((f) => f.note.text)
          .sort(),
        calls,
      ).toEqual([...texts].sort());
      expect([...(out.notes ?? [])].sort()).toEqual(
        readNotes(dir)
          .notes.map((f) => f.note.id)
          .sort(),
      );
    }
  });

  it("gives a manual proposal its own id when an update left a note with that id saying something else", async () => {
    const manual = (script: string, extra: Partial<RunOptions> = {}) =>
      go(script, extra);
    const first = await manual(NOTE);
    const id = first.envelope.result as string;
    ok(await manual(UPDATE, { args: { id, text: "B" } }));
    expect(readNote(id)).toMatchObject({ text: "B", status: "proposed" });
    const again = ok(await manual(NOTE));
    const other = again.result as string;
    expect(other).not.toBe(id);
    expect(again.notes).toEqual([other]);
    expect(again.warnings ?? []).toEqual([]);
    expect(readNote(other)).toMatchObject({
      text: "status is open or shipped",
      status: "proposed",
    });
    // Proposing it once more finds that note instead of adding a copy.
    const third = ok(await manual(NOTE));
    expect(third.result).toBe(other);
    expect(readNotes(dir).notes).toHaveLength(2);
  });

  it("under manual, a proposal of a rejected note's text after its columns change waits as proposed for a person, as before", async () => {
    const id = (await go(NOTE)).envelope.result as string;
    rejectNote(dir, id);
    changeStatus();
    const again = ok(await go(NOTE));
    const other = again.result as string;
    expect(other).not.toBe(id);
    expect(readNote(id).status).toBe("rejected");
    expect(readNote(other)).toMatchObject({
      status: "proposed",
      accepted_by: null,
    });
    expect(ok(await go(READ)).result).toEqual([]);
  });

  it("refuses an id that is malformed, unknown or of another source, with BAD_ARGS", async () => {
    const id = ok(await auto(NOTE)).result as string;
    for (const bad of ["../../nf", "note_123", 7, "note_0123456789abcdef"]) {
      const out = await auto(DELETE, { args: { id: bad } });
      expect(out.envelope.error?.code, String(bad)).toBe("BAD_ARGS");
    }
    const other = await auto(
      `export const meta = { name: "t", description: "t", sources: "many" };
export default async () => (await source("other").notes.delete(args.id)).id;`,
      { args: { id } },
      [source("db", table), source("other", table)],
    );
    expect(other.envelope.error).toMatchObject({
      code: "BAD_ARGS",
      message: expect.stringMatching(/source other has no note/),
    });
    expect(existsSync(fileOf(id))).toBe(true);
  });

  it("checks an update's text and evidence as a proposal's, and counts one statement for it", async () => {
    const id = ok(await auto(NOTE)).result as string;
    const bad = await auto(
      `export default async () => notes.update(args.id, { text: "x", evidence: ["q9"] });`,
      { args: { id } },
    );
    expect(bad.envelope.error).toMatchObject({
      code: "BAD_ARGS",
      message: "notes.update: q9 is not an evidence entry of this run",
    });
    const up = ok(await auto(UPDATE, { args: { id, text: "y" } }));
    expect(up.budget.statements.spent).toBe(2);
  });

  it("writes an update on a source with accept: manual as proposed, for a person to accept", async () => {
    const ids = (await go(PROPOSE)).envelope.result as string[];
    const up = await go(UPDATE, { args: { id: ids[1], text: "changed" } });
    expect(up.exit, JSON.stringify(up.envelope.error)).toBe(EXIT.ok);
    expect(readNote(ids[1]!)).toMatchObject({
      text: "changed",
      status: "proposed",
      accepted_by: null,
      run: up.envelope.run.id,
    });
  });

  it("answers updates and deletes from the journal in a replay, which changes nothing", async () => {
    const runsDir = join(tmp, `runs${n}`);
    const id = ok(await auto(NOTE)).result as string;
    const script = `export default async () => {
  const rows = await sql\`SELECT status FROM orders\`;
  await notes.update(args.id, { text: "changed", evidence: [rows.ref] });
  return (await notes.delete(args.id)).id;
}`;
    const first = ok(await auto(script, { runsDir, args: { id } }));
    expect(existsSync(fileOf(id))).toBe(false);
    expect(ok(await auto(NOTE)).result).toBe(id);
    const before = readFileSync(fileOf(id), "utf8");
    const replayed = await run({
      script: opts(script, []).script,
      args: { id },
      sources: { db: { connect: () => Promise.reject(new Error("no")) } },
      runsDir,
      replay: first.run.id,
      notesDir: dir,
      progress: () => {},
    });
    expect(replayed.exit, JSON.stringify(replayed.envelope.error)).toBe(
      EXIT.ok,
    );
    expect(replayed.envelope.result).toBe(id);
    expect(replayed.envelope.notes).toEqual(first.notes);
    expect(readFileSync(fileOf(id), "utf8")).toBe(before);
  });

  it("refuses --by auto:... in nf notes accept, because that prefix marks a note a run may change", async () => {
    const id = ok(await auto(NOTE)).result as string;
    await expect(
      acceptNote(dir, id, "auto:run_x", ["db"], connect),
    ).rejects.toThrow(/kept for the runs/);
  });
});

describe("notes.accept in nf.yaml", () => {
  const write = (body: string) => {
    const file = join(tmp, `nf${++n}.yaml`);
    writeFileSync(
      file,
      `sources:\n  db:\n    type: postgres\n    host: h\n    database: d\n    user: u\n    password: p\n${body}`,
    );
    return file;
  };

  it("is absent by default, which means auto, and manual or auto as written, used without filling variables", () => {
    expect(resolveSource(loadConfig(write("")), "db").notes).toBeUndefined();
    expect(
      resolveSource(
        loadConfig(write("    notes:\n      accept: manual\n")),
        "db",
      ).notes,
    ).toEqual({ accept: "manual" });
    expect(
      resolveSource(loadConfig(write("    notes: { accept: auto }\n")), "db")
        .notes,
    ).toEqual({ accept: "auto" });
  });

  it("refuses any other shape with BAD_CONFIG", () => {
    for (const body of [
      "    notes: manual\n",
      "    notes:\n      accept: sometimes\n",
      "    notes:\n      accept: manual\n      by: me\n",
      "    notes:\n      accept: ${MODE:-manual}\n",
    ])
      expect(() => loadConfig(write(body)), body).toThrow(
        /notes takes one field, accept: auto or manual/,
      );
  });
});
