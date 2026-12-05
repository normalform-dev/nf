// Short options: the letters in the options table are unique within each command and mean one option everywhere,
// -h stays help, and the built nf reads -c nf.yaml and -c=nf.yaml as --config, and refuses a word such as -qc.
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { OPTIONS, type OptionDoc, VERSION } from "../../src/cli/options.js";
import { cli } from "./packed.js";

/** What is wrong with the short forms of a table: a letter used twice in one command, or for two options, or -h taken. */
function shortProblems(options: readonly OptionDoc[]): string[] {
  const problems: string[] = [];
  const byLetter = new Map<string, OptionDoc[]>();
  for (const o of options) {
    if (!o.short) continue;
    if (!/^[A-Za-z]$/.test(o.short))
      problems.push(`--${o.name}: -${o.short} is not one letter`);
    if (o.short === "h" && o.name !== "help")
      problems.push(`--${o.name} takes -h, which is help`);
    byLetter.set(o.short, [...(byLetter.get(o.short) ?? []), o]);
  }
  for (const [letter, opts] of byLetter) {
    if (opts.length < 2) continue;
    problems.push(
      `-${letter} stands for ${opts.map((o) => `--${o.name}`).join(" and ")}`,
    );
    for (const [i, a] of opts.entries())
      for (const b of opts.slice(i + 1))
        for (const c of a.commands.filter((c) => b.commands.includes(c)))
          problems.push(
            `nf ${c} takes -${letter} for --${a.name} and --${b.name}`,
          );
  }
  return problems;
}

const nf = (...args: string[]) => {
  const env = { ...process.env };
  delete env.NF_CONFIG;
  return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env });
};

describe("the short forms in the options table", () => {
  it("are the agreed set, and --approve has none", () => {
    const shorts = Object.fromEntries(
      (OPTIONS as readonly OptionDoc[])
        .filter((o) => o.short)
        .map((o) => [o.short, o.name]),
    );
    expect(shorts).toEqual({
      c: "config",
      s: "source",
      a: "args",
      m: "mode",
      b: "budget",
      q: "quiet",
      o: "out",
      t: "tools-file",
      h: "help",
      V: "version",
    });
  });

  it("use no letter twice in a command, nor for two options, and leave -h to help", () => {
    expect(shortProblems(OPTIONS)).toEqual([]);
  });

  it("would fail on a letter used twice in one command, a letter for two options, or a taken -h", () => {
    const opt = (
      name: string,
      short: string,
      commands: string[],
    ): OptionDoc => ({ name, type: "boolean", short, commands, meaning: "" });
    expect(
      shortProblems([
        opt("config", "c", ["run"]),
        opt("check", "c", ["run", "sources"]),
      ]),
    ).toEqual([
      "-c stands for --config and --check",
      "nf run takes -c for --config and --check",
    ]);
    expect(
      shortProblems([
        opt("config", "c", ["run"]),
        opt("check", "c", ["sources"]),
      ]),
    ).toEqual(["-c stands for --config and --check"]);
    expect(
      shortProblems([opt("help", "h", ["run"]), opt("host", "h", ["sources"])]),
    ).toEqual([
      "--host takes -h, which is help",
      "-h stands for --help and --host",
    ]);
  });
});

