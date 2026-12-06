// Where nf keeps a project's data (#66): run folders, field notes and saved scripts default to .nf/ beside nf.yaml,
// each with an option, a variable and an nf.yaml field, in that order; .nf/.gitignore ignores all but notes and scripts;
// a notes/ or scripts/ folder from before is still used, with a warning; and a run kept in ~/.nf/runs before is
// named in the next of NO_SUCH_RUN. Like config-discovery.test.ts, this file builds the CLI into its own folder,
// and each nf command runs with HOME set to a temporary folder and none of nf's variables set. Nothing signs on:
// the one source is at port 1, which refuses at once.
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { earlierLedger, runsFolder } from "../../src/cli/folders.js";
import { NF_GITIGNORE } from "../../src/runtime/nf-dir.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
// The build sits inside the repository so that the CLI finds its packages in node_modules.
const build = mkdtempSync(join(root, ".nf-folders-"));
const cli = join(build, "src", "cli", "main.js");
// Outside any repository, so that git check-ignore reads only the repository this file makes.
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "nf-folders-")));
const home = join(tmp, "home");
afterAll(() => {
  rmSync(build, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

const SOURCE =
  "sources:\n  shop:\n    type: postgres\n    host: 127.0.0.1\n    port: 1\n    database: x\n    user: x\n    password: x\n";
const SCRIPT =
  'export const meta = { name: "q", description: "a saved script" };\nexport default async function () { return 1; }\n';

let n = 0;
/** A new project folder with nf.yaml (SOURCE and extra lines) and the files given. */
function project(extra = "", files: Record<string, string> = {}): string {
  const dir = join(tmp, `p${++n}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "nf.yaml"), SOURCE + extra);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

function nf(
  cwd: string,
  args: string[],
  env: Record<string, string> = {},
  compact = true,
) {
  const base: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
  };
  for (const k of [
    "NF_CONFIG",
    "NF_RUNS_DIR",
    "NF_NOTES_DIR",
    "NF_SCRIPTS_DIR",
  ])
    delete base[k];
  const r = spawnSync(
    process.execPath,
    [cli, ...args, ...(compact ? ["--compact"] : [])],
    { cwd, encoding: "utf8", env: { ...base, ...env } },
  );
  return {
    exit: r.status,
    stdout: r.stdout,
    stderr: r.stderr,
    doc: compact && r.stdout ? JSON.parse(r.stdout) : undefined,
  };
}

/** The lines of nf guide --offline that name the folders in effect. */
function guideFolders(cwd: string, args: string[] = [], env = {}) {
  const { stdout } = nf(cwd, ["guide", "--offline", ...args], env, false);
  const line = (label: string) =>
    new RegExp(`^- ${label}: (\\S+)`, "m").exec(stdout)?.[1];
  return {
    notes: line("Field notes"),
    runs: line("Runs folder"),
    // A project without saved scripts names their folder in this line.
    scripts:
      /^- Saved scripts: none yet\..* saves a run.s script in (.+)\.$/m.exec(
        stdout,
      )?.[1],
  };
}

beforeAll(() => {
  // Other files may have type errors while they are being edited; tsc still emits, so a failed build is tolerated.
  try {
    execFileSync(
      join(root, "node_modules", ".bin", "tsc"),
      ["-p", "tsconfig.build.json", "--outDir", build],
      { cwd: root, stdio: "ignore" },
    );
  } catch {}
  // tsc copies neither the prelude nor the surface (see scripts/copy-assets.mjs).
  copyFileSync(
    join(root, "src", "runtime", "prelude.js"),
    join(build, "src", "runtime", "prelude.js"),
  );
  mkdirSync(join(build, "src", "generated"), { recursive: true });
  copyFileSync(
    join(root, "src", "generated", "surface.json"),
    join(build, "src", "generated", "surface.json"),
  );
  expect(existsSync(cli)).toBe(true);
  mkdirSync(home);
}, 120_000);

describe("where nf keeps a project's data", () => {
  it("defaults runs, notes and scripts to .nf/ beside nf.yaml, and nf guide prints the resolved paths", () => {
    const p = project("", { "src/deep/.keep": "" });
    const sub = join(p, "src", "deep");
    // From a subfolder, outside a repository, nf reads only the current folder; --config names the project.
    const cfg = ["--config", join(p, "nf.yaml")];
    expect(nf(sub, ["scripts", ...cfg]).doc.dir).toBe(
      join(p, ".nf", "scripts"),
    );
    expect(nf(sub, ["runs", ...cfg]).doc.runsDir).toBe(join(p, ".nf", "runs"));
    expect(guideFolders(sub, cfg)).toEqual({
      notes: join(p, ".nf", "notes"),
      runs: join(p, ".nf", "runs"),
      scripts: join(p, ".nf", "scripts"),
    });
    // Without nf.yaml, the runs folder stays ~/.nf/runs.
    const empty = join(tmp, `empty${++n}`);
    mkdirSync(empty);
    expect(nf(empty, ["runs"]).doc.runsDir).toBe(join(home, ".nf", "runs"));
  });

  it("takes the option, then the variable, then the nf.yaml field: the field relative to nf.yaml, the others to the current folder", () => {
    const p = project(
      "runsDir: y-runs\nnotes: y-notes\nscriptsDir: y-scripts\n",
      { "sub/.keep": "" },
    );
    const sub = join(p, "sub");
    const cfg = ["--config", join(p, "nf.yaml")];
    expect(guideFolders(sub, cfg)).toEqual({
      notes: join(p, "y-notes"),
      runs: join(p, "y-runs"),
      scripts: join(p, "y-scripts"),
    });
    const env = {
      NF_RUNS_DIR: "e-runs",
      NF_NOTES_DIR: "e-notes",
      NF_SCRIPTS_DIR: "e-scripts",
    };
    expect(guideFolders(sub, cfg, env)).toEqual({
      notes: join(sub, "e-notes"),
      runs: join(sub, "e-runs"),
      scripts: join(sub, "e-scripts"),
    });
    expect(
      guideFolders(
        sub,
        [
          ...cfg,
          "--runs-dir",
          "o-runs",
          "--notes-dir",
          "o-notes",
          "--scripts-dir",
          "o-scripts",
        ],
        env,
      ),
    ).toEqual({
      notes: join(sub, "o-notes"),
      runs: join(sub, "o-runs"),
      scripts: join(sub, "o-scripts"),
    });
    expect(
      nf(sub, ["scripts", ...cfg, "--scripts-dir", "o-scripts"], env).doc.dir,
    ).toBe(join(sub, "o-scripts"));
    expect(nf(sub, ["scripts", ...cfg], env).doc.dir).toBe(
      join(sub, "e-scripts"),
    );
    expect(
      nf(sub, ["notes", "list", ...cfg, "--notes-dir", "o-notes"]).exit,
    ).toBe(0);
  });

  it("keeps using notes/ and scripts/ from before, with a warning once per command, on stderr or in the envelope", () => {
    const p = project("", {
      "scripts/q.ts": SCRIPT,
      "notes/shop/note_0123456789abcdef.json": "{}",
    });
    const list = nf(p, ["scripts"]);
    expect(list.exit).toBe(0);
    expect(list.doc.dir).toBe(join(p, "scripts"));
    expect(list.doc.scripts.map((s: { name: string }) => s.name)).toEqual([
      "q",
    ]);
    const lines = list.stderr.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(
      "the default folder of saved scripts is now .nf/scripts/",
    );
    expect(lines[0]).toContain('add "scriptsDir: scripts" to nf.yaml');
    // nf run puts the warnings in the envelope, and stdout holds that one document.
    const run = nf(p, ["run", "--script", "q", "--quiet"]);
    expect(run.doc.error.code).toBe("SIGN_ON_FAILED");
    expect(run.doc.warnings).toEqual([
      expect.stringContaining(
        "the default folder of field notes is now .nf/notes/",
      ),
      expect.stringContaining(
        "the default folder of saved scripts is now .nf/scripts/",
      ),
    ]);
    expect(run.stderr).not.toContain("the default folder");
    // When both folders exist the old one wins, and the warning says so.
    mkdirSync(join(p, ".nf", "scripts"), { recursive: true });
    const both = nf(p, ["scripts"]);
    expect(both.doc.dir).toBe(join(p, "scripts"));
    expect(both.stderr).toContain(
      `both ${join(p, "scripts")} and ${join(p, ".nf", "scripts")} exist`,
    );
    // A run that stops before it has an envelope, here for a script saved only in the new folder, still warns:
    // on stderr, and in the next of its error.
    writeFileSync(join(p, ".nf", "scripts", "fresh.ts"), SCRIPT);
    const missing = nf(p, ["run", "--script", "fresh", "--quiet"]);
    expect(missing.exit).toBe(2);
    expect(missing.doc.error.code).toBe("USAGE");
    expect(missing.doc.error.next).toContain(
      `both ${join(p, "scripts")} and ${join(p, ".nf", "scripts")} exist`,
    );
    expect(missing.stderr).toContain(
      `both ${join(p, "scripts")} and ${join(p, ".nf", "scripts")} exist`,
    );
    // A run that run() itself refuses still has an envelope, and the warnings are in it.
    for (const extra of [[], ["--no-journal"]]) {
      const resumed = nf(p, [
        "run",
        "--script",
        "q",
        "--resume",
        "run_0123456789ab",
        "--quiet",
        ...extra,
      ]);
      expect(resumed.doc.ok, extra.join(" ")).toBe(false);
      expect(
        [...(resumed.doc.warnings ?? []), resumed.stderr].join("\n"),
        extra.join(" "),
      ).toContain("the default folder of field notes is now .nf/notes/");
    }
    // A field that names the folder pins it, and the warning goes.
    writeFileSync(join(p, "nf.yaml"), `${SOURCE}scriptsDir: scripts\n`);
    const pinned = nf(p, ["scripts"]);
    expect(pinned.doc.dir).toBe(join(p, "scripts"));
    expect(pinned.stderr).toBe("");
    // nf moves and deletes nothing.
    expect(readdirSync(join(p, "scripts"))).toEqual(["q.ts"]);
  });

  it("leaves a project's own scripts/ and notes/ alone: only a folder that holds what nf wrote is used from before", () => {
    // A project's build scripts and its own notes, beside nf.yaml, as many projects have them.
    const p = project("", {
      "scripts/build.ts":
        'import fs from "node:fs";\nfs.rmSync("dist", { recursive: true, force: true });\n',
      "scripts/release.sh": "#!/bin/sh\n",
      "notes/todo.md": "# todo\n",
      "notes/shop/readme.txt": "not a field note\n",
      "q.ts": SCRIPT,
    });
    const list = nf(p, ["scripts"]);
    expect(list.exit).toBe(0);
    expect(list.doc.dir).toBe(join(p, ".nf", "scripts"));
    expect(list.doc.scripts).toEqual([]);
    expect(list.stderr).toBe("");
    expect(guideFolders(p, [])).toMatchObject({
      notes: join(p, ".nf", "notes"),
      scripts: join(p, ".nf", "scripts"),
    });
    const run = nf(p, ["run", "q.ts", "--quiet"]);
    expect(run.doc.error.code).toBe("SIGN_ON_FAILED");
    expect(run.doc.warnings ?? []).toEqual([]);
    // nf touches neither folder.
    expect(readdirSync(join(p, "scripts")).sort()).toEqual([
      "build.ts",
      "release.sh",
    ]);
  });

  it("says where runs from before are when a run id is not in the new runs folder", () => {
    const p = project();
    const earlier = join(home, ".nf", "runs");
    const id = "run_0123456789ab";
    mkdirSync(join(earlier, id), { recursive: true });
    const show = nf(p, ["runs", "show", id]);
    expect(show.doc.error.code).toBe("NO_SUCH_RUN");
    expect(show.doc.error.next).toContain(`--runs-dir ${earlier}`);
    const resume = nf(p, ["run", "--resume", id, "-", "--quiet"]);
    expect(resume.doc.error.code).toBe("NO_SUCH_RUN");
    expect(resume.doc.error.next).toContain(`--runs-dir ${earlier}`);
    const save = nf(p, ["scripts", "save", "x", "--from-run", id]);
    expect(save.doc.error.code).toBe("NO_SUCH_RUN");
    expect(save.doc.error.next).toContain(`--runs-dir ${earlier}`);
    const list = nf(p, ["runs"]);
    expect(list.doc.runs).toEqual([]);
    expect(list.stderr).toContain(`--runs-dir ${earlier}`);
    // A runs folder named on purpose gets the plain advice.
    const named = nf(p, ["runs", "show", id, "--runs-dir", "elsewhere"]);
    expect(named.doc.error.next).not.toContain(earlier);
    rmSync(join(home, ".nf"), { recursive: true, force: true });
  });

  it("reads the ledger in ~/.nf/runs as well when the runs folder is the new default", () => {
    const p = project();
    const cfg = { path: join(p, "nf.yaml"), toolboxOnly: false };
    const was = process.env.HOME;
    const before = process.env.NF_RUNS_DIR;
    delete process.env.NF_RUNS_DIR;
    process.env.HOME = home;
    try {
      const runs = runsFolder(undefined, cfg);
      expect(runs).toEqual({
        path: join(p, ".nf", "runs"),
        origin: "default",
      });
      expect(earlierLedger(runs)).toBeUndefined();
      const file = join(home, ".nf", "runs", "ledger.jsonl");
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, "");
      expect(earlierLedger(runs)).toBe(file);
      // A runs folder that is set, by any of the three, is the operator's choice and reads no other ledger.
      expect(earlierLedger(runsFolder("elsewhere", cfg))).toBeUndefined();
      expect(
        earlierLedger(runsFolder(undefined, { ...cfg, runsDir: join(p, "r") })),
      ).toBeUndefined();
    } finally {
      process.env.HOME = was;
      if (before !== undefined) process.env.NF_RUNS_DIR = before;
      rmSync(join(home, ".nf"), { recursive: true, force: true });
    }
  });
});

describe(".nf/.gitignore", () => {
  /** git with no global or system configuration, so that the developer's own excludes cannot change the answer. */
  const git = (cwd: string, args: string[]) =>
    spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: home,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    });
  /** true when git ignores the path, false when it does not; any other exit fails the test. */
  const ignored = (cwd: string, path: string) => {
    const r = git(cwd, ["check-ignore", "-q", path]);
    expect([0, 1], r.stderr).toContain(r.status);
    return r.status === 0;
  };

  it("ignores the runs, types, reports and token key, and commits notes and saved scripts", () => {
    const p = project("", { "q.ts": SCRIPT });
    expect(git(p, ["init", "-q"]).status).toBe(0);
    // The run fails to sign on after nf has made its run folder, which holds the script.
    nf(p, ["run", "q.ts", "--quiet"]);
    expect(readFileSync(join(p, ".nf", ".gitignore"), "utf8")).toBe(
      NF_GITIGNORE,
    );
    const id = readdirSync(join(p, ".nf", "runs")).find((f) =>
      f.startsWith("run_"),
    )!;
    expect(nf(p, ["scripts", "save", "saved", "--from-run", id]).doc).toEqual({
      ok: true,
      name: "saved",
      path: join(p, ".nf", "scripts", "saved.ts"),
    });
    // git check-ignore judges a path whether or not the file exists.
    for (const path of [
      `.nf/runs/${id}/script.ts`,
      ".nf/runs/ledger.jsonl",
      ".nf/token.key",
      ".nf/types/tables.d.ts",
      ".nf/conformance/shop.json",
    ])
      expect(ignored(p, path), path).toBe(true);
    for (const path of [
      ".nf/.gitignore",
      ".nf/scripts/saved.ts",
      ".nf/notes/shop/n_0123456789abcdef.json",
      // A notes folder of a source named runs is not a run folder.
      ".nf/notes/runs/n_0123456789abcdef.json",
    ])
      expect(ignored(p, path), path).toBe(false);
  });

  it("ignores a runs folder of any other name inside .nf", () => {
    for (const [extra, flag, dir] of [
      ["runsDir: .nf\n", [], ".nf"],
      ["runsDir: .nf/journal\n", [], ".nf/journal"],
      ["", ["--runs-dir", ".nf"], ".nf"],
    ] as const) {
      const p = project(extra, { "q.ts": SCRIPT });
      expect(git(p, ["init", "-q"]).status).toBe(0);
      nf(p, ["run", "q.ts", "--quiet", ...flag]);
      const id = readdirSync(join(p, dir)).find((f) => f.startsWith("run_"));
      expect(id, dir).toBeDefined();
      for (const f of ["script.ts", "result.json"])
        expect(ignored(p, `${dir}/${id}/${f}`), `${dir}/${id}/${f}`).toBe(true);
      expect(ignored(p, `${dir}/ledger.jsonl`)).toBe(true);
    }
  });

  it("never changes an existing .nf/.gitignore, such as the * that earlier versions wrote", () => {
    const p = project("", { "q.ts": SCRIPT, ".nf/.gitignore": "*\n" });
    nf(p, ["run", "q.ts", "--quiet"]);
    expect(existsSync(join(p, ".nf", "runs"))).toBe(true);
    expect(readFileSync(join(p, ".nf", ".gitignore"), "utf8")).toBe("*\n");
  });
});
