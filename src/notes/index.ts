// Field notes: what a run learned about one table or column of a source, kept as one JSON file per note in
// <source>/<id>.json in the notes folder (by default .nf/notes beside nf.yaml) and valid against spec/note.schema.json. A run proposes a note, a
// person accepts or rejects it with `nf notes`, and a note goes stale when its subject's columns change.
// Whoever reads a note, a run or a command, recomputes its staleness and writes the status stale when it finds it.
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import type { CatalogColumn } from "../../spec/adapter.js";
import { UsageError } from "../runtime/errors.js";
import { writeNfGitignore } from "../runtime/nf-dir.js";

export type NoteStatus = "proposed" | "accepted" | "rejected" | "stale";
export const STATUSES: readonly NoteStatus[] = [
  "proposed",
  "accepted",
  "rejected",
  "stale",
];

/** A field note, as spec/note.schema.json describes it. */
export interface Note {
  id: string;
  source: string;
  subject: { schema: string; table: string; column?: string };
  text: string;
  evidence: string[];
  status: NoteStatus;
  run: string;
  accepted_by: string | null;
  accepted_at: string | null;
  columns_digest: string;
}

/** A note file as it was read: the note and where it lives. */
export interface NoteFile {
  note: Note;
  path: string;
}

/** A file in the notes folder that is not a valid note, and why. Such a file is never served. */
export interface InvalidNote {
  path: string;
  problem: string;
}

/** A row of catalog.notes(table): an accepted note that is not stale. */
export interface CatalogNote {
  id: string;
  schema: string;
  table: string;
  column: string | null;
  text: string;
  accepted_by: string;
  accepted_at: string;
}

/** A row of catalog.search of kind "note", as docs/design/phase3.md defines the search rows. */
export interface NoteSearchRow {
  source: string;
  kind: "note";
  schema: string;
  table: string;
  column: string | null;
  text: string;
}

/** The part of an adapter that staleness needs: the columns of a table, as catalog.columns returns them. */
export interface ColumnsReader {
  columns(table: string): Promise<CatalogColumn[]>;
}

const KEYS: (keyof CatalogColumn)[] = [
  "schema",
  "table",
  "name",
  "position",
  "type",
  "nativeType",
  "scale",
  "nullable",
  "default",
  "primaryKey",
];

/**
 * The digest of a subject's columns, exactly as the columns_digest description of spec/note.schema.json says:
 * the hex SHA-256 of the JSON text of the subject's catalog.columns rows (every column for a table note, only
 * that column's row for a column note), in position order, with each row's keys in CatalogColumn's order.
 */
export function columnsDigest(
  rows: readonly CatalogColumn[],
  column?: string,
): string {
  const mine = rows
    .filter((r) => column === undefined || r.name === column)
    .sort((a, b) => a.position - b.position);
  const ordered = mine.map((r) =>
    Object.fromEntries(KEYS.map((k) => [k, r[k]])),
  );
  return createHash("sha256").update(JSON.stringify(ordered)).digest("hex");
}

/**
 * A note's id: a digest of its source, subject, text and columns digest. The same proposal on the same columns
 * gets the same id, so a run that proposes a note again finds the existing file instead of adding a copy, and
 * the same text proposed after the columns changed gets a new id beside the stale one. When the columns change
 * back, the proposal gets the stale note's id again, and writeProposed() replaces the stale note with it.
 */
export function noteId(
  source: string,
  subject: Note["subject"],
  text: string,
  digest: string,
): string {
  const h = createHash("sha256")
    .update(
      JSON.stringify([
        source,
        subject.schema,
        subject.table,
        subject.column ?? null,
        text,
        digest,
      ]),
    )
    .digest("hex");
  return `note_${h.slice(0, 16)}`;
}

let validator: ValidateFunction | undefined;
/** The validator of spec/note.schema.json, read the first time a note is checked. */
const validate = () =>
  (validator ??= new Ajv2020({ strict: false, allErrors: true }).compile(
    JSON.parse(
      readFileSync(
        new URL("../../spec/note.schema.json", import.meta.url),
        "utf8",
      ),
    ) as object,
  ));

