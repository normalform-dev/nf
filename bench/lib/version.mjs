// The version of the harness that wrote a results file, so that a rerun can be compared with the code that
// produced the original. The harness, the gold fixes and the dataset pins all live in the repository, so its git
// commit names them. `modified` says whether a tracked file differed from that commit when the run started; untracked
// files, such as the results the run itself writes, do not count. Outside a git checkout, commit and modified are null
// and only the package version is left.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export function harnessVersion(root) {
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  let commit = null;
  let modified = null;
  try {
    commit = git("rev-parse", "HEAD");
    modified = git("status", "--porcelain", "--untracked-files=no") !== "";
  } catch {
    // not a git checkout, or no git on this machine
  }
  let packageVersion = null;
  try {
    packageVersion = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version ?? null;
  } catch {
    // no package.json
  }
  return { commit, modified, package_version: packageVersion };
}
