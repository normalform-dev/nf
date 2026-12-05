// Names that Object.prototype holds, such as constructor, toString and __proto__, are names like any other: a
// configuration or a Toolbox file that does not define one does not have it, and one that defines it has it.
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadConfig, resolveSource } from "../../src/cli/config.js";
import { invokeTool, loadToolbox } from "../../src/toolbox/index.js";
import { toolsetTools } from "../../src/toolbox/tools.js";

const PROTO = ["constructor", "toString", "__proto__", "hasOwnProperty"];

describe("resolveSource with a name the configuration does not define", () => {
  const dir = mkdtempSync(join(tmpdir(), "nf-proto-"));
  const path = join(dir, "nf.yaml");
  writeFileSync(
    path,
    "sources:\n  shop:\n    type: postgres\n    host: 127.0.0.1\n    database: shop\n    user: nf_reader\n",
  );
  const cfg = loadConfig(path);
  for (const name of ["nosuch", ...PROTO])
    it(`refuses ${name} with NO_SOURCE`, () =>
      expect(() => resolveSource(cfg, name)).toThrow(
        expect.objectContaining({ code: "NO_SOURCE" }),
      ));
});

const SOURCE =
  "kind: source\nname: shop-pg\ntype: postgres\nhost: 127.0.0.1\nport: 54329\ndatabase: shop\nuser: nf_reader\npassword: x\n";
const TOOL = (name: string, source: string) =>
  `---\nkind: tool\nname: ${name}\ntype: postgres-sql\nsource: ${source}\ndescription: Counts the regions.\nstatement: SELECT count(*) AS n FROM regions\n`;
function file(text: string): string {
  const p = join(mkdtempSync(join(tmpdir(), "nf-tb-")), "tools.yaml");
  writeFileSync(p, text);
  return p;
}

describe("Toolbox names that match Object.prototype members", () => {
  it("refuses a tool whose source is an undefined name such as constructor", () => {
    for (const name of PROTO)
      expect(() =>
        loadToolbox([file(SOURCE + TOOL("regions", name))], {}),
      ).toThrow(new RegExp(`source ${name} is not defined`));
  });

  it("refuses to call a tool whose name the toolbox does not define, before anything signs on", async () => {
    const tb = loadToolbox([file(SOURCE + TOOL("regions", "shop-pg"))], {});
    for (const name of PROTO)
      await expect(invokeTool(tb, name, {})).rejects.toThrow(
        /there is no tool/,
      );
  });

  it("accepts a single tool, or source, named like a member of Object.prototype", () => {
    for (const name of PROTO) {
      const tb = loadToolbox([file(SOURCE + TOOL(name, "shop-pg"))], {});
      expect(Object.keys(tb.tools)).toEqual([name]);
      const own = loadToolbox(
        [file(SOURCE.replace("shop-pg", name) + TOOL("regions", name))],
        {},
      );
      expect(Object.keys(own.sources)).toEqual([name]);
    }
  });
});

describe("--toolset with a name Object.prototype holds", () => {
  const tb = loadToolbox(["test/fixtures/toolbox/tools.yaml"], {});
  for (const name of PROTO) {
    it(`${name} is an unknown toolset, a USAGE error`, () => {
      let err: unknown;
      try {
        toolsetTools(tb, name);
      } catch (e) {
        err = e;
      }
      expect((err as { code?: string }).code).toBe("USAGE");
      expect((err as Error).message).toMatch(/^no toolset /);
    });
  }
  it("an unknown plain name is a USAGE error (control)", () => {
    expect(() => toolsetTools(tb, "nosuch")).toThrow(/no toolset nosuch/);
  });
});

describe("--auth with a service named like a member of Object.prototype", () => {
  // The built CLI (test/unit/build.ts builds it), in a folder whose nf.yaml names no Toolbox file, so a service
  // that parseAuth accepts stops at the next check, which asks for one.
  const cli = join(
    fileURLToPath(new URL("../..", import.meta.url)),
    "dist",
    "src",
    "cli",
    "main.js",
  );
  const dir = mkdtempSync(join(tmpdir(), "nf-auth-"));
  writeFileSync(
    join(dir, "nf.yaml"),
    "sources:\n  db:\n    type: postgres\n    host: 127.0.0.1\n    port: 1\n    database: x\n    user: x\n    password: x\n",
  );
  writeFileSync(join(dir, "q.ts"), "export default async () => 1;\n");
  writeFileSync(join(dir, "token.txt"), "t\n");
  const env = { ...process.env };
  delete env.NF_CONFIG;
  const nf = (...auth: string[]) => {
    const r = spawnSync(
      process.execPath,
      [
        cli,
        "run",
        "q.ts",
        ...auth.flatMap((a) => ["--auth", a]),
        "--quiet",
        "--compact",
      ],
      { cwd: dir, encoding: "utf8", env },
    );
    return JSON.parse(r.stdout).error as { code: string; message: string };
  };
  for (const name of PROTO)
    it(`takes ${name} as a service given once`, () =>
      expect(nf(`${name}=token.txt`).message).toMatch(
        /need an MCP Toolbox file/,
      ));
  it("still refuses a service given twice", () => {
    expect(nf("toString=token.txt", "toString=token.txt").message).toBe(
      "--auth: toString is given twice. Run nf run --help.",
    );
    expect(nf("google=token.txt", "google=token.txt").message).toBe(
      "--auth: google is given twice. Run nf run --help.",
    );
  });
});