/** What is wrong with a note, or null when it is valid against spec/note.schema.json. */
export function noteProblem(note: unknown): string | null {
  const v = validate();
  return v(note)
    ? null
    : (v.errors ?? [])
        .map((e) => `${e.instancePath || "/"} ${e.message}`)
        .join("; ");
}

/**
 * Read the notes of a project, or of one source. A file is a note only when it is valid against the schema and
 * sits at <source>/<id>.json for its own source and id; any other .json file in a source's folder is reported as
 * invalid and never served. A missing notes folder holds no notes.
 */
export function readNotes(
  dir: string,
  source?: string,
): { notes: NoteFile[]; invalid: InvalidNote[] } {
  const notes: NoteFile[] = [];
  const invalid: InvalidNote[] = [];
  if (!existsSync(dir)) return { notes, invalid };
  const sources =
    source !== undefined
      ? [source]
      : readdirSync(dir, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => d.name)
          .sort();
  for (const s of sources) {
    const folder = join(dir, s);
    if (!existsSync(folder)) continue;
    for (const f of readdirSync(folder)
      .filter((x) => x.endsWith(".json"))
      .sort()) {
      const path = join(folder, f);
      let note: unknown;
      try {
        note = JSON.parse(readFileSync(path, "utf8"));
      } catch (e) {
        invalid.push({ path, problem: `not JSON: ${(e as Error).message}` });
        continue;
      }
      const problem = noteProblem(note);
      if (problem)
        invalid.push({ path, problem: `not a valid note: ${problem}` });
      else if ((note as Note).source !== s || `${(note as Note).id}.json` !== f)
        invalid.push({
          path,
          problem: `a note must sit at <source>/<id>.json for its own source and id`,
        });
      else notes.push({ note: note as Note, path });
    }
  }
  return { notes, invalid };
}

/** Where a note's file goes. */
export const notePath = (dir: string, note: Pick<Note, "source" | "id">) =>
  join(dir, note.source, `${note.id}.json`);

/** Write a note over its file. The note is checked against the schema first, so an invalid note is never written. */
export function writeNote(path: string, note: Note): void {
  const problem = noteProblem(note);
  if (problem)
    throw new Error(`refusing to write an invalid note ${note.id}: ${problem}`);
  writeFileSync(path, `${JSON.stringify(note, null, 2)}\n`);
}

/**
 * Recompute the staleness of notes, and write the status stale to the file of each note whose subject's columns
 * no longer match its digest. Only proposed and accepted notes go stale: a rejected note keeps the decision a
 * person made, and a stale note stays stale until a run proposes it again, even if its columns change back. Such a
 * proposal has the stale note's id, and writeProposed() writes it over the stale note as proposed.
 * `columnsOf` reads a table's columns, given as "schema.table"; each table is read once per call.
 * Returns the notes that this call found stale.
 */
export async function freshen(
  files: NoteFile[],
  columnsOf: (table: string) => Promise<CatalogColumn[]>,
): Promise<Note[]> {
  const tables = new Map<string, Promise<CatalogColumn[]>>();
  const found: Note[] = [];
  for (const f of files) {
    const n = f.note;
    if (n.status !== "proposed" && n.status !== "accepted") continue;
    const table = `${n.subject.schema}.${n.subject.table}`;
    if (!tables.has(table)) tables.set(table, columnsOf(table));
    if (
      columnsDigest(await tables.get(table)!, n.subject.column) ===
      n.columns_digest
    )
      continue;
    n.status = "stale";
    writeNote(f.path, n);
    found.push(n);
  }
  return found;
}

/**
 * The answer to catalog.notes(table) in a run: the accepted notes about the table and its columns that are not
 * stale, the table's own notes first. The table is named as catalog.columns takes it, and its schema and name are
 * read from the columns it returns, so a table the catalog does not know has no notes. Staleness is recomputed
 * first, and a note found stale is written as stale and not served.
 */
