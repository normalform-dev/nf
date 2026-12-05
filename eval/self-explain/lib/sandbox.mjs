// The agent's only way to act: the nf command, run in a temporary project folder of its own. Each transcript gets a
// fresh root folder outside any git repository, with three folders in it: project/ (the working folder, which holds
// nf.yaml, notes/, scripts/ and, for a task that needs one, tools.yaml), home/ (HOME, so that nothing reaches the
// real home folder) and runs/ (NF_RUNS_DIR, kept outside the project so that the project holds only what the
// design lists). nf runs without a shell, with an environment that holds no key of the harness, and every argument
// that names a file must stay inside project/.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** Characters of one tool result the model sees. nf guide --all is capped at 40,000 bytes, so it fits whole. */
export const MAX_TOOL_CHARS = 48_000;
/** The longest one nf call may take before the harness kills it. */
export const CALL_TIMEOUT_MS = 180_000;

/** Options whose value is a file or folder. */
const PATH_OPTIONS = new Set(["--config", "--tools-file", "--runs-dir", "--out", "--scripts"]);
/** Commands whose first argument after the command is a script file. */
const SCRIPT_COMMANDS = new Set(["run", "check"]);
/** The variables nf may need from the harness's environment: passwords of the development roles, and the shop copy's name. */
const PASSED_ENV = ["NF_READER_PASSWORD", "NF_WRITER_PASSWORD", "NF_BENCH_READER_PASSWORD", "NF_EVAL_SHOP_DB", "LANG"];

/** The git repository that holds dir, or null. A task folder must sit in none, because nf.yaml discovery stops at a repository root. */
export function gitRootAbove(dir) {
  let d = realpathSync(dir);
  for (;;) {
    if (existsSync(join(d, ".git"))) return d;
    const up = dirname(d);
    if (up === d) return null;
    d = up;
  }
}

/**
 * A fresh root folder for one transcript, with project/, home/ and runs/. base defaults to the system's temporary
 * folder. Throws when the project folder would sit inside a git repository.
 */
export function makeRoot(base = tmpdir()) {
  const root = realpathSync(mkdtempSync(join(base, "nf-eval-")));
  const project = join(root, "project");
  for (const d of [project, join(project, "notes"), join(project, "scripts"), join(root, "home"), join(root, "runs")]) mkdirSync(d, { recursive: true });
  const repo = gitRootAbove(project);
  if (repo) {
    rmSync(root, { recursive: true, force: true });
    throw new Error(`the task folder ${project} is inside the git repository ${repo}; give a base folder outside any repository`);
  }
  return { root, project, home: join(root, "home"), runs: join(root, "runs"), remove: () => rmSync(root, { recursive: true, force: true }) };
}

/** Write the project's files: nf.yaml and, when given, tools.yaml. */
export function writeProject(project, { nfYaml, toolsYaml }) {
  writeFileSync(join(project, "nf.yaml"), nfYaml);
  if (toolsYaml) writeFileSync(join(project, "tools.yaml"), toolsYaml);
}

/** The environment nf runs with: no key of the harness, HOME and the runs folder inside the transcript's root. */
export function nfEnv({ home, runs }, from = process.env) {
  const env = { PATH: from.PATH ?? "/usr/bin:/bin", HOME: home, TMPDIR: home, NF_RUNS_DIR: runs };
  for (const k of PASSED_ENV) if (from[k] !== undefined) env[k] = from[k];
  return env;
}

const inside = (project, p) => {
  const rel = relative(project, p);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && !rel.split(sep).includes(".."));
};

/**
 * The arguments that name a file outside the project folder, each with the reason. Checked: the script file of
 * run and check, the values of --config, --tools-file, --runs-dir, --out and --scripts, the file of --args @file
 * and of --auth service=file, and any other argument that starts with / or ~ or holds a .. segment.
 */