describe("short forms on the command line", () => {
  const script = "examples/scripts/revenue.ts";

  it("takes a value as the next word or after =, as the long form does", () => {
    for (const args of [
      ["-a", '{"year": 2025}'],
      ['-a={"year": 2025}'],
      ['--args={"year": 2025}'],
    ]) {
      const r = nf("check", script, ...args);
      expect(r.status, args.join(" ")).toBe(0);
      expect(JSON.parse(r.stdout).ok).toBe(true);
    }
    // The value is checked, so a wrong one shows that -a reached --args.
    const r = nf("check", script, "-a", '{"year": "x"}');
    expect(JSON.parse(r.stdout).error.code).toBe("BAD_ARGS");
  });

  it("reads -c as --config", () => {
    const r = nf("sources", "-c", "/nonexistent/nf.yaml");
    expect(JSON.parse(r.stdout).error).toMatchObject({
      code: "NO_CONFIG",
      message: expect.stringContaining("/nonexistent/nf.yaml"),
    });
    const eq = nf("sources", "-c=/nonexistent/nf.yaml");
    expect(JSON.parse(eq.stdout).error).toMatchObject({
      code: "NO_CONFIG",
      message: expect.stringContaining("/nonexistent/nf.yaml"),
    });
  });

  it("refuses combined or glued short forms with USAGE, next and see, rather than misread them", () => {
    for (const args of [
      ["run", "-", "-qV"],
      ["run", "-", "-qc", "nf.yaml"],
      ["check", script, "-cq"],
      ["sources", "-cnf.yaml"],
    ]) {
      const r = nf(...args);
      expect(r.status, args.join(" ")).toBe(2);
      const { error } = JSON.parse(r.stdout);
      expect(error, args.join(" ")).toMatchObject({
        code: "USAGE",
        see: "nf guide USAGE",
        next: expect.any(String),
      });
      expect(error.message).toMatch(
        /give each short option as a word of its own/,
      );
    }
  });

  const usage = (...args: string[]) => {
    const r = nf(...args);
    expect(r.status, args.join(" ")).toBe(2);
    if (args[0] === "mcp") return r.stderr;
    const { error } = JSON.parse(r.stdout);
    expect(error.code, args.join(" ")).toBe("USAGE");
    return error.message as string;
  };

  it("leaves the value of a string option to the parser, as the long form did before short forms", () => {
    // -custom.yaml starts with -c, a short letter, so only the value slot keeps it from the bundle message.
    for (const args of [
      ["--config", "-prod.yaml"],
      ["--config", "-custom.yaml"],
      ["-c", "-custom.yaml"],
    ]) {
      const message = usage("run", script, "--quiet", ...args);
      expect(message, args.join(" ")).toMatch(/argument is ambiguous/);
      expect(message, args.join(" ")).not.toMatch(/give each short option/);
    }
  });

  it("passes a word whose letter no option has to the parser, which names it", () => {
    expect(
      usage("run", "--quiet", "--args", '{"year": 2025}', "-rev.ts"),
    ).toMatch(/^nf run takes no -r\. It takes /);
    expect(usage("check", script, "-x=1")).toMatch(
      /^nf check takes no -x\. It takes /,
    );
  });

  it("reads -X=value as the long form, whatever the option's type or command", () => {
    expect(usage("check", script, "-c=nf.yaml")).toMatch(
      /^nf check takes no --config\. It takes /,
    );
    expect(usage("mcp", "-s=shop")).toMatch(
      /nf mcp takes no --source: it serves every source/,
    );
    expect(usage("run", "-", "-q=1")).toMatch(
      /'-q, --quiet' does not take an argument/,
    );
  });

  it("names the long form of a short option the command does not take", () => {
    const r = nf("sources", "-m", "observe");
    expect(JSON.parse(r.stdout).error.message).toMatch(
      /^nf sources takes no -m \(--mode\)\. It takes /,
    );
    const mcp = nf("mcp", "-s", "shop");
    expect(mcp.status).toBe(2);
    expect(mcp.stderr).toMatch(
      /nf mcp takes no --source: it serves every source/,
    );
  });

  it("prints the version for -V and -v, and help for -h", () => {
    const r = nf("-V");
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ version: VERSION });
    // nf -v printed the version before -V existed, and still does.
    const v = nf("-v");
    expect(v.status).toBe(0);
    expect(JSON.parse(v.stdout)).toEqual({ version: VERSION });
    expect(nf("run", "-h").status).toBe(0);
  });

  it("shows -c, --config <file> in a command's help", () => {
    const r = nf("run", "--help");
    expect(r.stdout).toMatch(/^ {2}-c, --config <file> /m);
    expect(r.stdout).toMatch(/^ {6}--approve <t1,t2> /m);
  });
});
