// Help on the built nf command: --help, -h and help <command> print on stdout and exit 0, bare nf points at
// nf guide, and a USAGE error names the command's options and ends with the help to run.
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  commandHelp,
  formOptions,
  optionsOf,
  TOP_COMMANDS,
  topHelp,
} from "../../src/cli/options.js";
import { cli } from "./packed.js";

const nf = (...args: string[]) => {
  const env = { ...process.env };
  delete env.NF_CONFIG;
  return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env });
};

describe("help", () => {
  it("prints the top help on stdout, starting with nf guide, for --help, -h and help", () => {
    for (const args of [["--help"], ["-h"], ["help"]]) {
      const r = nf(...args);
      expect(r.status, args.join(" ")).toBe(0);
      expect(r.stdout).toBe(topHelp() + "\n");
      expect(r.stdout.split("\n")[0]).toBe(
        "Start here: nf guide prints your sources and everything a script can use.",
      );
      expect(r.stderr).toBe("");
    }
  });

  it("prints each command's help on stdout for --help, -h and help <command>", () => {
    for (const cmd of [...TOP_COMMANDS, "help"]) {
      const want = commandHelp(cmd) + "\n";
      for (const args of [
        [cmd, "--help"],
        [cmd, "-h"],
        ["help", cmd],
      ]) {
        const r = nf(...args);
        expect(r.status, args.join(" ")).toBe(0);
        expect(r.stdout, args.join(" ")).toBe(want);
      }
      expect(want).toMatch(/^Usage: nf /);
    }
  }, 60_000);

  it("lists every option of a command in its help", () => {
    for (const cmd of TOP_COMMANDS)
      for (const o of optionsOf(cmd))
        expect(commandHelp(cmd), `${cmd} --${o.name}`).toContain(`--${o.name}`);
  });

  it("prints help even beside an option the command does not take", () => {
    const r = nf("run", "--help", "--bogus");
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(commandHelp("run") + "\n");
  });

  it("refuses help for a command that does not exist", () => {
    const r = nf("help", "nosuch");
    expect(r.status).toBe(2);
    expect(JSON.parse(r.stdout).error).toMatchObject({
      code: "USAGE",
      see: "nf guide USAGE",
    });
  });
});

describe("USAGE errors", () => {
  it("sends bare nf to nf guide, with exit 2", () => {
    const r = nf();
    expect(r.status).toBe(2);
    const doc = JSON.parse(r.stdout);
    expect(doc.error).toMatchObject({ code: "USAGE", see: "nf guide USAGE" });
    expect(doc.error.next).toMatch(/nf guide/);
    expect(doc.error.message).toMatch(/Run nf --help\.$/);
  });

  it("names the options of the command when it is given one it does not take", () => {
    const r = nf("sources", "--mode", "observe");
    expect(r.status).toBe(2);
    const { error } = JSON.parse(r.stdout);
    expect(error.message).toMatch(
      /^nf sources takes no --mode\. It takes .*--check.*\. Run nf sources --help\.$/,
    );
    for (const o of optionsOf("sources"))
      expect(error.message).toContain(`--${o.name}`);
    expect(error).toMatchObject({
      code: "USAGE",
      see: "nf guide USAGE",
      next: expect.any(String),
    });
  });

  it("refuses an option of a sibling form, such as --by on notes reject, before it reads nf.yaml", () => {
    for (const [args, form, flag] of [
      [["notes", "reject", "zzz", "--by", "adam"], "notes reject", "by"],
      [["notes", "check", "--status", "proposed"], "notes check", "status"],
      [["scripts", "--from-run", "run_aaaaaaaaaaaa"], "scripts", "from-run"],
      [
        ["notes", "accept", "zzz", "--by", "adam", "--status", "proposed"],
        "notes accept",
        "status",
      ],
    ] as const) {
      const r = nf(...args, "--config", "/nonexistent/nf.yaml");
      expect(r.status, args.join(" ")).toBe(2);
      const { error } = JSON.parse(r.stdout);
      expect(error.code, args.join(" ")).toBe("USAGE");
      expect(error.message).toMatch(
        new RegExp(
          `^nf ${form} takes no --${flag}\\. It takes --config.*\\. Run nf ${form.split(" ")[0]} --help\\.$`,
        ),
      );
      for (const o of formOptions(form))
        expect(error.message).toContain(`--${o.name}`);
    }
    // The form's own options still parse: notes accept takes --by.
    const r = nf(
      "notes",
      "accept",
      "zzz",
      "--by",
      "adam",
      "--config",
      "/nonexistent/nf.yaml",
    );
    expect(JSON.parse(r.stdout).error.code).toBe("NO_CONFIG");
  });

  it("ends every USAGE message with the help to run", () => {
    for (const args of [
      ["check"],
      ["runs", "show"],
      ["nosuch"],
      ["guide", "nosuch"],
      ["sources", "--mode", "observe"],
    ]) {
      const r = nf(...args);
      expect(r.status, args.join(" ")).toBe(2);
      const { error } = JSON.parse(r.stdout);
      expect(error.code, args.join(" ")).toBe("USAGE");
      expect(error.message, args.join(" ")).toMatch(/Run nf (\w+ )?--help\.$/);
    }
  });
});