export async function notesAbout(
  dir: string,
  source: string,
  table: string,
  catalog: ColumnsReader,
): Promise<{ rows: CatalogNote[]; invalid: InvalidNote[] }> {
  const columns = await catalog.columns(table);
  const { notes, invalid } = readNotes(dir, source);
  if (!columns.length) return { rows: [], invalid };
  const { schema, table: name } = columns[0]!;
  const mine = notes.filter(
    (f) => f.note.subject.schema === schema && f.note.subject.table === name,
  );
  await freshen(mine, async () => columns);
  const rows = mine
    .map((f) => f.note)
    .filter((n) => n.status === "accepted")
    .sort(
      (a, b) =>
        (a.subject.column ?? "").localeCompare(b.subject.column ?? "") ||
        a.id.localeCompare(b.id),
    )
    .map((n) => ({
      id: n.id,
      schema: n.subject.schema,
      table: n.subject.table,
      column: n.subject.column ?? null,
      text: n.text,
      accepted_by: n.accepted_by!,
      accepted_at: n.accepted_at!,
    }));
  return { rows, invalid };
}

/**
 * The accepted, non-stale notes of one source as rows for catalog.search, which matches its text against their
 * text. Staleness is recomputed first, reading each subject table's columns once through `catalog`, and a note
 * found stale is written as stale and left out. Invalid note files are left out and returned beside the rows, so
 * the caller can warn about them. Like catalog.notes, this sends no statement of the script's own; the caller
 * decides how the rows count against the run's meters.
 */
export async function noteSearchRows(
  dir: string,
  source: string,
  catalog: ColumnsReader,
): Promise<{ rows: NoteSearchRow[]; invalid: InvalidNote[] }> {
  const { notes, invalid } = readNotes(dir, source);
  await freshen(notes, (t) => catalog.columns(t));
  const rows = notes
    .map((f) => f.note)
    .filter((n) => n.status === "accepted")
    .map((n) => ({
      source,
      kind: "note" as const,
      schema: n.subject.schema,
      table: n.subject.table,
      column: n.subject.column ?? null,
      text: n.text,
    }));
  return { rows, invalid };
}

/** What a script passed to notes.propose, with the source the prelude added. */
export interface NoteRequest {
  source: string;
  table?: unknown;
  column?: unknown;
  text?: unknown;
  evidence?: unknown;
}

const bad = (message: string) =>
  new UsageError(`notes.propose: ${message}`, "BAD_ARGS");

/**
 * The most characters a note's text may have, as the maxLength of text in spec/note.schema.json. A run may propose
 * one note per statement of its budget, so this bounds what a run can write to the notes folder.
 */
export const MAX_TEXT = 2000;

/**
 * Check a proposal against the run, before anything is read: the table, column and text are non-empty strings,
 * the text has at most MAX_TEXT characters, and the evidence is a non-empty list of distinct refs, each of which
 * names an evidence entry of this run on the note's source that finished without an error, because only a call
 * that returned its result can support a note. Throws BAD_ARGS otherwise.
 */
