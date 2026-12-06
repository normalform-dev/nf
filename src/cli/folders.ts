// Where nf keeps a project's runs, field notes and saved scripts. Each folder comes from the first of: its
// command-line option, its environment variable, its nf.yaml field, and its default in the .nf folder beside nf.yaml.
// A value from the command line or the environment is relative to the current folder; loadConfig has already
// resolved an nf.yaml value against the folder that holds the file. Before #66 notes and scripts defaulted to
// notes/ and scripts/ beside nf.yaml, and runs to ~/.nf/runs: a project that still has such a folder, and sets
// nothing, keeps using it with a warning, and nothing is moved. A notes/ or scripts/ folder that holds no field
// note and no saved script is the project's own, and nf leaves it alone.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Config } from "./config.js";

/** Where a folder came from. legacy is notes/ or scripts/ beside nf.yaml; home is ~/.nf/runs, used when there is no nf.yaml. */
export type Origin =
  | "option"
  | "env"
  | "nf.yaml"
  | "default"
  | "legacy"
  | "home";

export interface Folder {
  path: string;
  origin: Origin;
  /** For a legacy folder: that the default moved, and how to move or pin the folder. */
  warning?: string;
}

/** The runs folder used when there is no nf.yaml, and the default of every project before #66. */
export const homeRuns = () => join(homedir(), ".nf", "runs");

const isDir = (p: string) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** The runs folder: --runs-dir, then NF_RUNS_DIR, then runsDir in nf.yaml, then .nf/runs beside nf.yaml, or ~/.nf/runs without one. */
export function runsFolder(
  flag: string | undefined,
  cfg: Pick<Config, "path" | "runsDir" | "toolboxOnly"> | null,
): Folder {
  if (flag) return { path: resolve(flag), origin: "option" };
  if (process.env.NF_RUNS_DIR)
    return { path: resolve(process.env.NF_RUNS_DIR), origin: "env" };
  if (cfg?.runsDir) return { path: cfg.runsDir, origin: "nf.yaml" };
  if (cfg && !cfg.toolboxOnly)
    return { path: join(dirname(cfg.path), ".nf", "runs"), origin: "default" };
  return { path: homeRuns(), origin: "home" };
}

/**
 * The next of NO_SUCH_RUN when the runs folder is the new default and ~/.nf/runs, where runs went before, exists:
 * a run from before #66 is there.
 */
export function earlierRunsNext(runs: Folder): string | undefined {
  if (runs.origin !== "default" || !isDir(homeRuns())) return undefined;
  return `nf keeps runs in ${runs.path} beside nf.yaml now, and kept them in ${homeRuns()} before, where they still are. To read a run from before, pass --runs-dir ${homeRuns()}. Otherwise give a run id that nf runs lists.`;
}

/**
 * The ledger of applied tokens in ~/.nf/runs, where every project kept it before #66, when the runs folder is the
 * new default and that file exists. An apply reads it as well as the ledger in the runs folder, so that a token
 * applied before the upgrade stays refused; nf never writes, moves or rewrites it.
 */
export function earlierLedger(runs: Folder): string | undefined {
  if (runs.origin !== "default") return undefined;
  const file = join(homeRuns(), "ledger.jsonl");
  return existsSync(file) ? file : undefined;
}

const KINDS = {
  notes: {
    what: "field notes",
    field: "notes",
    env: "NF_NOTES_DIR",
    option: "--notes-dir",
  },
  scripts: {
    what: "saved scripts",
    field: "scriptsDir",
    env: "NF_SCRIPTS_DIR",
    option: "--scripts-dir",
  },
} as const;

/** A field note's file name, as notes.propose writes it in notes/<source>/. */
const NOTE_FILE = /^note_[0-9a-f]{16}\.json$/;
/** A saved script exports meta; a project's own build or shell scripts do not. */
const SAVED_SCRIPT = /\bexport\s+const\s+meta\b/;

const entries = (dir: string): string[] => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

/**
 * Whether notes/ or scripts/ beside nf.yaml is a folder that nf wrote before #66: notes/ when one of its source
 * folders holds a field note, scripts/ when one of its .ts files exports meta. A project's own scripts/ or notes/
 * folder, such as one of npm or shell scripts, holds neither, so nf leaves it alone and uses the .nf/ default.
 */
function heldByNf(kind: keyof typeof KINDS, dir: string): boolean {
  if (!isDir(dir)) return false;
  if (kind === "notes")
    return entries(dir).some((s) =>
      entries(join(dir, s)).some((f) => NOTE_FILE.test(f)),
    );
  return entries(dir).some((f) => {
    if (!f.endsWith(".ts")) return false;
    try {
      return SAVED_SCRIPT.test(readFileSync(join(dir, f), "utf8"));
    } catch {
      return false;
    }
  });
}

/**
 * The field notes folder or the saved scripts folder: its option, then its variable, then its nf.yaml field, then
 * .nf/notes or .nf/scripts beside nf.yaml. When none is set and notes/ or scripts/ beside nf.yaml holds what nf wrote
 * there before #66, that folder is used, with a warning; it wins over .nf/notes or .nf/scripts when both exist.
 */
export function projectFolder(
  kind: keyof typeof KINDS,
  flag: string | undefined,
  cfg: Pick<Config, "path" | "notesDir" | "scriptsDir">,
): Folder {
  const k = KINDS[kind];
  if (flag) return { path: resolve(flag), origin: "option" };
  const env = process.env[k.env];
  if (env) return { path: resolve(env), origin: "env" };
  const set = kind === "notes" ? cfg.notesDir : cfg.scriptsDir;
  if (set) return { path: set, origin: "nf.yaml" };
  const base = dirname(cfg.path);
  const fresh = join(base, ".nf", kind);
  const old = join(base, kind);
  if (!heldByNf(kind, old)) return { path: fresh, origin: "default" };
  const pin = `add "${k.field}: ${kind}" to nf.yaml (or set ${k.env}, or pass ${k.option})`;
  const warning = isDir(fresh)
    ? `both ${old} and ${fresh} exist. The default folder of ${k.what} is now .nf/${kind}/ beside nf.yaml, but nf uses ${old}, the folder from before, because nf.yaml sets no ${k.field}. Move the files of ${old} into ${fresh} and delete ${old}, or ${pin} to keep ${old}.`
    : `the default folder of ${k.what} is now .nf/${kind}/ beside nf.yaml, but ${old} exists and nf.yaml sets no ${k.field}, so nf still uses it. To use the new default, move ${old} to ${fresh}; to keep ${old}, ${pin}.`;
  return { path: old, origin: "legacy", warning };
}

/**
 * The field notes folder, or null for a configuration made of MCP Toolbox files alone that neither --notes-dir nor
 * NF_NOTES_DIR gives one: with no nf.yaml there is no project to keep notes for, so notes.propose is refused.
 */
export function notesFolderOf(
  flag: string | undefined,
  cfg: Pick<Config, "path" | "notesDir" | "scriptsDir" | "toolboxOnly">,
): Folder | null {
  if (cfg.toolboxOnly && !flag && !process.env.NF_NOTES_DIR) return null;
  return projectFolder("notes", flag, cfg);
}

/** The warnings of the folders a command uses, each once. */
export const folderWarnings = (
  ...folders: (Folder | null | undefined)[]
): string[] => folders.flatMap((f) => (f?.warning ? [f.warning] : []));
