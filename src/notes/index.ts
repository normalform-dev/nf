// Field notes: what a run learned about one table or column of a source, kept as one JSON file per note in
// <source>/<id>.json in the notes folder (by default .nf/notes beside nf.yaml) and valid against spec/note.schema.json. Notes are
// the agent's working memory about a source: a run proposes, updates and deletes notes, which nf accepts on the run's behalf
// unless the source's nf.yaml asks for a person, who then accepts or rejects each with `nf notes`. A note a person accepted
// or rejected is never changed by a run, and a note goes stale when its subject's columns change.
// Whoever reads a note, a run or a command, recomputes its staleness and writes the status stale when it finds it.
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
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
 * back, the proposal gets the stale note's id again; placeProposal() says when it keeps that id.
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
 * person made, and a stale note stays stale, even if its columns change back, until a run updates it or proposes it
 * again. A run never does either to a stale note that a person accepted when the source accepts notes automatically;
 * under manual, a proposal on the columns as they were is written over the stale note as proposed, as writeProposed()
 * says.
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

/**
 * What a script passed to notes.propose, notes.update or notes.delete, with the source the prelude added. `action`
 * is absent for notes.propose; `id` names the note that notes.update or notes.delete changes.
 */
export interface NoteRequest {
  source: string;
  action?: unknown;
  id?: unknown;
  table?: unknown;
  column?: unknown;
  text?: unknown;
  evidence?: unknown;
}

/** The call a note request comes from, for messages. */
export type NoteCall = "notes.propose" | "notes.update" | "notes.delete";

const bad = (message: string, call: NoteCall = "notes.propose") =>
  new UsageError(`${call}: ${message}`, "BAD_ARGS");

/**
 * The most characters a note's text may have, as the maxLength of text in spec/note.schema.json. A run may write
 * one note per statement of its budget, so this bounds what a run can write to the notes folder.
 */
export const MAX_TEXT = 2000;

/** The shape of a note's id, as noteId() makes it. */
export const NOTE_ID = /^note_[0-9a-f]{16}$/;

/** The prefix of accepted_by for a note that nf accepted on behalf of a run, followed by the run's id. */
export const AUTO = "auto:";

/**
 * How a source's notes are accepted: auto, when the run that writes a note returns, or manual, by a person with
 * nf notes accept.
 */
export type AcceptPolicy = "auto" | "manual";

/** The evidence entries of a run, as the checks of a note read them. */
export type EvidenceView = readonly {
  ref: string;
  source: string;
  elapsed_ms?: number;
  error?: { code: string };
}[];

function checkText(text: unknown, call: NoteCall): string {
  if (typeof text !== "string" || !text.trim())
    throw bad("text is what the note says, as a non-empty string", call);
  if (text.length > MAX_TEXT)
    throw bad(
      `text has ${text.length} characters, and a note allows at most ${MAX_TEXT}`,
      call,
    );
  return text;
}

/**
 * Check the evidence refs of a note: a non-empty list of distinct refs, each of which names an evidence entry of
 * this run on the note's source that finished without an error, because only a call that returned its result can
 * support a note.
 */
function checkEvidence(
  refs: unknown,
  source: string,
  evidence: EvidenceView,
  call: NoteCall,
): string[] {
  if (!Array.isArray(refs) || !refs.length)
    throw bad(
      'evidence is a non-empty list of evidence refs of this run, such as ["q1"]',
      call,
    );
  const seen = new Set<string>();
  for (const ref of refs) {
    if (typeof ref !== "string" || !/^q[0-9]+$/.test(ref))
      throw bad(
        `${JSON.stringify(ref)} is not an evidence ref such as "q1"`,
        call,
      );
    if (seen.has(ref)) throw bad(`evidence lists ${ref} twice`, call);
    seen.add(ref);
    const ev = evidence.find((e) => e.ref === ref);
    if (!ev) throw bad(`${ref} is not an evidence entry of this run`, call);
    if (ev.source !== source)
      throw bad(
        `${ref} ran on source ${ev.source}, and the note is about source ${source}: its evidence must come from its own source`,
        call,
      );
    if (ev.error)
      throw bad(
        `${ref} failed with ${ev.error.code}, so it has no result that can support the note`,
        call,
      );
    if (ev.elapsed_ms === undefined)
      throw bad(
        `${ref} has not finished: await the call before naming it as evidence`,
        call,
      );
  }
  return refs as string[];
}

