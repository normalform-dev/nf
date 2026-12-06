// The nf command line, second set: the help text states the defaults in the order the code applies them, an
// unknown command or a leading option is a usage error before any config is looked for, a missing NF_CONFIG
// file never falls back to ./nf.yaml, --compact holds for every document, and nf.yaml's url and ssl are checked.
// This file builds the CLI into its own folder rather than using the dist that test/unit/build.ts builds once per session.
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type Config,
  resolveSource,
  type SourceConfig,
} from "../../src/cli/config.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
// The build sits inside the repository so that the CLI finds pg and the other packages in node_modules.
const build = mkdtempSync(join(root, ".nf-cli2-"));
const cli = join(build, "src", "cli", "main.js");
const tmp = mkdtempSync(join(tmpdir(), "nf-cli2-"));
afterAll(() => {
  rmSync(build, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

// Port 1 refuses at once, so a command that gets past the config fails on sign-on.
const SOURCE =
  "sources:\n  db:\n    type: postgres\n    host: 127.0.0.1\n    port: 1\n    database: x\n    user: x\n    password: x\n";

describe("nf command line", () => {
  const empty = join(tmp, "empty");
  const withConfig = join(tmp, "with-config");
  const script = join(tmp, "s.ts");
  const config = join(withConfig, "nf.yaml");
  beforeAll(() => {
    // Other files may have type errors while they are being edited; tsc still emits, so a failed build is tolerated.
    try {
      execFileSync(
        join(root, "node_modules", ".bin", "tsc"),
        ["-p", "tsconfig.build.json", "--outDir", build],
        { cwd: root, stdio: "ignore" },
      );
    } catch {}
    // tsc does not copy the prelude, which the runtime reads at run time (see scripts/copy-assets.mjs).
    copyFileSync(
      join(root, "src", "runtime", "prelude.js"),
      join(build, "src", "runtime", "prelude.js"),
    );
    expect(existsSync(cli)).toBe(true);
    mkdirSync(empty);
    mkdirSync(withConfig);
    writeFileSync(config, SOURCE);
    writeFileSync(
      script,
      'export const meta = { name: "s", description: "s" };\nexport default async function () { return 1; }\n',
    );
  }, 120_000);

  /** Run nf in a folder with NF_CONFIG and NF_RUNS_DIR removed from the environment, unless env sets them. */
  function nf(cwd: string, args: string[], env: Record<string, string> = {}) {
    const base = { ...process.env };
    delete base.NF_CONFIG;
    delete base.NF_RUNS_DIR;
    const r = spawnSync(process.execPath, [cli, ...args], {
      cwd,
      encoding: "utf8",
      env: { ...base, ...env },
    });
    // Help prints text on stdout, which is no JSON document.
    const doc = r.stdout.trimStart().startsWith("{")
      ? JSON.parse(r.stdout)
      : undefined;
    return { exit: r.status, stdout: r.stdout, stderr: r.stderr, doc };
  }

  describe("help", () => {
    it("lists the --config and --runs-dir defaults in the order the code applies them, on stdout", () => {
      const { stdout, exit } = nf(empty, ["help", "run"]);
      expect(exit).toBe(0);
      const text = stdout.replace(/\s+/g, " ");
      expect(text).toContain(
        "--config <file> The configuration file. (default: $NF_CONFIG, then the nearest nf.yaml or nf.yml from the current folder up to the repository root; env NF_CONFIG)",
      );
      expect(text).toContain(
        "(default: $NF_RUNS_DIR, then runsDir in nf.yaml, then .nf/runs beside nf.yaml, or ~/.nf/runs when there is no nf.yaml; env NF_RUNS_DIR)",
      );
    });

    it("puts runs under $NF_RUNS_DIR ahead of runsDir in the config", () => {
      const dir = join(tmp, "runs-order");
      writeFileSync(join(`${dir}.yaml`), `${SOURCE}runsDir: from-config\n`);
      const fromEnv = join(dir, "from-env");
      const { doc } = nf(tmp, ["run", script, "--config", `${dir}.yaml`], {
        NF_RUNS_DIR: fromEnv,
      });
      expect(doc.error.code).toBe("SIGN_ON_FAILED");
      expect(existsSync(fromEnv)).toBe(true);
      expect(existsSync(join(tmp, "from-config"))).toBe(false);
    });
  });

  describe("the command", () => {
    for (const args of [
      ["bogus"],
      ["--config", config, "run", script],
      ["--compact", "catalog"],
    ]) {
      it(`refuses ${JSON.stringify(args)} as USAGE that names the commands, before any config is looked for`, () => {
        // In a folder with no nf.yaml and no NF_CONFIG, loading a config first would report NO_CONFIG instead.
        const { exit, doc } = nf(empty, args);
        expect(exit).toBe(2);
        expect(doc).toEqual({
          ok: false,
          error: {
            code: "USAGE",
            message: expect.stringMatching(
              /Commands: run, check, catalog, types.*Run nf --help\.$/,
            ),
            next: expect.any(String),
            see: "nf guide USAGE",
          },
        });
      });
    }

    it("passes the raise site's own next into the failure document: bare nf points to nf guide, NO_CONFIG gives a minimal nf.yaml", () => {
      const bare = nf(empty, []);
      expect(bare.exit).toBe(2);
      expect(bare.doc.error).toMatchObject({
        code: "USAGE",
        next: expect.stringMatching(/^Run nf guide /),
        see: "nf guide USAGE",
      });
      const none = nf(empty, ["sources"]);
      expect(none.exit).toBe(2);
      expect(none.doc.error).toMatchObject({
        code: "NO_CONFIG",
        next: expect.stringContaining("password: ${NF_READER_PASSWORD}"),
        see: "nf guide NO_CONFIG",
      });
    });
  });

  describe("NF_CONFIG", () => {
    it("reports a missing file as NO_CONFIG naming it, and does not fall back to ./nf.yaml", () => {
      const missing = join(tmp, "nope", "nf.yaml");
      const { exit, doc } = nf(withConfig, ["catalog"], { NF_CONFIG: missing });
      expect(exit).toBe(2);
      expect(doc.error.code).toBe("NO_CONFIG");
      expect(doc.error.message).toContain(missing);
    });

    it("is used when it names a file, and ./nf.yaml is used when it is empty", () => {
      const other = join(tmp, "other.yaml");
      writeFileSync(other, SOURCE.replace("  db:", "  other:"));
      expect(
        nf(empty, ["catalog"], { NF_CONFIG: other }).doc.error.message,
      ).toMatch(/^source other:/);
      expect(
        nf(withConfig, ["catalog"], { NF_CONFIG: "" }).doc.error.message,
      ).toMatch(/^source db:/);
    });
  });

  describe("--compact", () => {
    const cases: [string, string, string[]][] = [
      [
        "a usage failure inside run",
        "with-config",
        ["run", script, "--config", config, "--mode", "bogus", "--compact"],
      ],
      ["an unknown command", "empty", ["bogus", "--compact"]],
      ["an unknown option", "empty", ["run", script, "--bogus", "--compact"]],
      ["a missing config", "empty", ["catalog", "--compact"]],
      [
        "a sign-on failure outside a run",
        "with-config",
        ["catalog", "--compact"],
      ],
      [
        "a run's envelope",
        "with-config",
        ["run", script, "--no-journal", "--compact"],
      ],
      ["check", "empty", ["check", script, "--compact"]],
      ["--version", "empty", ["--version", "--compact"]],
    ];
    for (const [what, where, args] of cases) {
      it(`prints ${what} on one line`, () => {
        const { stdout } = nf(join(tmp, where), args);
        expect(stdout.split("\n")).toHaveLength(2);
        expect(stdout.endsWith("\n")).toBe(true);
      });
    }

    it("leaves a failure indented without it", () => {
      expect(nf(empty, ["bogus"]).stdout.split("\n").length).toBeGreaterThan(2);
    });
  });

  it("refuses a url without a postgres scheme as BAD_CONFIG before it signs on", () => {
    const file = join(tmp, "url.yaml");
    writeFileSync(
      file,
      "sources:\n  shop:\n    type: postgres\n    url: 127.0.0.1:54329/shop\n",
    );
    const { exit, doc } = nf(tmp, ["catalog", "--config", file]);
    expect(exit).toBe(2);
    expect(doc.error.code).toBe("BAD_CONFIG");
    expect(doc.error.message).toContain("sources.shop.url");
  });
});

describe("resolveSource", () => {
  const cfg = (s: Record<string, unknown>): Config => ({
    path: "nf.yaml",
    sources: { db: { name: "db", type: "postgres", ...s } as SourceConfig },
  });
  const fails = (s: Record<string, unknown>) => {
    try {
      resolveSource(cfg(s), "db");
    } catch (e) {
      return e as { code: string; message: string };
    }
    throw new Error("expected a failure");
  };

  describe("url", () => {
    for (const url of [
      "127.0.0.1:54329/shop",
      "not a url ::",
      "mysql://h/db",
      "localhost",
      "/var/run/postgresql",
    ]) {
      it(`refuses ${JSON.stringify(url)} as BAD_CONFIG naming the source`, () => {
        const e = fails({ url });
        expect(e.code).toBe("BAD_CONFIG");
        expect(e.message).toMatch(
          /^sources\.db\.url: the url is not a PostgreSQL connection URL/,
        );
      });
    }
    for (const url of [
      "postgres://u@h:5432/db",
      "postgresql://h/db",
      "POSTGRES://h/db",
      "",
    ]) {
      it(`accepts ${JSON.stringify(url)}`, () =>
        expect(resolveSource(cfg({ url }), "db").url).toBe(url));
    }
    it("checks the url after its variables are filled in", () => {
      expect(fails({ url: "${NF_CLI2_UNSET_URL:-localhost/db}" }).code).toBe(
        "BAD_CONFIG",
      );
      expect(
        resolveSource(
          cfg({ url: "${NF_CLI2_UNSET_URL:-postgres://h/db}" }),
          "db",
        ).url,
      ).toBe("postgres://h/db");
    });
  });

  describe("ssl", () => {
    it("reads the strings true and false from a variable as booleans", () => {
      expect(
        resolveSource(cfg({ ssl: "${NF_CLI2_UNSET_SSL:-false}" }), "db").ssl,
      ).toBe(false);
      expect(
        resolveSource(cfg({ ssl: "${NF_CLI2_UNSET_SSL:-true}" }), "db").ssl,
      ).toBe(true);
    });
    it("leaves a literal boolean and a map of TLS options as they are", () => {
      expect(resolveSource(cfg({ ssl: false }), "db").ssl).toBe(false);
      expect(resolveSource(cfg({ ssl: true }), "db").ssl).toBe(true);
      expect(
        resolveSource(cfg({ ssl: { rejectUnauthorized: false } }), "db").ssl,
      ).toEqual({ rejectUnauthorized: false });
    });
    for (const ssl of ["yes", "", "TRUE", "1"]) {
      it(`refuses ${JSON.stringify(ssl)} as BAD_CONFIG`, () => {
        const e = fails({ ssl });
        expect(e.code).toBe("BAD_CONFIG");
        expect(e.message).toContain("sources.db.ssl");
      });
    }
  });
});
