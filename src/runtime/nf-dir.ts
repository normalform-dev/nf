// The .nf folder beside nf.yaml holds what nf generates and what must not be committed: the token key, the
// conformance reports and, by default, the types. nf writes a .gitignore containing * into it, as pytest does in
// .pytest_cache, so that the token key stays out of git even when the project's own .gitignore forgets .nf/.
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

/**
 * Write .gitignore into dir when dir is a folder named .nf and the file does not exist yet. An existing file is
 * never changed, so a team that commits its conformance reports keeps the rules it wrote. A failure to write is
 * ignored: the file only guards against an accidental commit, and the caller's own write reports a folder nf cannot write to.
 */
export function writeNfGitignore(dir: string): void {
  if (basename(dir) !== ".nf") return;
  try {
    writeFileSync(join(dir, ".gitignore"), "# Created by nf automatically.\n*\n", { flag: "wx" });
  } catch {}
}

/** Create the .nf folder dir and its .gitignore. */
export function ensureNfDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeNfGitignore(dir);
}