/** Check the id that notes.update or notes.delete names. The id is matched against the files, never joined into a path. */
export function checkId(id: unknown, call: NoteCall): string {
  if (typeof id !== "string" || !NOTE_ID.test(id))
    throw bad(
      `${JSON.stringify(id)} is not a note id such as "note_0123456789abcdef": take it from catalog.notes or from what notes.propose returned`,
      call,
    );
  return id;
}

/**
 * Check a proposal against the run, before anything is read: the table, column and text are non-empty strings,
 * the text has at most MAX_TEXT characters, and the evidence is a non-empty list of distinct refs, each of which
 * names an evidence entry of this run on the note's source that finished without an error. Throws BAD_ARGS otherwise.
 */
export function checkProposal(
  req: NoteRequest,
  evidence: EvidenceView,
): {
  source: string;
  table: string;
  column?: string;
  text: string;
  evidence: string[];
} {
  const { source, table, column } = req;
  if (typeof table !== "string" || !table)
    throw bad("table is the name of a table, as catalog.columns takes it");
  if (column !== undefined && (typeof column !== "string" || !column))
    throw bad("column, when given, is the name of one column of the table");
  const text = checkText(req.text, "notes.propose");
  return {
    source,
    table,
    ...(column !== undefined ? { column: column as string } : {}),
    text,
    evidence: checkEvidence(req.evidence, source, evidence, "notes.propose"),
  };
}

/** Check an update against the run, as checkProposal checks a proposal: the note's id, its new text and its new evidence. */
export function checkUpdate(
  req: NoteRequest,
  evidence: EvidenceView,
): { source: string; id: string; text: string; evidence: string[] } {
  const id = checkId(req.id, "notes.update");
  const text = checkText(req.text, "notes.update");
  return {
    source: req.source,
    id,
    text,
    evidence: checkEvidence(req.evidence, req.source, evidence, "notes.update"),
  };
}

/**
 * Why a run may not change or delete a note, or null when it may. A run may change a note that nobody has accepted
 * and one that nf accepted on behalf of a run, whose accepted_by starts with "auto:". A note that a person accepted
 * or rejected keeps that person's decision. That holds for a stale note too, because freshen() keeps accepted_by.
 */
export function heldByPerson(n: Note): string | null {
  if (n.status === "rejected")
    return `a person rejected note ${n.id}, so no run changes it, deletes it or writes it again`;
  if (n.accepted_by !== null && !n.accepted_by.startsWith(AUTO))
    return `${n.accepted_by} accepted note ${n.id}, so no run changes or deletes it`;
  return null;
}

/** Whether two notes say the same text about the same table or column. */
export const sameNote = (
  a: Pick<Note, "subject" | "text">,
  b: Pick<Note, "subject" | "text">,
) =>
  a.subject.schema === b.subject.schema &&
  a.subject.table === b.subject.table &&
  (a.subject.column ?? null) === (b.subject.column ?? null) &&
  a.text === b.text;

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
 * Rebuild the note that notes.update changes: the same id, source and subject, with the new text and evidence, the
 * updating run, and the digest of the subject's current columns, so that an update also confirms a stale note on
 * the columns as they are now. The note comes back as proposed; writeNotes() accepts it when the source accepts notes
 * automatically. A table or column that the catalog no longer has is BAD_ARGS, because the note can only be deleted.
 */
