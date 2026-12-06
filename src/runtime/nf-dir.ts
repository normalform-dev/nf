// The .nf folder beside nf.yaml holds what nf writes for a project: by default the run folders and the ledger, the
// field notes, the saved scripts and the types, and always the token key and the conformance reports. nf writes a
// .gitignore into it that ignores everything except itself, notes/ and saved scripts/, so that the token key and
// the journals' rows stay out of git even when the project's own .gitignore forgets .nf/, and so does a runs
// folder set anywhere else inside .nf or anything nf writes there later, while field notes and saved scripts are
// committed with the project. Each path is anchored to .nf, so that only the top-level notes/ and scripts/ are kept.
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, sep } from "node:path";

/** The .gitignore nf writes into a .nf folder that has none. */
export const NF_GITIGNORE = `# Created by nf. Git ignores everything here, such as run folders and the ledger of applied tokens,
# generated types, conformance reports and the token key, except this file, field notes (notes/) and
# saved scripts (scripts/), which are committed with the project.
/*
!/.gitignore
!/notes/
!/scripts/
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
