// The .nf folder beside nf.yaml holds what nf generates and what must not be committed: the token key, the
// conformance reports, by default the types, and a runs folder that nf.yaml places there. nf writes a .gitignore containing * into it, as pytest does in
// .pytest_cache, so that the token key stays out of git even when the project's own .gitignore forgets .nf/.
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, sep } from "node:path";

/**
 * Write .gitignore into dir when dir is a folder named .nf and the file does not exist yet. An existing file is
 * never changed, so a team that commits its conformance reports keeps the rules it wrote. A failure to write is
 * ignored: the file only guards against an accidental commit, and the caller's own write reports a folder nf cannot write to.
 */
export function writeNfGitignore(dir: string): void {
  if (basename(dir) !== ".nf") return;
  try {
    writeFileSync(
      join(dir, ".gitignore"),
      "# Created by nf automatically.\n*\n",
      { flag: "wx" },
    );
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
