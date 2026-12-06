// The SQLite example connector, installed as a package in a project outside the repository, as a user would
// install it: nf is built, the adapter kit and the connector are packed with npm pack, and both tarballs are
// installed together. The connector tests and the conformance gate both use it.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("../..", import.meta.url));
/** The built nf command. */
export const cli = join(root, "dist", "src", "cli", "main.js");

/**
 * Run fn while no other test file of this checkout packs. Test files run in parallel, and two builds
 * of the kit at once write the same files, so npm pack could read one half-written.
 */
function exclusive<T>(fn: () => T): T {
  const lock = join(
    tmpdir(),
    `nf-pack-${createHash("sha256").update(root).digest("hex").slice(0, 12)}.lock`,
  );
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (const t0 = Date.now(); ; ) {
    try {
      mkdirSync(lock);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      // A pack takes seconds, so a lock older than two minutes was left by a test run that died. Both limits stay
      // under the five minutes that the callers' beforeAll hooks allow.
      try {
        if (Date.now() - statSync(lock).mtimeMs > 120_000)
          rmSync(lock, { recursive: true, force: true });
      } catch {}
      if (Date.now() - t0 > 240_000)
        throw new Error(`waited four minutes for ${lock}`);
      Atomics.wait(pause, 0, 0, 200);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

/**
 * Pack nf itself, as built in dist, into packs and unpack the tarball into project/node_modules/normalform, where
 * an ES module project finds it by its package name. The project must sit inside the repository: nf's own
 * dependencies then resolve from the repository's node_modules, because npm install --offline of a package with
 * dependencies cannot rely on what CI's npm cache holds.
 */
export function installNf(project: string, packs: string): void {
  const target = join(project, "node_modules", "normalform");
  mkdirSync(target, { recursive: true });
  mkdirSync(packs, { recursive: true });
  const tarball = exclusive(
    () =>
      // --ignore-scripts skips the prepack build, which would delete and rewrite dist while other test files run
      // it; test/unit/build.ts has built it already.
      execFileSync(
        "npm",
        ["pack", "--silent", "--ignore-scripts", "--pack-destination", packs],
        { cwd: root, encoding: "utf8" },
      )
        .trim()
        .split("\n")
        .at(-1)!,
  );
  execFileSync("tar", [
    "-xzf",
    join(packs, tarball),
    "-C",
    target,
    "--strip-components=1",
  ]);
  writeFileSync(
    join(project, "package.json"),
    JSON.stringify({ name: "nf-library-user", private: true, type: "module" }),
  );
}

/**
 * Pack the kit and the connector into packs, and install both into project. Then write the shop into
 * project/shop.db, read-only, and an nf.yaml whose source shop loads the connector by its package name. The
 * nf command itself is built once for all test files, by test/unit/build.ts.
 */
export function installSqliteExample(project: string, packs: string): void {
  mkdirSync(project, { recursive: true });
  mkdirSync(packs, { recursive: true });
  const [kit, connector] = exclusive(() => {
    // npm pack builds the kit first (its prepack script).
    const pack = (folder: string) =>
      execFileSync("npm", ["pack", "--silent", "--pack-destination", packs], {
        cwd: join(root, folder),
        encoding: "utf8",
      })
        .trim()
        .split("\n")
        .at(-1)!;
    return [pack("packages/adapter-kit"), pack("examples/connectors/sqlite")];
  });
  writeFileSync(
    join(project, "package.json"),
    JSON.stringify({ name: "nf-connector-gate", private: true }),
  );
  execFileSync(
    "npm",
    [
      "install",
      "--offline",
      "--no-audit",
      "--no-fund",
      "--silent",
      join(packs, kit),
      join(packs, connector),
    ],
    { cwd: project, stdio: "ignore" },
  );
  execFileSync(
    process.execPath,
    [
      join(root, "examples", "connectors", "sqlite", "seed.mjs"),
      join(project, "shop.db"),
    ],
    { stdio: "ignore" },
  );
  // The connector reports a file this process can write as an identity that may write.
  chmodSync(join(project, "shop.db"), 0o444);
  writeFileSync(
    join(project, "nf.yaml"),
    "sources:\n  shop:\n    type: module\n    module: nf-connector-sqlite\n    file: ./shop.db\n    readOnlyAccount: true\n",
  );
}