export async function rebuildNote(
  note: Note,
  u: { text: string; evidence: string[] },
  run: string,
  catalog: ColumnsReader,
): Promise<Note> {
  const { schema, table, column } = note.subject;
  const columns = await catalog.columns(`${schema}.${table}`);
  if (!columns.length)
    throw bad(
      `source ${note.source} has no table ${schema}.${table} any more: delete note ${note.id} instead`,
      "notes.update",
    );
  if (column !== undefined && !columns.some((c) => c.name === column))
    throw bad(
      `table ${schema}.${table} has no column ${column} any more: delete note ${note.id} instead`,
      "notes.update",
    );
  return {
    ...note,
    text: u.text,
    evidence: u.evidence,
    status: "proposed",
    run,
    accepted_by: null,
    accepted_at: null,
    columns_digest: columnsDigest(columns, column),
  };
}

/**
 * The id a proposal goes under. `known` is the run's view of its source's notes: those it changed, and the others as
 * they are on file. When the source accepts notes automatically, a known note that says the same text about the same
 * subject gives the proposal its id, so that proposing a note again confirms it instead of adding a copy, also after
 * notes.update changed its text and so left its id no longer the digest of what it says. A stale note that a person
 * accepted never gives its id, because no run changes it: the proposal is a note of its own. Under manual, a proposal
 * keeps the id it has always had. Either way, when a note that says something else, or a stale note of a person's
 * under auto, holds the proposal's id, the proposal goes under the first free id of a digest that also takes in a
 * counter.
 */
export function placeProposal(
  note: Note,
  known: readonly Note[],
  accept: AcceptPolicy,
): Note {
  const open = known.filter((n) => n.status !== "stale" || !heldByPerson(n));
  const same =
    accept === "auto"
      ? (open.find((n) => n.id === note.id && sameNote(n, note)) ??
        open.find((n) => sameNote(n, note)))
      : undefined;
  if (same) return { ...note, id: same.id };
  // Under manual, a note with the same id that says the same keeps it: writeProposed() keeps that note, or replaces
  // it when it is stale, as it always has. The ids tried after the proposal's own are the same for every run, so a
  // proposal made again finds the note an earlier run placed there.
  for (let k = 0; ; k++) {
    const placed =
      k === 0
        ? note
        : {
            ...note,
            id: noteId(
              note.source,
              note.subject,
              note.text,
              `${note.columns_digest}:${k}`,
            ),
          };
    const holder = known.find((n) => n.id === placed.id);
    if (!holder || (accept === "manual" && sameNote(holder, placed)))
      return placed;
  }
}

/** A note as nf accepts it on behalf of the run that wrote it, at `now`. */
export const autoAccepted = (n: Note, now: Date): Note => ({
  ...n,
  status: "accepted",
  accepted_by: `${AUTO}${n.run}`,
  accepted_at: now.toISOString(),
});

/** A change a run makes to its source's notes, kept until the run returns. */
export type NoteChange =
  | { op: "propose" | "update"; note: Note; accept: AcceptPolicy }
  | { op: "delete"; source: string; id: string };

/** Make a source's notes folder, and give the .nf folder that holds it, as the default .nf/notes, its .gitignore. */
function sourceFolder(dir: string, source: string): void {
  mkdirSync(join(dir, source), { recursive: true });
  writeNfGitignore(dirname(dir));
}

/**
 * Write the changes a run made to its notes, in order, when it returns. Each change is written on its own, so one
 * that cannot be written leaves the others as they are, and each is checked against the files as they are now,
 * because a person may have accepted, rejected, edited or deleted a note while the run ran.
 *
 * - A proposal on a source whose notes are accepted by a person is written as writeProposed() writes it.
 * - A proposal on a source that accepts notes automatically is written as accepted by "auto:<run id>" at `now`. An
 *   existing file with its id that says the same is written over when a run may change it, which confirms it
 *   again; one that a person accepted, stale or not, is kept. A note that a person rejected, with this id or with
 *   the same subject and text, is kept, and so is a file that now says something else.
 * - An update is written over its note, accepted as a proposal is, unless the note is gone, a person accepted or
 *   rejected it, or a person rejected a note that says the same.
 * - A delete removes its note's file, unless a person accepted or rejected the note. A note already gone is left so.
 *
 * Returns the ids written, the existing notes that were kept, the ids deleted, the changes skipped with the reason,
 * and the changes that could not be written, with the problem.
 */