export function outsideArgs(args, project) {
  const bad = [];
  const check = (value, what) => {
    if (typeof value !== "string" || value === "" || value === "-") return;
    if (value.startsWith("~")) return bad.push(`${what} ${value}: ~ is outside this folder`);
    if (!inside(project, resolve(project, value))) bad.push(`${what} ${value} is outside this folder`);
  };
  const command = args[0];
  let positional = 0;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (typeof a !== "string") continue;
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq < 0 ? a : a.slice(0, eq);
      const takesValue = PATH_OPTIONS.has(name) || name === "--args" || name === "--auth";
      const value = eq < 0 ? (takesValue ? args[++i] : undefined) : a.slice(eq + 1);
      if (PATH_OPTIONS.has(name)) check(value, name);
      else if (name === "--args" && typeof value === "string" && value.startsWith("@")) check(value.slice(1), "--args @");
      else if (name === "--auth" && typeof value === "string") check(value.slice(value.indexOf("=") + 1), "--auth");
      continue;
    }
    if (i > 0 && SCRIPT_COMMANDS.has(command) && positional++ === 0) {
      check(a, "the script file");
      continue;
    }
    if (i > 0 && (a.startsWith("/") || a.startsWith("~") || (!a.startsWith("{") && !a.startsWith("[") && a.split(/[\\/]/).includes("..")))) check(a, "the argument");
  }
  return bad;
}

/** How to start nf: node and the file for a .js build, or the executable itself. */
export function nfCommand(nfBin) {
  return /\.[cm]?js$/.test(nfBin) ? { command: process.execPath, prefix: [nfBin] } : { command: nfBin, prefix: [] };
}

/**
 * The nf tool of one transcript. Calling it with { args, stdin } runs nf once in the project folder and resolves
 * { stdout, stderr, exit }, with exit null when the call ran out of time. An input that is not an argument list,
 * an argument that names a file outside the folder, or a command that refuse names (command -> reason) is refused
 * without running anything: refused holds why.
 */
export function nfTool({ nfBin, project, env, timeoutMs = CALL_TIMEOUT_MS, refuse = {} }) {
  const { command, prefix } = nfCommand(nfBin);
  return async function nf(input) {
    const args = input?.args;
    if (!Array.isArray(args) || !args.every((a) => typeof a === "string"))
      return { stdout: "", stderr: "the nf tool takes { args: string[], stdin?: string }", exit: 2, refused: "bad input" };
    if (input.stdin !== undefined && typeof input.stdin !== "string") return { stdout: "", stderr: "stdin must be a string", exit: 2, refused: "bad input" };
    if (Object.hasOwn(refuse, args[0] ?? "")) return { stdout: "", stderr: `the nf tool does not run nf ${args[0]} here: ${refuse[args[0]]}`, exit: 2, refused: `nf ${args[0]}` };
    const bad = outsideArgs(args, project);
    if (bad.length) return { stdout: "", stderr: `the nf tool works only inside this folder: ${bad.join("; ")}`, exit: 2, refused: bad.join("; ") };
    return new Promise((resolveCall) => {
      const child = spawn(command, [...prefix, ...args], { cwd: project, env, stdio: ["pipe", "pipe", "pipe"], shell: false });
      let stdout = "";
      let stderr = "";
      const cap = 2_000_000;
      child.stdout.on("data", (d) => {
        if (stdout.length < cap) stdout += d;
      });
      child.stderr.on("data", (d) => {
        if (stderr.length < cap) stderr += d;
      });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, timeoutMs);
      child.on("error", (e) => {
        clearTimeout(timer);
        resolveCall({ stdout, stderr: `${stderr}could not start nf: ${e.message}`, exit: 127 });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolveCall({ stdout, stderr: timedOut ? `${stderr}\nthe nf call ran longer than ${timeoutMs / 1000} s and was stopped` : stderr, exit: timedOut ? null : code });
      });
      child.stdin.on("error", () => {});
      child.stdin.end(input.stdin ?? "");
    });
  };
}

/** The text the model sees for one nf call, cut to MAX_TOOL_CHARS. */
export function showCall({ stdout, stderr, exit }) {
  const text = `exit code: ${exit === null ? "none (stopped)" : exit}\n--- stdout ---\n${stdout}${stdout.endsWith("\n") || !stdout ? "" : "\n"}--- stderr ---\n${stderr}`;
  return text.length <= MAX_TOOL_CHARS ? text : `${text.slice(0, MAX_TOOL_CHARS)}\n[cut at ${MAX_TOOL_CHARS} characters of ${text.length}]`;
}
