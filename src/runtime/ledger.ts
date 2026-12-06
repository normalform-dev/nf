// The ledger of applied tokens: ledger.jsonl in the runs directory, one JSON line per state an apply
// passes through. Before a change commits, its apply appends "applying"; after the commit or the rollback,
// "applied" or "rolled_back". The latest line of a token decides: "applying" or "applied" refuses it,
// "rolled_back" lets it be tried again. An "applying" line with nothing after it means that the process
// stopped between the two writes, or that the commit's outcome is unknown, so the change may have
// committed and the token stays refused until a person edits the file. A ledger may also read earlier
// files, such as ~/.nf/runs/ledger.jsonl from before #66 moved the default runs folder: a token that its
// own file does not list is decided by the latest line of the earlier files. nf appends only to its own file.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export type LedgerState = "applying" | "applied" | "rolled_back";
export interface LedgerLine {
  token: string;
  run: string;
  source: string;
  state: LedgerState;
  at: string;
}

/** A ledger line, and the file it was read from. */
export type FoundLine = LedgerLine & { file: string };

/** The latest line for a token in one ledger file, or undefined. Throws an Error naming a line that is not a ledger line. */
function latestIn(file: string, token: string): FoundLine | undefined {
  if (!existsSync(file)) return undefined;
  let found: FoundLine | undefined;
  readFileSync(file, "utf8")
    .split("\n")
    .forEach((text, i) => {
      if (!text.trim()) return;
      let line: Partial<LedgerLine>;
      try {
        line = JSON.parse(text);
      } catch {
        throw new Error(`line ${i + 1} of ${file} is not JSON`);
      }
      if (
        typeof line?.token !== "string" ||
        !["applying", "applied", "rolled_back"].includes(line.state as string)
      )
        throw new Error(
          `line ${i + 1} of ${file} is not a ledger line: it needs a token and a state of applying, applied or rolled_back`,
        );
      if (line.token === token) found = { ...(line as LedgerLine), file };
    });
  return found;
}

export class Ledger {
  readonly path: string;
  /** Ledger files that are read, never written, for a token that this ledger's own file does not list. */
  readonly earlier: string[];
  constructor(runsDir: string, earlier: string[] = []) {
    this.path = join(resolve(runsDir), "ledger.jsonl");
    this.earlier = earlier
      .map((f) => resolve(f))
      .filter((f) => f !== this.path);
  }
  /**
   * The latest line for a token in this ledger's own file, or else in the earlier files, or undefined. Throws an
   * Error naming the line when one is not a ledger line.
   */
  latest(token: string): FoundLine | undefined {
    let found = latestIn(this.path, token);
    for (const f of this.earlier) found ??= latestIn(f, token);
    return found;
  }
  append(line: Omit<LedgerLine, "at">) {
    appendFileSync(
      this.path,
      `${JSON.stringify({ ...line, at: new Date().toISOString() })}\n`,
      { mode: 0o600 },
    );
  }
}