export function writeNotes(
  dir: string,
  changes: readonly NoteChange[],
  now = new Date(),
): {
  written: string[];
  existing: Note[];
  deleted: string[];
  skipped: { id: string; reason: string }[];
  failed: { id: string; problem: string }[];
} {
  const written: string[] = [];
  const existing: Note[] = [];
  const deleted: string[] = [];
  const skipped: { id: string; reason: string }[] = [];
  const failed: { id: string; problem: string }[] = [];
  for (const c of changes) {
    const id = c.op === "delete" ? c.id : c.note.id;
    try {
      if (c.op === "propose" && c.accept === "manual") {
        const r = writeProposed(dir, [c.note]);
        written.push(...r.written);
        existing.push(...r.existing);
        failed.push(...r.failed);
        continue;
      }
      const source = c.op === "delete" ? c.source : c.note.source;
      const mine = readNotes(dir, source).notes;
      const found = mine.find((f) => f.note.id === id);
      if (c.op === "delete") {
        if (!found) continue;
        const held = heldByPerson(found.note);
        if (held) skipped.push({ id, reason: held });
        else {
          unlinkSync(found.path);
          deleted.push(id);
        }
        continue;
      }
      const problem = noteProblem(c.note);
      if (problem)
        throw new Error(`refusing to write an invalid note ${id}: ${problem}`);
      const rejected = mine.find(
        (f) => f.note.status === "rejected" && sameNote(f.note, c.note),
      );
      const accepted = c.accept === "auto" ? autoAccepted(c.note, now) : c.note;
      if (c.op === "update") {
        const held = found
          ? heldByPerson(found.note)
          : `note ${id} was deleted while the run ran`;
        if (held) skipped.push({ id, reason: held });
        else if (rejected)
          skipped.push({
            id,
            reason: `a person rejected note ${rejected.note.id}, which says the same, so no run writes it again`,
          });
        else {
          writeNote(found!.path, accepted);
          written.push(id);
        }
        continue;
      }
      if (rejected) existing.push(rejected.note);
      else if (!found) {
        sourceFolder(dir, source);
        writeFileSync(
          notePath(dir, c.note),
          `${JSON.stringify(accepted, null, 2)}\n`,
          { flag: "wx" },
        );
        written.push(id);
      } else if (!sameNote(found.note, c.note)) existing.push(found.note);
      else if (!heldByPerson(found.note)) {
        writeNote(found.path, accepted);
        written.push(id);
      } else existing.push(found.note);
    } catch (e) {
      failed.push({ id, problem: (e as Error).message });
    }
  }
  return { written, existing, deleted, skipped, failed };
}

/**
 * Write the notes a run proposed, when it ends, on a source whose notes a person accepts. A note is created where no file is. A note with the same id has the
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

/** The advice when nf notes accept meets a stale note: nothing on the command line can accept it. */
const STALE_NEXT =
  "Leave this note: a run that reads its subject again proposes a fresh note with notes.propose, and nf notes list shows each note's status.";

/** Find a note by its id among every source's notes. The id is matched against the files, never joined into a path. */
export function findNote(dir: string, id: string): NoteFile {
  const found = readNotes(dir).notes.find((f) => f.note.id === id);
  if (!found)
    throw new UsageError(
      `no note ${id} in ${dir}`,
      "USAGE",
      "Give the id of a note that nf notes list lists, and check that --notes-dir names the notes folder that holds it.",
    );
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
  // accepted_by that starts with auto: marks a note a run may change, so a person's name never does.
  if (by.startsWith(AUTO))
    throw new UsageError(
      `nf notes accept: --by names a person, and a name that starts with ${AUTO} is kept for the runs whose notes nf accepts automatically`,
    );
  const f = findNote(dir, id);
  const n = f.note;
  if (n.status === "stale")
    throw new UsageError(
      `note ${id} is stale: its subject's columns changed after it was proposed, so a run must propose it again`,
      "USAGE",
      STALE_NEXT,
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
      "USAGE",
      STALE_NEXT,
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