export function checkProposal(
  req: NoteRequest,
  evidence: readonly {
    ref: string;
    source: string;
    elapsed_ms?: number;
    error?: { code: string };
  }[],
): {
  source: string;
  table: string;
  column?: string;
  text: string;
  evidence: string[];
} {
  const { source, table, column, text } = req;
  if (typeof table !== "string" || !table)
    throw bad("table is the name of a table, as catalog.columns takes it");
  if (column !== undefined && (typeof column !== "string" || !column))
    throw bad("column, when given, is the name of one column of the table");
  if (typeof text !== "string" || !text.trim())
    throw bad("text is what the note says, as a non-empty string");
  if (text.length > MAX_TEXT)
    throw bad(
      `text has ${text.length} characters, and a note allows at most ${MAX_TEXT}`,
    );
  const refs = req.evidence;
  if (!Array.isArray(refs) || !refs.length)
    throw bad(
      'evidence is a non-empty list of evidence refs of this run, such as ["q1"]',
    );
  const seen = new Set<string>();
  for (const ref of refs) {
    if (typeof ref !== "string" || !/^q[0-9]+$/.test(ref))
      throw bad(`${JSON.stringify(ref)} is not an evidence ref such as "q1"`);
    if (seen.has(ref)) throw bad(`evidence lists ${ref} twice`);
    seen.add(ref);
    const ev = evidence.find((e) => e.ref === ref);
    if (!ev) throw bad(`${ref} is not an evidence entry of this run`);
    if (ev.source !== source)
      throw bad(
        `${ref} ran on source ${ev.source}, and the note is about source ${source}: its evidence must come from its own source`,
      );
    if (ev.error)
      throw bad(
        `${ref} failed with ${ev.error.code}, so it has no result that can support the note`,
      );
    if (ev.elapsed_ms === undefined)
      throw bad(
        `${ref} has not finished: await the call before naming it as evidence`,
      );
  }
  return {
    source,
    table,
    ...(column !== undefined ? { column: column as string } : {}),
    text,
    evidence: refs as string[],
  };
}

/**
 * Build a proposed note from a checked proposal: read the table's columns to learn the subject as the catalog
 * stores it and the columns digest. A table the catalog does not know, or a column it does not have, is BAD_ARGS.
 */
export async function buildNote(
  p: ReturnType<typeof checkProposal>,
  run: string,
  catalog: ColumnsReader,
): Promise<Note> {
  const columns = await catalog.columns(p.table);
  if (!columns.length) throw bad(`source ${p.source} has no table ${p.table}`);
  if (p.column !== undefined && !columns.some((c) => c.name === p.column))
    throw bad(
      `table ${p.table} has no column ${p.column}. Its columns: ${columns.map((c) => c.name).join(", ")}`,
    );
  const subject = {
    schema: columns[0]!.schema,
    table: columns[0]!.table,
    ...(p.column !== undefined ? { column: p.column } : {}),
  };
  const digest = columnsDigest(columns, p.column);
  return {
    id: noteId(p.source, subject, p.text, digest),
    source: p.source,
    subject,
    text: p.text,
    evidence: p.evidence,
    status: "proposed",
    run,
    accepted_by: null,
    accepted_at: null,
    columns_digest: digest,
  };
}

/**
 * Write the notes a run proposed, when it ends. A note is created where no file is. A note with the same id has the
 * same subject, text and columns, so an existing proposed, accepted or rejected note, and whatever a person decided
 * about it, is kept. An existing stale note is replaced by the new proposal, because its columns have changed back
 * to the ones the proposal was checked against, and a person reviews it again. Each note is written on its own, so
 * a note that cannot be written leaves the others as they are. Returns the ids written, the existing notes that were
 * kept, and the notes that could not be written, with the reason.
 */
export function writeProposed(
  dir: string,
  notes: Note[],
): {
  written: string[];
  existing: Note[];
  failed: { id: string; problem: string }[];
} {
  const written: string[] = [];
  const existing: Note[] = [];
  const failed: { id: string; problem: string }[] = [];
  for (const note of notes) {
    try {
      const problem = noteProblem(note);
      if (problem)
        throw new Error(
          `refusing to write an invalid note ${note.id}: ${problem}`,
        );
      mkdirSync(join(dir, note.source), { recursive: true });
      // A notes folder inside a .nf folder, as the default .nf/notes is, gives that .nf its .gitignore.
      writeNfGitignore(dirname(dir));
      try {
        writeFileSync(
          notePath(dir, note),
          `${JSON.stringify(note, null, 2)}\n`,
          { flag: "wx" },
        );
        written.push(note.id);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        const found = readNotes(dir, note.source).notes.find(
          (f) => f.note.id === note.id,
        );
        if (!found)
          throw new Error(
            `${notePath(dir, note)} exists and is not a valid note`,
          );
        if (found.note.status === "stale") {
          writeNote(found.path, note);
          written.push(note.id);
        } else existing.push(found.note);
      }
    } catch (e) {
      failed.push({ id: note.id, problem: (e as Error).message });
    }
  }
  return { written, existing, failed };
}

