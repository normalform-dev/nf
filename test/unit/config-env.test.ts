// nf reads the nearest .env, as python-dotenv's load_dotenv() does: from the current folder up through its parents,
// within the bounds of the search for nf.yaml, and a variable the environment already sets keeps its value.
// Every folder sits under os.tmpdir(), outside any repository, and each test makes the .git folders it needs.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { loadConfig, resolveSource } from "../../src/cli/config.js";

const tmp = mkdtempSync(join(tmpdir(), "nf-cfgenv-"));
const was = process.cwd();
afterAll(() => {
  process.chdir(was);
  rmSync(tmp, { recursive: true, force: true });
});
const VARS = ["NF_T_ENV_USER", "NF_T_ENV_PASS"];
afterEach(() => {
  process.chdir(was);
  for (const k of VARS) delete process.env[k];
});

const YAML =
  "sources:\n  db:\n    type: postgres\n    host: 127.0.0.1\n    database: x\n    user: ${NF_T_ENV_USER}\n    password: ${NF_T_ENV_PASS}\n";
const ENV = "NF_T_ENV_USER=alice\nNF_T_ENV_PASS='p w#1'\n";

/** Make the folders of a path under tmp, write the files given, and return the folder's path. */
function folder(rel: string, files: Record<string, string> = {}): string {
  const dir = join(tmp, rel);
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files))
    writeFileSync(join(dir, name), text);
  return dir;
}

/** In dir, load nf.yaml and resolve its one source, which is when ${NAME} is filled. */
function db(dir: string, config?: string) {
  process.chdir(dir);
  return resolveSource(loadConfig(config), "db");
}

describe("the nearest .env", () => {
  it("fills the variables nf.yaml names from a .env in the current folder", () => {
    const s = db(folder("here", { "nf.yaml": YAML, ".env": ENV }));
    expect(s.user).toBe("alice");
    expect(s.password).toBe("p w#1");
  });

  it("walks up to the repository root, and the nearest .env wins", () => {
    const root = folder("repo", { "nf.yaml": YAML, ".env": ENV });
    mkdirSync(join(root, ".git"));
    expect(db(folder("repo/a/b")).user).toBe("alice");
    for (const k of VARS) delete process.env[k];
    folder("repo/a", { ".env": "NF_T_ENV_USER=bob\nNF_T_ENV_PASS=x\n" });
    expect(db(folder("repo/a/b")).user).toBe("bob");
  });

  it("does not read a .env above the repository root", () => {
    folder("outer", { ".env": ENV });
    const root = folder("outer/repo", { "nf.yaml": YAML });
    mkdirSync(join(root, ".git"));
    expect(() => db(root)).toThrow(/NF_T_ENV_USER is not set/);
  });

  it("reads only the current folder outside a repository", () => {
    folder("loose", { "nf.yaml": YAML, ".env": ENV });
    const sub = folder("loose/sub");
    expect(() => db(sub, join(tmp, "loose", "nf.yaml"))).toThrow(
      /NF_T_ENV_USER is not set/,
    );
  });

  it("keeps a variable the environment already sets, even to the empty string", () => {
    process.env.NF_T_ENV_USER = "from-shell";
    process.env.NF_T_ENV_PASS = "";
    const dir = folder("shell-wins", { "nf.yaml": YAML, ".env": ENV });
    expect(() => db(dir)).toThrow(/NF_T_ENV_PASS is not set/);
    expect(process.env.NF_T_ENV_USER).toBe("from-shell");
  });
});
