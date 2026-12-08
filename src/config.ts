// Finds and reads nf.yaml. A source is a name, a driver, readOnly, and the driver's own connection fields;
// nf passes those fields to the driver as they are. Values can come from the environment as ${NAME} or
// ${NAME:-default}, and a .env file beside nf.yaml fills in variables the environment does not already set.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { parse } from "yaml";

export class UsageError extends Error {}

export type DriverName = "postgres" | "db2i" | "command";
const DRIVERS: DriverName[] = ["postgres", "db2i", "command"];

export interface Source {
  name: string;
  /** "model" is the source model of another source, a SQLite file that `nf sql <source>.model` reads. */
  driver: DriverName | "model";
  readOnly: boolean;
  /** The folder holding this source's query log and model: .nf/<name> beside nf.yaml. */
  dir: string;
  /** Every other field of the source, with ${VAR} already replaced. */
  conn: Record<string, unknown>;
}

export interface Config {
  path: string;
  /** The raw sources, interpolated only when one is used, so a missing variable breaks only its own source. */
  raw: Record<string, Record<string, unknown>>;
}

/** --config, then $NF_CONFIG, then nf.yaml in this folder or a parent, then ~/.config/nf/nf.yaml. */
export function findConfig(explicit?: string): string {
  if (explicit) return resolve(explicit);
  if (process.env.NF_CONFIG) return resolve(process.env.NF_CONFIG);
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    const p = join(dir, "nf.yaml");
    if (existsSync(p)) return p;
    if (dirname(dir) === dir) break;
  }
  const home = join(homedir(), ".config", "nf", "nf.yaml");
  if (existsSync(home)) return home;
  throw new UsageError(
    "no nf.yaml found here, in a parent folder or in ~/.config/nf/; pass --config or set NF_CONFIG",
  );
}

export function loadConfig(path: string): Config {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new UsageError(`cannot read ${path}`);
  }
  const envFile = join(dirname(path), ".env");
  if (existsSync(envFile)) {
    for (const [k, v] of Object.entries(
      parseEnv(readFileSync(envFile, "utf8")),
    ))
      if (process.env[k] === undefined) process.env[k] = v;
  }
  const doc = (parse(text) ?? {}) as { sources?: Config["raw"] };
  if (!doc.sources || typeof doc.sources !== "object")
    throw new UsageError(`${path} has no sources`);
  return { path, raw: doc.sources };
}

/** Where nf keeps what it learns about a source: beside the nf.yaml that defines it, so it is per project. */
export function sourceDir(cfg: Config, name: string): string {
  return join(dirname(cfg.path), ".nf", name);
}

/** Create a source's folder. The .nf folder above it ignores itself, so a project needs no .gitignore entry. */
export function ensureDir(dir: string): void {
  if (existsSync(dir)) return;
  mkdirSync(dir, { recursive: true });
  const ignore = join(dirname(dir), ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "*\n");
}

export function getSource(cfg: Config, name: string): Source {
  const raw = cfg.raw[name];
  const base = name.endsWith(".model") ? name.slice(0, -6) : "";
  if (!raw && base && cfg.raw[base])
    return {
      name,
      driver: "model",
      readOnly: true,
      dir: sourceDir(cfg, base),
      conn: {},
    };
  if (!raw)
    throw new UsageError(
      `no source "${name}" in ${cfg.path}; it has: ${Object.keys(cfg.raw).join(", ")}`,
    );
  const { driver, readOnly, ...conn } = interpolate(
    raw,
    `sources.${name}`,
  ) as Record<string, unknown>;
  if (!DRIVERS.includes(driver as DriverName))
    throw new UsageError(
      `sources.${name}.driver must be one of ${DRIVERS.join(", ")}`,
    );
  if (driver === "command" && readOnly !== undefined)
    throw new UsageError(
      `sources.${name}: a command source cannot set readOnly, because nf cannot enforce it; put the tool's own read-only flag in the command (for example sqlite3 -readonly)`,
    );
  if (readOnly !== undefined && typeof readOnly !== "boolean")
    throw new UsageError(`sources.${name}.readOnly must be true or false`);
  return {
    name,
    driver: driver as DriverName,
    readOnly: readOnly !== false,
    dir: sourceDir(cfg, name),
    conn,
  };
}

function interpolate(v: unknown, at: string): unknown {
  if (typeof v === "string")
    return v.replace(
      /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g,
      (_, name, def) => {
        const val = process.env[name];
        if (val !== undefined && val !== "") return val;
        if (def !== undefined) return def;
        throw new UsageError(`${at} uses \${${name}}, which is not set`);
      },
    );
  if (Array.isArray(v)) return v.map((x, i) => interpolate(x, `${at}[${i}]`));
  if (v && typeof v === "object")
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [k, interpolate(x, `${at}.${k}`)]),
    );
  return v;
}