// ------------------------------------------------------------------ nf notes

/** A source's catalog for the notes commands, closed when the command is done. */
export type NotesConnect = (
  source: string,
) => Promise<ColumnsReader & { close(): Promise<void> }>;

/** Find a note by its id among every source's notes. The id is matched against the files, never joined into a path. */
export function findNote(dir: string, id: string): NoteFile {
  const found = readNotes(dir).notes.find((f) => f.note.id === id);
  if (!found) throw new UsageError(`no note ${id} in ${dir}`);
  return found;
}

/**
 * Recompute the staleness of every note, connecting once to each source that has notes. The notes of a source
 * that nf.yaml does not name keep the status they have, and the source is listed as unchecked.
 */
export async function checkNotes(
  dir: string,
  configured: readonly string[],
  connect: NotesConnect,
): Promise<{
  notes: Note[];
  invalid: InvalidNote[];
  stale: string[];
  unchecked: string[];
}> {
  const { notes, invalid } = readNotes(dir);
  const stale: string[] = [];
  const unchecked: string[] = [];
  for (const source of [...new Set(notes.map((f) => f.note.source))]) {
    const mine = notes.filter(
      (f) =>
        f.note.source === source &&
        (f.note.status === "proposed" || f.note.status === "accepted"),
    );
    if (!configured.includes(source)) {
      unchecked.push(source);
      continue;
    }
    if (!mine.length) continue;
    const catalog = await connect(source);
    try {
      for (const n of await freshen(mine, (t) => catalog.columns(t)))
        stale.push(n.id);
    } finally {
      await catalog.close();
    }
  }
  return { notes: notes.map((f) => f.note), invalid, stale, unchecked };
}

/**
 * Accept a note on behalf of a person. Its staleness is checked against the source first: a stale note is refused,
 * because what it says may no longer hold, and a run must propose it again. Accepting writes accepted_by and accepted_at.
 */
export async function acceptNote(
  dir: string,
  id: string,
  by: string,
  configured: readonly string[],
  connect: NotesConnect,
  now = new Date(),
): Promise<Note> {
  if (!by.trim())
    throw new UsageError(
      "nf notes accept: --by names the person who accepts the note",
    );
  const f = findNote(dir, id);
  const n = f.note;
  if (n.status === "stale")
    throw new UsageError(
      `note ${id} is stale: its subject's columns changed after it was proposed, so a run must propose it again`,
    );
  if (!configured.includes(n.source))
    throw new UsageError(
      `note ${id} is about source ${n.source}, which nf.yaml does not name, so its staleness cannot be checked`,
      "NO_SOURCE",
    );
  const catalog = await connect(n.source);
  let digest: string;
  try {
    digest = columnsDigest(
      await catalog.columns(`${n.subject.schema}.${n.subject.table}`),
      n.subject.column,
    );
  } finally {
    await catalog.close();
  }
  if (digest !== n.columns_digest) {
    // A rejected note keeps its status; any other is now stale.
    if (n.status !== "rejected") writeNote(f.path, { ...n, status: "stale" });
    throw new UsageError(
      `note ${id} is stale: its subject's columns changed after it was proposed, so a run must propose it again`,
    );
  }
  const accepted: Note = {
    ...n,
    status: "accepted",
    accepted_by: by,
    accepted_at: now.toISOString(),
  };
  writeNote(f.path, accepted);
  return accepted;
}

/** Reject a note on behalf of a person. It needs no connection: a rejected note is never served, stale or not. */
export function rejectNote(dir: string, id: string): Note {
  const f = findNote(dir, id);
  const rejected: Note = {
    ...f.note,
    status: "rejected",
    accepted_by: null,
    accepted_at: null,
  };
  writeNote(f.path, rejected);
  return rejected;
}
