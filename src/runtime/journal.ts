// The run folder: the script that ran, the journal of every call and its answer, the envelope, and
// saved artifacts. Only the user can read it: folders 0700, files 0600. No credential is ever written.
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { DialectCard } from "../../spec/adapter.js";
import { UsageError } from "./errors.js";
import type { Envelope } from "./run.js";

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

interface RecordedSource {
  name: string;
  card: DialectCard;
  envelope?: Envelope["sources"][number];
  default?: boolean;
}

type SourceRef = Pick<RecordedSource, "envelope" | "default"> & {
  source: string;
};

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
  writeSources(sources: RecordedSource[]) {
    const refs = sources.map(({ name, card, ...run }) => {
      const text = JSON.stringify({ name, card }, null, 2);
      const source = createHash("sha256").update(text).digest("hex");
      const dir = join(dirname(this.dir), "sources", source);
      const file = join(dir, "source.json");
      if (!existsSync(file)) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        // Publish a complete snapshot even if two runs record it simultaneously.
        const tmp = join(dir, `${this.id}.tmp`);
        try {
          writeFileSync(tmp, text, { mode: 0o600 });
          renameSync(tmp, file);
        } finally {
          if (existsSync(tmp)) unlinkSync(tmp);
        }
      }
      return { source, ...run };
    });
    this.write("source-refs.json", JSON.stringify(refs, null, 2));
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
  sources: RecordedSource[];
}

/** Read an earlier run for --resume or --replay. */
export function readRun(
  runsDir: string,
  id: string,
  missingNext?: string,
  readSources = true,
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
  if (!readSources) return { dir, entries, sources: [] };
  const refs = join(dir, "source-refs.json");
  if (existsSync(refs)) {
    const sources = (JSON.parse(readFileSync(refs, "utf8")) as SourceRef[]).map(
      ({ source, envelope, default: isDefault }) => {
        if (typeof source !== "string" || !/^[0-9a-f]{64}$/.test(source))
          throw new UsageError(
            `run ${id} has an invalid source reference`,
            "NO_SUCH_RUN",
          );
        const file = join(runsDir, "sources", source, "source.json");
        if (!existsSync(file))
          throw new UsageError(
            `run ${id} needs the source snapshot at ${file}`,
            "NO_SUCH_RUN",
          );
        const { name, card } = JSON.parse(readFileSync(file, "utf8"));
        return { name, card, envelope, default: isDefault };
      },
    );
    return { dir, entries, sources };
  }
  // Older runs kept the full cards in the run folder.
  const sourcesFile = join(dir, "sources.json");
  const sources = existsSync(sourcesFile)
    ? JSON.parse(readFileSync(sourcesFile, "utf8"))
    : [];
  return { dir, entries, sources };
}
