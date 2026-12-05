// The ledger of applied tokens: ledger.jsonl in the runs directory, one JSON line per state an apply
// passes through. Before a change commits, its apply appends "applying"; after the commit or the rollback,
// "applied" or "rolled_back". The latest line of a token decides: "applying" or "applied" refuses it,
// "rolled_back" lets it be tried again. An "applying" line with nothing after it means that the process
// stopped between the two writes, or that the commit's outcome is unknown, so the change may have
// committed and the token stays refused until a person edits the file.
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

export class Ledger {
  readonly path: string;
  constructor(runsDir: string) {
    this.path = join(resolve(runsDir), "ledger.jsonl");
  }
  /** The latest line for a token, or undefined. Throws an Error naming the line when one is not a ledger line. */
  latest(token: string): LedgerLine | undefined {
    if (!existsSync(this.path)) return undefined;
    let found: LedgerLine | undefined;
    readFileSync(this.path, "utf8")
      .split("\n")
      .forEach((text, i) => {
        if (!text.trim()) return;
        let line: Partial<LedgerLine>;
        try {
          line = JSON.parse(text);
        } catch {
          throw new Error(`line ${i + 1} of ${this.path} is not JSON`);
        }
        if (
          typeof line?.token !== "string" ||
          !["applying", "applied", "rolled_back"].includes(line.state as string)
        )
          throw new Error(
            `line ${i + 1} of ${this.path} is not a ledger line: it needs a token and a state of applying, applied or rolled_back`,
          );
        if (line.token === token) found = line as LedgerLine;
      });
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
