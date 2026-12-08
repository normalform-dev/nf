// How nf finds nf.yaml without --config or NF_CONFIG (docs/design/config.md, "The gate, made precise"): it walks up
// from the current folder to the nearest folder that holds .git, reads only the current folder outside a
// repository, skips the home folder unless the walk starts there, and the nearest file wins. The letters (a) to (l)
// are the design's gate; (j) and (k) need PostgreSQL and are in test/pg/restricted.test.ts and test/pg/postgres.test.ts.
// Every folder sits under os.tmpdir(), outside any repository, and each test makes the .git folders or files it needs.
// Like cli2.test.ts, this file builds the CLI into its own folder, and each nf command runs with HOME set to a
// temporary folder and with NF_CONFIG and NF_RUNS_DIR removed, so that the developer's own setup cannot leak in.
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CODE_DOCS } from "../../src/runtime/hints.js";
import { NF_GITIGNORE } from "../../src/runtime/nf-dir.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
// The build sits inside the repository so that the CLI finds its packages in node_modules.
const build = mkdtempSync(join(root, ".nf-cfgdisc-"));
const cli = join(build, "src", "cli", "main.js");
// Not resolved with realpathSync: on macOS os.tmpdir() is under /var, a symbolic link to /private/var, which (e) needs.
const tmp = mkdtempSync(join(tmpdir(), "nf-cfgdisc-"));
/** The real path of tmp, which nf reports, because the current folder of a process is always a real path. */
const real = realpathSync(tmp);
const home = join(tmp, "home");
afterAll(() => {
  rmSync(build, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

/** nf.yaml with one source of this name. Port 1 refuses at once, and nothing here signs on. */
const source = (name: string) =>
  `sources:\n  ${name}:\n    type: postgres\n    host: 127.0.0.1\n    port: 1\n    database: x\n    user: x\n    password: x\n`;
const SAVED =
  'export const meta = { name: "q", description: "a saved script" };\nexport default async function () { return 1; }\n';

/** Make the folders of a path under tmp, write the files given, and return the folder's path. */
function folder(rel: string, files: Record<string, string> = {}): string {
  const dir = join(tmp, rel);
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

/** A repository root: a folder holding a .git folder, or a .git file as in a worktree or submodule. */
function repo(
  rel: string,
  files: Record<string, string> = {},
  gitFile = false,
): string {
  const dir = folder(rel, files);
  if (gitFile)
    writeFileSync(join(dir, ".git"), "gitdir: /elsewhere/.git/worktrees/x\n");
  else mkdirSync(join(dir, ".git"));
  return dir;
}

function nf(cwd: string, args: string[], env: Record<string, string> = {}) {
  const base: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
  };
  delete base.NF_CONFIG;
  delete base.NF_RUNS_DIR;
  const r = spawnSync(process.execPath, [cli, ...args, "--compact"], {
    cwd,
    encoding: "utf8",
    env: { ...base, ...env },
  });
  return {
    exit: r.status,
    stderr: r.stderr,
    doc: r.stdout ? JSON.parse(r.stdout) : undefined,
  };
}

/** The names and files of the sources nf sources lists in a folder. nf sources without --check signs on to nothing. */
const sources = (
  cwd: string,
  args: string[] = [],
  env: Record<string, string> = {},
) => {
  const { doc } = nf(cwd, ["sources", ...args], env);
  return doc.sources
    ? (doc.sources as { name: string; from: string }[]).map((s) => [
        s.name,
        s.from,
      ])
    : doc.error.code;
};

beforeAll(() => {
  // Other files may have type errors while they are being edited; tsc still emits, so a failed build is tolerated.
  try {
    execFileSync(
      join(root, "node_modules", ".bin", "tsc"),
      ["-p", "tsconfig.build.json", "--outDir", build],
      { cwd: root, stdio: "ignore" },
    );
  } catch {}
  // tsc copies neither the prelude nor the surface that nf mcp reads at start (see scripts/copy-assets.mjs).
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

describe("finding nf.yaml", () => {
  it("(a) finds the root's nf.yaml from a subfolder: nf scripts lists the root's scripts/, and nf sources reports the root's file", () => {
    repo("a", { "nf.yaml": source("db"), "scripts/q.ts": SAVED });
    const deep = folder("a/src/deep");
    const { exit, doc } = nf(deep, ["scripts"]);
    expect(exit).toBe(0);
    expect(doc.dir).toBe(join(real, "a", "scripts"));
    expect(doc.scripts.map((s: { name: string }) => s.name)).toEqual(["q"]);
    expect(sources(deep)).toEqual([["db", join(real, "a", "nf.yaml")]]);
  });

  it("(b) uses the nearest nf.yaml: sub/nf.yaml wins in sub/inner/", () => {
    repo("b", { "nf.yaml": source("top"), "sub/nf.yaml": source("nested") });
    expect(sources(folder("b/sub/inner"))).toEqual([
      ["nested", join(real, "b", "sub", "nf.yaml")],
    ]);
    expect(sources(folder("b/other"))).toEqual([
      ["top", join(real, "b", "nf.yaml")],
    ]);
  });

  it("(c) prefers nf.yaml to nf.yml in the same folder, in the current folder and in a parent", () => {
    const dir = repo("c", {
      "nf.yaml": source("yaml"),
      "nf.yml": source("yml"),
    });
    expect(sources(dir)).toEqual([["yaml", join(real, "c", "nf.yaml")]]);
    expect(sources(folder("c/sub"))).toEqual([
      ["yaml", join(real, "c", "nf.yaml")],
    ]);
    // nf.yml alone is found too.
    repo("c2", { "nf.yml": source("yml") });
    expect(sources(folder("c2/sub"))).toEqual([
      ["yml", join(real, "c2", "nf.yml")],
    ]);
  });

  for (const gitFile of [false, true]) {
    it(`(d) stops at the repository root when .git is a ${gitFile ? "file" : "folder"}: an nf.yaml above it is not found`, () => {
      const outer = folder(`d-${gitFile ? "file" : "folder"}`, {
        "nf.yaml": source("outside"),
      });
      repo(join(`d-${gitFile ? "file" : "folder"}`, "repo"), {}, gitFile);
      const { exit, doc } = nf(join(outer, "repo"), ["sources"]);
      expect(exit).toBe(2);
      expect(doc.error.code).toBe("NO_CONFIG");
      expect(doc.error.message).toContain("pass --config, or set NF_CONFIG");
      expect(
        sources(
          folder(join(`d-${gitFile ? "file" : "folder"}`, "repo", "src")),
        ),
      ).toBe("NO_CONFIG");
      // The folder that holds .git is the root: its own nf.yaml is found from a subfolder, which shows that a .git
      // file counts as a boundary and is not simply ignored.
      writeFileSync(join(outer, "repo", "nf.yaml"), source("inside"));
      expect(
        sources(
          folder(join(`d-${gitFile ? "file" : "folder"}`, "repo", "src")),
        ),
      ).toEqual([
        [
          "inside",
          join(real, `d-${gitFile ? "file" : "folder"}`, "repo", "nf.yaml"),
        ],
      ]);
    });
  }

  it("(e) skips the home folder unless the walk starts there, with HOME given as is, through a symbolic link and in another letter case", () => {
    // A home folder that is also a repository, as a dotfiles repository makes it, with an nf.yaml.
    const userHome = repo("e/home", { "nf.yaml": source("personal") });
    const sub = folder("e/home/project");
    const link = join(tmp, "e", "home-link");
    symlinkSync(userHome, link);
    // On macOS tmp is itself under a symbolic link, so HOME: userHome is not the real path either. On a
    // case-insensitive file system, as macOS has by default, HOME may also spell the folder in another letter case.
    const upper = join(tmp, "e", "HOME");
    for (const HOME of [
      userHome,
      link,
      ...(existsSync(upper) ? [upper] : []),
    ]) {
      expect(sources(sub, [], { HOME }), HOME).toBe("NO_CONFIG");
      expect(sources(userHome, [], { HOME }), HOME).toEqual([
        ["personal", join(real, "e", "home", "nf.yaml")],
      ]);
    }
  });

  it("(f) reads only the current folder outside a repository", () => {
    const parent = folder("f", { "nf.yaml": source("parent") });
    expect(sources(folder("f/child"))).toBe("NO_CONFIG");
    expect(sources(parent)).toEqual([["parent", join(real, "f", "nf.yaml")]]);
  });

  it("(g) --config and NF_CONFIG naming a missing file stop with NO_CONFIG, even when the walk would find nf.yaml", () => {
    repo("g", { "nf.yaml": source("db") });
    const sub = folder("g/sub");
    const missing = join(tmp, "g", "missing.yaml");
    for (const [args, env] of [
      [["--config", missing], {}],
      [[], { NF_CONFIG: missing }],
    ] as const) {
      const { exit, doc } = nf(sub, ["sources", ...args], env);
      expect(exit).toBe(2);
      expect(doc.error).toEqual({
        code: "NO_CONFIG",
        message: `config ${missing} not found`,
        next: CODE_DOCS.NO_CONFIG.next,
        see: "nf guide NO_CONFIG",
      });
    }
  });

  it("(h) adds --tools-file files to the root's nf.yaml from a subfolder, and refuses a Toolbox source that repeats a name", () => {
    const tools = readFileSync(
      join(root, "test", "fixtures", "toolbox", "tools.yaml"),
      "utf8",
    );
    repo("h", {
      "nf.yaml": source("db"),
      "sub/tools.yaml": tools,
      "sub/dup.yaml": tools.replaceAll("shop-pg", "db"),
    });
    const sub = folder("h/sub");
    expect(sources(sub, ["--tools-file", "tools.yaml"])).toEqual([
      ["db", join(real, "h", "nf.yaml")],
      ["shop-pg", join(real, "h", "sub", "tools.yaml")],
    ]);
    const { exit, doc } = nf(sub, ["sources", "--tools-file", "dup.yaml"]);
    expect(exit).toBe(2);
    expect(doc.error.code).toBe("BAD_CONFIG");
    expect(doc.error.message).toContain(
      `source db is also a source of ${join(real, "h", "nf.yaml")}`,
    );
    // Outside a repository, with no nf.yaml in the current folder, the Toolbox file is the whole configuration.
    const alone = folder("h-alone", { "tools.yaml": tools });
    expect(sources(alone, ["--tools-file", "tools.yaml"])).toEqual([
      ["shop-pg", join(real, "h-alone", "tools.yaml")],
    ]);
  });

  it("(i) nf runs needs no config outside a repository, and uses the runsDir of the root's nf.yaml from a subfolder", () => {
    const empty = folder("i-empty");
    expect(nf(empty, ["runs"]).doc).toEqual({
      runsDir: join(home, ".nf", "runs"),
      runs: [],
    });
    expect(
      nf(empty, ["runs"], { NF_RUNS_DIR: join(tmp, "i-env") }).doc,
    ).toEqual({ runsDir: join(tmp, "i-env"), runs: [] });
    // A current folder that was removed after the shell entered it: process.cwd() fails, and nf runs still works.
    const gone = folder("i-gone");
    const env: Record<string, string | undefined> = {
      ...process.env,
      HOME: home,
    };
    delete env.NF_CONFIG;
    delete env.NF_RUNS_DIR;
    const r = spawnSync(
      "/bin/sh",
      [
        "-c",
        'cd "$1" && rmdir "$1" && exec "$2" "$3" runs --compact',
        "sh",
        gone,
        process.execPath,
        cli,
      ],
      { encoding: "utf8", env },
    );
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({
      runsDir: join(home, ".nf", "runs"),
      runs: [],
    });
    repo("i", { "nf.yaml": `${source("db")}runsDir: kept-runs\n` });
    expect(nf(folder("i/sub/deeper"), ["runs"]).doc).toEqual({
      runsDir: join(real, "i", "kept-runs"),
      runs: [],
    });
  });

  it("does not count a .git in the home folder as a repository root: a folder under it in no repository of its own reads only itself", () => {
    // A dotfiles repository in the home folder, an nf.yaml in projects/, and two projects: bar is no repository, foo is one.
    const userHome = repo("hg/home", {
      "projects/nf.yaml": source("projects"),
      "projects/bar/src/x": "",
      "projects/foo/nf.yaml": source("foo"),
      "projects/foo/src/x": "",
    });
    mkdirSync(join(userHome, "projects", "foo", ".git"));
    const HOME = userHome;
    expect(
      sources(join(userHome, "projects", "bar", "src"), [], { HOME }),
    ).toBe("NO_CONFIG");
    expect(sources(join(userHome, "projects"), [], { HOME })).toEqual([
      ["projects", join(real, "hg", "home", "projects", "nf.yaml")],
    ]);
    // A repository below the home folder still finds its root's nf.yaml from a subfolder.
    expect(
      sources(join(userHome, "projects", "foo", "src"), [], { HOME }),
    ).toEqual([
      ["foo", join(real, "hg", "home", "projects", "foo", "nf.yaml")],
    ]);
  });

  it("nf mcp reads nf.yaml only in the folder it starts in, and with only --tools-file serves the Toolbox files alone", () => {
    const tools = readFileSync(
      join(root, "test", "fixtures", "toolbox", "tools.yaml"),
      "utf8",
    );
    const top = repo("mcp", {
      "nf.yaml": source("db"),
      "sub/tools.yaml": tools,
    });
    const sub = join(top, "sub");
    const mcp = (cwd: string, args: string[] = []) => {
      const env: Record<string, string | undefined> = {
        ...process.env,
        HOME: home,
      };
      delete env.NF_CONFIG;
      delete env.NF_RUNS_DIR;
      // An empty stdin ends the session at once, after the server has said what it serves.
      const r = spawnSync(
        process.execPath,
        [cli, "mcp", "--no-journal", ...args],
        { cwd, input: "", encoding: "utf8", env },
      );
      return { exit: r.status, stderr: r.stderr };
    };
    expect(mcp(top)).toEqual({
      exit: 0,
      stderr: expect.stringContaining("serving db on stdio"),
    });
    const below = mcp(sub);
    expect(below.exit).toBe(2);
    expect(below.stderr).toContain(
      "NO_CONFIG: no nf.yaml or nf.yml in this folder: pass --config, or set NF_CONFIG",
    );
    expect(mcp(sub, ["--tools-file", "tools.yaml"])).toEqual({
      exit: 0,
      stderr: expect.stringContaining("serving shop-pg on stdio"),
    });
    expect(mcp(sub, ["--config", join(top, "nf.yaml")])).toEqual({
      exit: 0,
      stderr: expect.stringContaining("serving db on stdio"),
    });
    // The other commands still find the root's nf.yaml from the same folder.
    expect(sources(sub)).toEqual([["db", join(real, "mcp", "nf.yaml")]]);
  });

  it("writes .nf/.gitignore when the runs folder is inside the .nf beside nf.yaml, and nowhere else", () => {
    const script =
      'export const meta = { name: "q", description: "q" };\nexport default async function () { return 1; }\n';
    const inside = repo("runs-in", {
      "nf.yaml": `${source("db")}runsDir: .nf/runs\n`,
      "src/q.ts": script,
    });
    // The run fails to sign on at port 1, after nf has made its runs folder.
    nf(join(inside, "src"), ["run", "q.ts", "--quiet"]);
    expect(existsSync(join(inside, ".nf", "runs"))).toBe(true);
    expect(readFileSync(join(inside, ".nf", ".gitignore"), "utf8")).toBe(
      NF_GITIGNORE,
    );
    const outside = repo("runs-out", {
      "nf.yaml": `${source("db")}runsDir: kept-runs\n`,
      "src/q.ts": script,
    });
    nf(join(outside, "src"), ["run", "q.ts", "--quiet"]);
    expect(existsSync(join(outside, "kept-runs"))).toBe(true);
    expect(existsSync(join(outside, "kept-runs", ".gitignore"))).toBe(false);
    expect(existsSync(join(outside, ".nf"))).toBe(false);
  });

  it("(l) nf help prints the new --config default", () => {
    // Help prints on stdout, wrapped as each command's help wraps it, so white space is compared as single spaces.
    const help = (cmd: string) =>
      spawnSync(process.execPath, [cli, "help", cmd], {
        cwd: home,
        encoding: "utf8",
        env: { PATH: process.env.PATH, HOME: home },
      }).stdout.replace(/\s+/g, " ");
    expect(help("run")).toContain(
      "--config <file> The configuration file. (default: $NF_CONFIG, then the nearest nf.yaml or nf.yml from the current folder up to the repository root; env NF_CONFIG)",
    );
    expect(help("types")).toContain(
      "--out <dir> Where nf types writes its three files. (default: .nf/types in the folder that holds nf.yaml)",
    );
    expect(help("types")).toContain(
      "--scripts <dir> The folder of scripts that the generated tsconfig.json checks. (default: The saved scripts folder that nf scripts reads: $NF_SCRIPTS_DIR, then scriptsDir in nf.yaml, then .nf/scripts beside nf.yaml)",
    );
    expect(help("run")).toContain(
      "no nf.yaml or nf.yml is found, the Toolbox files are the whole configuration",
    );
    expect(help("mcp")).toContain(
      "Without --config or NF_CONFIG it reads nf.yaml only in the folder it starts in, not its parents",
    );
    // nf mcp's own option list must not contradict its summary: its --config default is its start folder, and its
    // --mode takes observe or propose only.
    expect(help("mcp")).toContain(
      "--config <file> The configuration file. (default: $NF_CONFIG, then nf.yaml or nf.yml in the folder nf mcp starts in, not its parents; env NF_CONFIG)",
    );
    expect(help("mcp")).not.toContain("up to the repository root");
    expect(help("mcp")).toContain(
      "--mode <mode> The highest mode the run tool allows, observe or propose; apply stops nf mcp with USAGE, because the server never applies a change. (default: observe)",
    );
    expect(help("mcp")).not.toContain("propose or apply");
    expect(help("run")).toContain(
      "--mode <mode> The mode the run starts in: observe, propose or apply. (default: observe)",
    );
    // nf --help states both rules, as the hand-written help did before the options table.
    const top = spawnSync(process.execPath, [cli, "--help"], {
      cwd: home,
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: home },
    }).stdout.replace(/\s+/g, " ");
    expect(top).toContain(
      "Without --config or NF_CONFIG, nf reads the nearest nf.yaml or nf.yml from the current folder up to the repository root, and nf mcp reads only the folder it starts in.",
    );
    // Eleven nf processes in a row outlast the default 5 s on a busy CI runner.
  }, 30_000);
});
