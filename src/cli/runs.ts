// nf runs and nf runs show: read the runs folder that run.ts and the journal write. The format is theirs; this
// module only reads it. A run folder holds script.ts from the start of the run and result.json, the envelope,
// from its end, so a run that is still going, or whose process died, has no envelope yet.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { exitOf, UsageError } from "../runtime/errors.js";
import type { Envelope } from "../runtime/run.js";

const RUN_ID = /^run_[0-9a-f]{8,32}$/;

/** The runs folder: --runs-dir, then $NF_RUNS_DIR, then runsDir in nf.yaml, then ~/.nf/runs. */
export function runsDirOf(
  flag: string | undefined,
  configRunsDir: string | undefined,
): string {
  return resolve(
    flag ??
      process.env.NF_RUNS_DIR ??
      configRunsDir ??
      join(homedir(), ".nf", "runs"),
  );
}

export interface RunSummary {
  id: string;
  /** When the run started: the time its script.ts was written, in ISO 8601. */
  time: string;
  /** null when the run has no envelope. */
  mode: string | null;
  /** The exit code the run ended with, from its envelope's ok and error code; null when it has no envelope. */
  exit: number | null;
  /** The first line of the script that is not blank, at most 120 characters. */
  firstLine: string;
}

/** The runs in the folder, newest first. Entries that are not run folders, such as the ledger, are left out. */
export function listRuns(runsDir: string): RunSummary[] {
  if (!existsSync(runsDir)) return [];
  const runs: (RunSummary & { ms: number })[] = [];
  for (const id of readdirSync(runsDir)) {
    if (!RUN_ID.test(id)) continue;
    const dir = join(runsDir, id);
    const script = join(dir, "script.ts");
    if (!existsSync(script)) continue;
    const ms = statSync(script).mtimeMs;
    let mode: string | null = null;
    let exit: number | null = null;
    try {
      const env = JSON.parse(
        readFileSync(join(dir, "result.json"), "utf8"),
      ) as Partial<Envelope>;
      mode = env.run?.mode ?? null;
      exit = env.ok ? 0 : exitOf(env.error?.code ?? "INTERNAL");
    } catch {
      // No envelope: the run has not finished, or its process died before it wrote one.
    }
    const line =
      readFileSync(script, "utf8")
        .split("\n")
        .find((l) => l.trim()) ?? "";
    runs.push({
      id,
      time: new Date(ms).toISOString(),
      mode,
      exit,
      firstLine: line.trim().slice(0, 120),
      ms,
    });
  }
  return runs
    .sort((a, b) => b.ms - a.ms || (a.id < b.id ? 1 : -1))
    .map(({ ms: _ms, ...r }) => r);
}

/** The envelope of one run, as its result.json holds it. */
export function showRun(runsDir: string, id: string | undefined): unknown {
  if (!id) throw new UsageError("nf runs show takes a run id");
  if (!RUN_ID.test(id))
    throw new UsageError(`${JSON.stringify(id)} is not a run id`, "BAD_RUN_ID");
  const dir = join(runsDir, id);
  if (!existsSync(dir))
    throw new UsageError(`run ${id} is not in ${runsDir}`, "NO_SUCH_RUN");
  const file = join(dir, "result.json");
  if (!existsSync(file))
    throw new UsageError(
      `run ${id} has no envelope: it has not finished, or its process stopped before it wrote one`,
      "NO_SUCH_RUN",
    );
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new UsageError(
      `${file} is not JSON: ${(e as Error).message}`,
      "NO_SUCH_RUN",
    );
  }
}
