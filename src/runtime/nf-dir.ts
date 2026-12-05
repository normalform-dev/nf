// The .nf folder beside nf.yaml holds what nf writes for a project: by default the run folders and the ledger, the
// field notes, the saved scripts and the types, and always the token key and the conformance reports. nf writes a
// .gitignore into it that names only what is generated or local to one machine, so that the token key and the
// journals' rows stay out of git even when the project's own .gitignore forgets .nf/, while field notes and saved
// scripts are committed with the project. Each path is anchored to .nf, so that a notes folder of a source named
// runs or types is not ignored with them.
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, sep } from "node:path";

/** The .gitignore nf writes into a .nf folder that has none. */
export const NF_GITIGNORE = `# Created by nf. Git ignores the files here that are generated or local to this machine: run
# folders and the ledger of applied tokens, generated types, conformance reports and the token key.
# Field notes (notes/) and saved scripts (scripts/) are not listed, so they are committed.
/runs/
/types/
/conformance/
/token.key
`;

/**
 * Write .gitignore into dir when dir is a folder named .nf and the file does not exist yet. An existing file is
 * never changed, so a project whose file holds the * that nf wrote before #66, or rules a team wrote, keeps it. A failure to write is
 * ignored: the file only guards against an accidental commit, and the caller's own write reports a folder nf cannot write to.
 */
export function writeNfGitignore(dir: string): void {
  if (basename(dir) !== ".nf") return;
  try {
    writeFileSync(join(dir, ".gitignore"), NF_GITIGNORE, { flag: "wx" });
  } catch {}
}

/** Create the .nf folder dir and its .gitignore. */
export function ensureNfDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeNfGitignore(dir);
}

/**
 * Give nfDir its .gitignore when dir, a folder nf has just created, is inside it. Only the .nf beside nf.yaml gets
 * the file, never a folder that --out or a runs folder chose elsewhere. The two are compared by real path, because a
 * path may name that .nf through a symbolic link. A missing nfDir means that dir is not inside it.
 */
export function ensureNfDirHolding(nfDir: string, dir: string): void {
  let inside: string;
  try {
    inside = relative(realpathSync(nfDir), realpathSync(dir));
  } catch {
    return;
  }
  if (inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside))
    ensureNfDir(nfDir);
}
