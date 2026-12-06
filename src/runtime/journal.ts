// The run folder: the script that ran, the journal of every call and its answer, the envelope, and
// saved artifacts. Only the user can read it: folders 0700, files 0600. No credential is ever written.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { UsageError } from "./errors.js";

export interface JournalEntry {
  key: string;
  ref: string;
  kind: string;
  source: string;
  ran_at?: string;
  /** For sql and catalog: the time the call took, given to the script again when the call is answered from the journal. */
  elapsed_ms?: number;
  error?: Record<string, unknown>;
  [k: string]: unknown;
}

const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const RUN_ID = /^run_[0-9a-f]{8,32}$/;

export class RunFolder {
  readonly dir: string;
  constructor(
    runsDir: string,
    readonly id: string,
  ) {
    this.dir = join(resolve(runsDir), id);
    mkdirSync(join(this.dir, "artifacts"), { recursive: true, mode: 0o700 });
  }
  write(name: string, text: string) {
    writeFileSync(join(this.dir, name), text, { mode: 0o600 });
  }
  append(entry: JournalEntry) {
    appendFileSync(
      join(this.dir, "journal.jsonl"),
      `${JSON.stringify(entry)}\n`,
      { mode: 0o600 },
    );
  }
  /**
   * Write rows as newline-delimited JSON. A plain file name only: no path, no extension. `allow` is
   * given the file's size before anything is written, and throws to refuse it. Returns the bytes written.
   */
  saveArtifact(name: string, rows: unknown[], allow: (bytes: number) => void) {
    if (!PLAIN_NAME.test(name))
      throw new UsageError(
        `save: ${JSON.stringify(name)} is not a plain file name (letters, digits, _ and -)`,
        "BAD_ARTIFACT_NAME",
      );
    const text =
      rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : "");
    const bytes = Buffer.byteLength(text);
    allow(bytes);
    const path = join(this.dir, "artifacts", `${name}.ndjson`);
    writeFileSync(path, text, { mode: 0o600 });
    return { path, bytes };
  }
}

export interface EarlierRun {
  dir: string;
  entries: JournalEntry[];
  /** What the earlier run recorded about its sources, for a replay that connects to nothing. */
  sources: {
    name: string;
    card: unknown;
    identity: unknown;
    default?: boolean;
  }[];
}

/** Read an earlier run for --resume or --replay. */
export function readRun(
  runsDir: string,
  id: string,
  missingNext?: string,
): EarlierRun {
  if (!RUN_ID.test(id))
    throw new UsageError(`${JSON.stringify(id)} is not a run id`, "BAD_RUN_ID");
  const dir = join(resolve(runsDir), id);
  const file = join(dir, "journal.jsonl");
  if (!existsSync(dir))
    throw new UsageError(
      `run ${id} is not in ${runsDir}`,
      "NO_SUCH_RUN",
      missingNext,
    );
  const entries = existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as JournalEntry)
    : [];
  const sourcesFile = join(dir, "sources.json");
  const sources = existsSync(sourcesFile)
    ? JSON.parse(readFileSync(sourcesFile, "utf8"))
    : [];
  return { dir, entries, sources };
}
