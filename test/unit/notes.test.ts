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
import {
  acceptNote,
  checkNotes,
  columnsDigest,
  type Note,
  type NotesConnect,
  noteSearchRows,
  readNotes,
  rejectNote,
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

describe("nf notes", () => {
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
});
