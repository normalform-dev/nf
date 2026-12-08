// nf.yaml: the sources a run may use. Values may name environment variables as ${NAME} or
// ${NAME:-default}, so that a password never has to be written into the file. The nearest .env fills the
// variables the environment does not already set.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { parse } from "yaml";
import type { PostgresConfig } from "../adapters/postgres/index.js";
import { UsageError } from "../runtime/errors.js";
import { budgetProblem } from "../runtime/meta.js";
import { parseRestricted } from "../runtime/restricted.js";
import { loadToolbox, postgresConfig, type Toolbox } from "../toolbox/load.js";

/**
 * One source. A postgres source uses the PostgreSQL adapter. A mapepire source uses the mapepire adapter over a
 * JDBC driver, with the engine profile that engine names. A module source loads a custom connector, and every
 * field besides type and module goes to the connector's connect(options). A toolbox source is a source of an MCP
 * Toolbox file, which nf's Toolbox sidecar opens with Toolbox's own code (src/adapters/toolbox). A jdbc source is
 * any database through a JDBC driver jar the person names (src/adapters/jdbc), an experimental level 1 source.
 */
export interface SourceConfig extends PostgresConfig {
  type: "postgres" | "mapepire" | "module" | "toolbox" | "jdbc";
  /** For type: toolbox, the MCP Toolbox tools.yaml that defines the source, as a path relative to nf.yaml. */
  file?: string;
  /** For type: toolbox, the source's name in that file. It may be left out when the file has one source. */
  source?: string;
  /** For type: mapepire, the engine profile: db2i or postgresql. */
  engine?: "db2i" | "postgresql";
  /** For type: mapepire with engine db2i, the library that unqualified names resolve to. */
  library?: string;
  /**
   * For type: mapepire and jdbc, the server jar, the JDBC driver jar and the java executable, as paths relative to
   * nf.yaml. A jdbc source's driver may be a list of jars.
   */
  jar?: string;
  driver?: string | string[];
  java?: string;
  /** For type: jdbc, the driver class to load, only for an old driver that does not register itself. */
  driverClass?: string;
  /**
   * For type: mapepire with engine db2i, a Mapepire server already running on IBM i at host and this port
   * (default 8076), which nf reaches with mapepire-js instead of starting its own; ca is a PEM file to trust.
   */
  server?: { port?: number; ca?: string };
  allowWritableReader?: boolean;
  /** For type: mapepire with engine db2i, accept a profile with *ALLOBJ, *SECADM or *SERVICE. The envelope warns. */
  allowSpecialAuthorities?: boolean;
  /** For type: module, the connector: a path relative to nf.yaml, or a package name resolved from the folder that holds nf.yaml. */
  module?: string;
  /**
   * For type: module and jdbc, a statement that the source's account may only read. A level 1 connector is refused
   * without it, and a jdbc source always needs it.
   */
  readOnlyAccount?: boolean;
  /** Columns whose values leave the host only as keyed tokens, each "schema.table.column" as the catalog stores the names. */
  restricted?: string[];
  /** How the source's field notes are accepted: auto (the default) by the run that writes them, or manual by a person. */
  notes?: { accept: "auto" | "manual" };
  /** Statements and routines that every run on this source refuses in every mode, on top of the card's guard. */
  block?: Block;
  /** For a source from an MCP Toolbox file: that file. Its variables were filled in when the file was read. */
  toolbox?: string;
}

/**
 * A source's block list in nf.yaml. statements are leading keywords, such as UPDATE or CALL, matched as the card's
 * guard.sessionStatements are; routines are names, such as qsys2.qcmdexc, matched as guard.sideEffectRoutines are.
 */
export interface Block {
  statements: string[];
  routines: string[];
}

export interface Config {
  path: string;
  sources: Record<string, SourceConfig>;
  /** True when no nf.yaml was read and the MCP Toolbox files are the whole configuration; path is then the first of them. */
  toolboxOnly?: boolean;
  /** runsDir in nf.yaml, resolved against the folder that holds it. Unset when nf.yaml does not set it. */
  runsDir?: string;
  /** Include the returned result in stored runs. Defaults to true. */
  storeResult?: boolean;
  /** notes in nf.yaml, the field notes folder, resolved against the folder that holds it. Unset when nf.yaml does not set it. */
  notesDir?: string;
  /** scriptsDir in nf.yaml, the saved scripts folder, resolved against the folder that holds it. Unset when nf.yaml does not set it. */
  scriptsDir?: string;
  budget?: Record<string, number>;
  /** Add a trace comment to each statement a run sends, as --sql-commenter does. */
  traceTags?: boolean;
  /** The MCP Toolbox files that nf.yaml's toolbox: list or --tools-file named, read into one set of named tools. */
  toolbox?: Toolbox;
}

/**
 * Read the nearest .env into process.env, as python-dotenv's load_dotenv() does: the search starts in the current
 * folder and goes up through its parents, with the same bounds as the search for nf.yaml (the repository root, the
 * home folder skipped, the current folder only with walk false). A variable the environment already sets keeps its
 * value, even an empty one, so the shell and the CI runner win over the file.
 */
function loadDotEnv(opts: { walk?: boolean }): void {
  const file = nearest([".env"], opts);
  if (!file) return;
  let vars: Record<string, string>;
  try {
    vars = parseEnv(readFileSync(file, "utf8")) as Record<string, string>;
  } catch (e) {
    throw new UsageError(`${file}: ${(e as Error).message}`, "BAD_CONFIG");
  }
  for (const [k, v] of Object.entries(vars))
    if (process.env[k] === undefined) process.env[k] = v;
}

const ENV = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

function interpolate(v: unknown, path: string): unknown {
  if (typeof v === "string") {
    let missing: string | undefined;
    const out = v.replace(ENV, (_, name: string, dflt: string | undefined) => {
      const val = process.env[name];
      if (val !== undefined && val !== "") return val;
      if (dflt !== undefined) return dflt;
      missing ??= name;
      return "";
    });
    if (missing)
      throw new UsageError(
        `${path}: the environment variable ${missing} is not set`,
        "BAD_CONFIG",
      );
    return out;
  }
  if (Array.isArray(v)) return v.map((x, i) => interpolate(x, `${path}[${i}]`));
  if (v && typeof v === "object")
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [k, interpolate(x, `${path}.${k}`)]),
    );
  return v;
}

/**
 * A folder's real path, or the path as given when it does not exist. The native call also returns the letter case
 * stored on disk, so that on a case-insensitive file system a HOME spelled in another case still names the home folder.
 */
function real(dir: string): string {
  try {
    return realpathSync.native(dir);
  } catch {
    return resolve(dir);
  }
}

/** The real path of the home folder, or undefined when there is none, as for a user with no passwd entry and no HOME. */
function realHome(): string | undefined {
  try {
    return real(homedir());
  } catch {
    return undefined;
  }
}

/**
 * The nearest nf.yaml or nf.yml, from the current folder up to and including the repository root: the nearest
 * folder that holds .git, a folder or, in a worktree or submodule, a file. Outside a repository only the current
 * folder is read. The home folder is skipped unless the walk starts there, so that ~/nf.yaml never acts as a
 * user-level file, and the search for .git stops below it, because a repository in the home folder holds dotfiles,
 * not a project: a folder under the home folder that is in no repository of its own reads only itself. Folders are
 * compared by real path, because the current folder is always a real path and HOME may name the home folder
 * through a symbolic link. With walk false, only the current folder is read, as nf mcp does.
 */
export function discoverConfig(
  opts: { walk?: boolean } = {},
): string | undefined {
  return nearest(["nf.yaml", "nf.yml"], opts);
}

/** The nearest file of one of these names, found as discoverConfig finds nf.yaml. */
function nearest(
  names: string[],
  opts: { walk?: boolean },
): string | undefined {
  // process.cwd() throws when the current folder was removed or cannot be read; then there is nothing to find,
  // and nf runs still falls back to its default runs folder.
  let cwd: string;
  try {
    cwd = process.cwd();
  } catch {
    return undefined;
  }
  const start = real(cwd);
  const home = realHome();
  let root: string | undefined;
  for (let dir = start; opts.walk !== false; dir = dirname(dir)) {
    if (dir === home && dir !== start) break;
    if (existsSync(join(dir, ".git"))) {
      root = dir;
      break;
    }
    if (dirname(dir) === dir) break;
  }
  for (let dir = start; ; dir = dirname(dir)) {
    if (dir === start || dir !== home)
      for (const name of names) {
        const file = join(dir, name);
        if (existsSync(file)) return file;
      }
    if (root === undefined || dir === root || dirname(dir) === dir)
      return undefined;
  }
}

export function findConfig(
  explicit?: string,
  opts: { walk?: boolean } = {},
): string {
  // A file named by --config or NF_CONFIG is the only candidate: falling back to a discovered nf.yaml when it is
  // missing would run against sources the caller did not choose.
  const chosen = explicit || process.env.NF_CONFIG;
  if (chosen) {
    if (existsSync(chosen)) return resolve(chosen);
    throw new UsageError(`config ${chosen} not found`, "NO_CONFIG");
  }
  const found = discoverConfig(opts);
  if (found) return found;
  if (opts.walk === false)
    throw new UsageError(
      "no nf.yaml or nf.yml in this folder: pass --config, or set NF_CONFIG",
      "NO_CONFIG",
      NO_CONFIG_NEXT,
    );
  throw new UsageError(
    "no nf.yaml or nf.yml in this folder or its parents up to the repository root: pass --config, or set NF_CONFIG",
    "NO_CONFIG",
    NO_CONFIG_NEXT,
  );
}

/** The advice of NO_CONFIG when no file was named: where nf looks, and a minimal nf.yaml for one PostgreSQL source. */
const NO_CONFIG_NEXT = [
  "Stop and tell the person what the message says: nf reads the file that --config or NF_CONFIG names, or else the nearest nf.yaml or nf.yml from the current folder up to the repository root. The search for the root stops below the home folder, so outside a repository, and under the home folder outside a repository of its own, nf reads only the current folder, and it reads the home folder only when it starts there. nf mcp reads nf.yaml or nf.yml only in the folder it starts in.",
  "A minimal nf.yaml for one PostgreSQL source, whose reading user's password is in the variable NF_READER_PASSWORD, reads:",
  "sources:",
  "  shop:",
  "    type: postgres",
  "    host: 127.0.0.1",
  "    port: 5432",
  "    database: shop",
  "    user: nf_reader",
  "    password: ${NF_READER_PASSWORD}",
].join("\n");

/** The fields nf.yaml takes at its top level. */
const TOP_FIELDS = [
  "sources",
  "toolbox",
  "runsDir",
  "storeResult",
  "notes",
  "scriptsDir",
  "budget",
  "traceTags",
];
/** The fields of a postgres source and of a mapepire source, as the adapters and the runtime read them. */
const SHARED_FIELDS = [
  "type",
  "url",
  "host",
  "port",
  "database",
  "user",
  "password",
  "writer",
  "statementTimeoutMs",
  "allowWritableReader",
  "restricted",
  "notes",
  "block",
];
const SOURCE_FIELDS = {
  postgres: [...SHARED_FIELDS, "ssl", "poolSize", "connectTimeoutMs"],
  mapepire: [
    ...SHARED_FIELDS,
    "engine",
    "library",
    "jar",
    "driver",
    "java",
    "server",
    "allowSpecialAuthorities",
  ],
  jdbc: [
    "type",
    "url",
    "user",
    "password",
    "driver",
    "driverClass",
    "jar",
    "java",
    "readOnlyAccount",
    "statementTimeoutMs",
    "restricted",
    "notes",
    "block",
  ],
} as const;
const WRITER_FIELDS = ["user", "password"];

/**
 * Refuse a field nf does not know, so that a mistyped field, such as budgets for budget or pasword for password,
 * stops the command instead of being ignored and leaving the default in force.
 */
function knownFields(
  path: string,
  prefix: string,
  what: string,
  v: Record<string, unknown>,
  known: readonly string[],
): void {
  const unknown = Object.keys(v).find((k) => !known.includes(k));
  if (unknown !== undefined)
    throw new UsageError(
      `${path}: ${prefix}${unknown} is not a field of ${what}, which takes ${known.join(", ")}`,
      "BAD_CONFIG",
    );
}

/** The fields of a postgres or mapepire source, and of its writer when that is a map. */
function knownSourceFields(
  path: string,
  name: string,
  v: Record<string, unknown>,
  type: keyof typeof SOURCE_FIELDS,
): void {
  knownFields(
    path,
    `sources.${name}.`,
    `a ${type} source`,
    v,
    SOURCE_FIELDS[type],
  );
  const w = v.writer;
  if (w && typeof w === "object" && !Array.isArray(w))
    knownFields(
      path,
      `sources.${name}.writer.`,
      "a writer",
      w as Record<string, unknown>,
      WRITER_FIELDS,
    );
}

/**
 * Read the Toolbox files and add their sources to the config. A Toolbox source may not take the name of a source
 * nf.yaml already has, because a script names a source by its name alone.
 */
function withToolbox(cfg: Config, files: string[]): Config {
  if (!files.length) return cfg;
  const tb = loadToolbox(files);
  for (const s of Object.values(tb.sources)) {
    if (Object.hasOwn(cfg.sources, s.name))
      throw new UsageError(
        `${s.file}: source ${s.name} is also a source of ${cfg.path}; rename one of them`,
        "BAD_CONFIG",
      );
    cfg.sources[s.name] = {
      ...postgresConfig(s),
      type: "postgres",
      toolbox: s.file,
    };
  }
  cfg.toolbox = tb;
  return cfg;
}

/**
 * Read nf.yaml, and the MCP Toolbox files that its toolbox: list and `toolsFiles` (--tools-file) name. With
 * toolsFiles and no nf.yaml to be found, the Toolbox files are the whole configuration, as they are for Toolbox.
 * With walk false, nf.yaml is looked for in the current folder only, as nf mcp does: an MCP client chooses the
 * folder the server starts in, so a server must not change its sources with that folder's parents.
 */
export function loadConfig(
  explicit?: string,
  opts: { toolsFiles?: string[]; walk?: boolean } = {},
): Config {
  const toolsFiles = (opts.toolsFiles ?? []).map((f) => resolve(f));
  const walk = { walk: opts.walk };
  loadDotEnv(walk);
  if (
    toolsFiles.length &&
    !explicit &&
    !process.env.NF_CONFIG &&
    !discoverConfig(walk)
  ) {
    const cfg = withToolbox(
      {
        path: toolsFiles[0]!,
        sources: Object.create(null) as Record<string, SourceConfig>,
        toolboxOnly: true,
      },
      toolsFiles,
    );
    if (!Object.keys(cfg.sources).length)
      throw new UsageError(
        `${toolsFiles.join(", ")}: no sources`,
        "BAD_CONFIG",
      );
    return cfg;
  }
  const path = findConfig(explicit, walk);
  let doc: unknown;
  try {
    doc = parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new UsageError(`${path}: ${(e as Error).message}`, "BAD_CONFIG");
  }
  if (
    !doc ||
    typeof doc !== "object" ||
    (!("sources" in doc) && !("toolbox" in doc))
  )
    throw new UsageError(
      `${path}: needs a sources: map or a toolbox: list`,
      "BAD_CONFIG",
    );
  knownFields(path, "", "nf.yaml", doc as Record<string, unknown>, TOP_FIELDS);
  const raw = doc as {
    sources?: Record<string, Record<string, unknown>>;
    runsDir?: unknown;
    storeResult?: unknown;
    notes?: unknown;
    scriptsDir?: unknown;
    budget?: Record<string, number>;
    toolbox?: unknown;
  };
  if (
    raw.sources !== undefined &&
    (!raw.sources ||
      typeof raw.sources !== "object" ||
      Array.isArray(raw.sources))
  )
    throw new UsageError(`${path}: sources must be a map`, "BAD_CONFIG");
  // toolbox: one path or a list of paths, relative to nf.yaml.
  const listed =
    typeof raw.toolbox === "string" ? [raw.toolbox] : (raw.toolbox ?? []);
  if (!Array.isArray(listed) || listed.some((f) => typeof f !== "string" || !f))
    throw new UsageError(
      `${path}: toolbox must be a path or a list of paths to MCP Toolbox files`,
      "BAD_CONFIG",
    );
  // With no prototype, a source may be named constructor or __proto__ like any other name.
  const sources: Record<string, SourceConfig> = Object.create(null);
  for (const [name, s] of Object.entries(raw.sources ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name))
      throw new UsageError(
        `${path}: source name ${JSON.stringify(name)} is not a plain name`,
        "BAD_CONFIG",
      );
    if (!s || typeof s !== "object")
      throw new UsageError(
        `${path}: sources.${name} must be a map`,
        "BAD_CONFIG",
      );
    // Only the fields this source uses are interpolated, so an unrelated source's variables need not be set.
    const v = s as Record<string, unknown>;
    if (v.restricted !== undefined) {
      if (!Array.isArray(v.restricted))
        throw new UsageError(
          `${path}: sources.${name}.restricted must be a list of schema.table.column`,
          "BAD_CONFIG",
        );
      for (const e of v.restricted)
        if (!parseRestricted(e))
          throw new UsageError(
            `${path}: sources.${name}.restricted: ${JSON.stringify(e)} is not schema.table.column`,
            "BAD_CONFIG",
          );
    }
    // notes: { accept: auto | manual }, used exactly as written, like restricted.
    if (
      v.notes !== undefined &&
      (!v.notes ||
        typeof v.notes !== "object" ||
        Array.isArray(v.notes) ||
        Object.keys(v.notes).some((k) => k !== "accept") ||
        !["auto", "manual"].includes(
          (v.notes as { accept?: unknown }).accept as string,
        ))
    )
      throw new UsageError(
        `${path}: sources.${name}.notes takes one field, accept: auto or manual`,
        "BAD_CONFIG",
      );
    if (v.block !== undefined)
      v.block = parseBlock(v.block, `${path}: sources.${name}.block`);
    // The runtime refuses an identity that can bypass read-only mode. Only a Db2 for i source may accept one,
    // because no Db2 for i profile is provably read-only (see docs/security.md); a PostgreSQL superuser never is.
    if (
      v.allowSpecialAuthorities !== undefined &&
      (v.type !== "mapepire" ||
        v.engine !== "db2i" ||
        typeof v.allowSpecialAuthorities !== "boolean")
    )
      throw new UsageError(
        `${path}: sources.${name}.allowSpecialAuthorities: only a mapepire source with engine db2i takes it, as true or false`,
        "BAD_CONFIG",
      );
    if (v.type === "module") {
      if (typeof v.module !== "string" || !v.module.trim())
        throw new UsageError(
          `${path}: sources.${name}.module: name the connector, as a path relative to this file or as a package name`,
          "BAD_CONFIG",
        );
      sources[name] = {
        ...(v as object),
        name,
        type: "module",
      } as SourceConfig;
      continue;
    }
    if (v.type === "toolbox") {
      knownFields(path, `sources.${name}.`, "a toolbox source", v, [
        "type",
        "file",
        "source",
        "restricted",
        "notes",
        "block",
        "allowWritableReader",
      ]);
      if (typeof v.file !== "string" || !v.file.trim())
        throw new UsageError(
          `${path}: sources.${name}.file: name the MCP Toolbox file that defines the source, as a path relative to this file`,
          "BAD_CONFIG",
        );
      if (
        v.source !== undefined &&
        (typeof v.source !== "string" || !v.source.trim())
      )
        throw new UsageError(
          `${path}: sources.${name}.source: the source's name in ${v.file}`,
          "BAD_CONFIG",
        );
      sources[name] = {
        ...(v as object),
        name,
        type: "toolbox",
      } as SourceConfig;
      continue;
    }
    if (v.type === "mapepire") {
      if (v.engine !== "db2i" && v.engine !== "postgresql")
        throw new UsageError(
          `${path}: sources.${name}.engine ${JSON.stringify(v.engine)}: a mapepire source names its engine, db2i or postgresql`,
          "BAD_CONFIG",
        );
      knownSourceFields(path, name, v, "mapepire");
      if (v.server !== undefined) {
        if (
          !v.server ||
          typeof v.server !== "object" ||
          Array.isArray(v.server) ||
          v.engine !== "db2i"
        )
          throw new UsageError(
            `${path}: sources.${name}.server: only a mapepire source with engine db2i takes it, as a map with port and ca`,
            "BAD_CONFIG",
          );
        knownFields(
          path,
          `sources.${name}.server.`,
          "server",
          v.server as Record<string, unknown>,
          ["port", "ca"],
        );
      }
      sources[name] = {
        ...(v as object),
        name,
        type: "mapepire",
      } as SourceConfig;
      continue;
    }
    if (v.type === "jdbc") {
      knownSourceFields(path, name, v, "jdbc");
      if (typeof v.url !== "string" || !v.url.trim())
        throw new UsageError(
          `${path}: sources.${name}.url: give the driver's JDBC URL (jdbc:...)`,
          "BAD_CONFIG",
        );
      const drivers = Array.isArray(v.driver) ? v.driver : [v.driver];
      if (
        !drivers.length ||
        drivers.some((d) => typeof d !== "string" || !d.trim())
      )
        throw new UsageError(
          `${path}: sources.${name}.driver: name the JDBC driver's jar, or a list of jars, as paths relative to this file`,
          "BAD_CONFIG",
        );
      // A jdbc source cannot make the engine refuse a write, so only the account keeps the read path read-only.
      if (v.readOnlyAccount !== true)
        throw new UsageError(
          `${path}: sources.${name}.readOnlyAccount: a jdbc source cannot make the database refuse a write. Sign on as an account that may only read, then set readOnlyAccount: true`,
          "BAD_CONFIG",
        );
      sources[name] = {
        ...(v as object),
        name,
        type: "jdbc",
      } as SourceConfig;
      continue;
    }
    if (v.type !== "postgres")
      throw new UsageError(
        `${path}: sources.${name}.type ${JSON.stringify(v.type)}: use postgres, mapepire, jdbc, toolbox, or module for a custom connector`,
        "BAD_CONFIG",
      );
    knownSourceFields(path, name, v, "postgres");
    sources[name] = {
      ...(v as object),
      name,
      type: "postgres",
    } as SourceConfig;
  }
  const cfg = withToolbox({ path, sources }, [
    ...(listed as string[]).map((f) => resolve(dirname(path), f)),
    ...toolsFiles,
  ]);
  if (!Object.keys(sources).length)
    throw new UsageError(`${path}: no sources`, "BAD_CONFIG");
  for (const [field, what] of [
    ["runsDir", "the runs folder"],
    ["notes", "the field notes folder"],
    ["scriptsDir", "the saved scripts folder"],
  ] as const) {
    const v = raw[field];
    if (v !== undefined && (typeof v !== "string" || !v.trim()))
      throw new UsageError(
        `${path}: ${field} is ${what}, as a path relative to this file`,
        "BAD_CONFIG",
      );
  }
  const here = (v: unknown) => resolve(dirname(path), v as string);
  if (raw.budget !== undefined) {
    if (
      !raw.budget ||
      typeof raw.budget !== "object" ||
      Array.isArray(raw.budget)
    )
      throw new UsageError(`${path}: budget must be a map`, "BAD_CONFIG");
    for (const [k, v] of Object.entries(raw.budget)) {
      const problem = budgetProblem(k, v);
      if (problem)
        throw new UsageError(`${path}: budget.${problem}`, "BAD_CONFIG");
    }
  }
  const traceTags = (doc as { traceTags?: unknown }).traceTags;
  if (raw.storeResult !== undefined && typeof raw.storeResult !== "boolean")
    throw new UsageError(
      `${path}: storeResult: use true or false`,
      "BAD_CONFIG",
    );
  if (traceTags !== undefined && typeof traceTags !== "boolean")
    throw new UsageError(`${path}: traceTags: use true or false`, "BAD_CONFIG");
  return {
    ...cfg,
    ...(raw.storeResult !== undefined ? { storeResult: raw.storeResult } : {}),
    ...(raw.runsDir !== undefined ? { runsDir: here(raw.runsDir) } : {}),
    ...(raw.notes !== undefined ? { notesDir: here(raw.notes) } : {}),
    ...(raw.scriptsDir !== undefined
      ? { scriptsDir: here(raw.scriptsDir) }
      : {}),
    ...(raw.budget ? { budget: raw.budget } : {}),
    ...(traceTags ? { traceTags } : {}),
  };
}

/** The connection settings of one source, with its environment variables filled in. */
export function resolveSource(cfg: Config, name: string): SourceConfig {
  // An own property only: a name such as constructor or toString is not a source of every configuration.
  const s = Object.hasOwn(cfg.sources, name) ? cfg.sources[name] : undefined;
  if (!s)
    throw new UsageError(
      `source ${name} is not in ${cfg.path}. Sources: ${Object.keys(cfg.sources).join(", ")}`,
      "NO_SOURCE",
    );
  // A Toolbox source's variables were filled in, Toolbox's way, when its file was read.
  if (s.toolbox) return { ...s };
  // The restricted columns are used exactly as written, so that a variable cannot change which columns are protected.
  const { restricted, notes, block, ...fields } = s;
  const out = interpolate(fields, `sources.${name}`) as SourceConfig;
  if (restricted !== undefined) out.restricted = restricted;
  if (notes !== undefined) out.notes = notes;
  if (block !== undefined) out.block = block;
  // A connector checks its own fields. Only readOnlyAccount belongs to the runtime, and it must be a real
  // boolean, so that a value from a variable cannot change the check by accident.
  if (out.type === "module") {
    if (
      out.readOnlyAccount !== undefined &&
      typeof out.readOnlyAccount !== "boolean"
    )
      throw new UsageError(
        `sources.${name}.readOnlyAccount: use true or false`,
        "BAD_CONFIG",
      );
    return out;
  }
  if (out.type === "toolbox") {
    out.file = resolve(dirname(cfg.path), out.file!);
    if (
      out.allowWritableReader !== undefined &&
      typeof out.allowWritableReader !== "boolean"
    )
      throw new UsageError(
        `sources.${name}.allowWritableReader: use true or false`,
        "BAD_CONFIG",
      );
    return out;
  }
  if (out.type === "jdbc") {
    const here = (p: string) => resolve(dirname(cfg.path), p);
    out.driver = (Array.isArray(out.driver) ? out.driver : [out.driver!]).map(
      here,
    );
    if (!out.jar) delete out.jar;
    else out.jar = here(out.jar);
    if (!out.java) delete out.java;
    else if (out.java.includes("/")) out.java = here(out.java);
    if (!out.driverClass) delete out.driverClass;
    if (typeof out.statementTimeoutMs === "string")
      out.statementTimeoutMs = Number(out.statementTimeoutMs);
    return out;
  }
  if (typeof out.port === "string") out.port = Number(out.port);
  if (out.type === "mapepire") {
    // Paths are relative to the folder that holds nf.yaml; a bare java is looked up on the PATH. An empty value,
    // such as ${JAR:-}, means the default.
    for (const k of ["jar", "driver", "java"] as const) {
      const p = out[k];
      if (!p) delete out[k];
      else if (k !== "java" || p.includes("/"))
        out[k] = resolve(dirname(cfg.path), p as string);
    }
    if (out.server) {
      const server = { ...out.server };
      if (typeof server.port === "string")
        server.port = server.port ? Number(server.port) : undefined;
      if (server.port === undefined) delete server.port;
      if (server.ca) server.ca = resolve(dirname(cfg.path), server.ca);
      else delete server.ca;
      out.server = server;
    }
    if (
      out.allowWritableReader !== undefined &&
      typeof out.allowWritableReader !== "boolean"
    )
      throw new UsageError(
        `sources.${name}.allowWritableReader: use true or false`,
        "BAD_CONFIG",
      );
    return out;
  }
  // A value from a variable is a string, and node-postgres reads any non-empty string as true, so ssl: ${X:-false}
  // would turn TLS on. Only the strings "true" and "false" stand for the booleans.
  const ssl: unknown = out.ssl;
  if (typeof ssl === "string") {
    if (ssl !== "true" && ssl !== "false")
      throw new UsageError(
        `sources.${name}.ssl ${JSON.stringify(ssl)}: use true, false or a map of TLS options`,
        "BAD_CONFIG",
      );
    out.ssl = ssl === "true";
  }
  // pg-connection-string reads any text without a scheme as a host name, so a mistyped url would sign on
  // to a host named after part of it and fail with a misleading message. An empty url, such as ${URL:-}, means none.
  if (out.url && !/^postgres(ql)?:\/\//i.test(String(out.url)))
    throw new UsageError(
      `sources.${name}.url: the url is not a PostgreSQL connection URL; it starts with postgres:// or postgresql://`,
      "BAD_CONFIG",
    );
  return out;
}

const STATEMENT = /^[A-Za-z]+( [A-Za-z]+)*$/;
const ROUTINE =
  /^[A-Za-z_$#@][A-Za-z0-9_$#@]*(\.[A-Za-z_$#@][A-Za-z0-9_$#@]*)*$/;

/**
 * A source's block: { statements, routines }, used exactly as written, like restricted, so that a variable cannot
 * change what is blocked. Statements are kept in upper case and routines in lower case, as the card's guard writes them.
 */
export function parseBlock(v: unknown, where: string): Block {
  const bad = (m: string): never => {
    throw new UsageError(`${where}: ${m}`, "BAD_CONFIG");
  };
  if (!v || typeof v !== "object" || Array.isArray(v))
    bad("takes statements and routines, each a list");
  const b = v as Record<string, unknown>;
  for (const k of Object.keys(b))
    if (k !== "statements" && k !== "routines")
      bad(`nf does not know the field ${k}; it takes statements and routines`);
  const list = (k: "statements" | "routines", re: RegExp, what: string) => {
    const x = b[k] ?? [];
    if (!Array.isArray(x)) return bad(`${k} must be a list`);
    return x.map((e) => {
      const t = typeof e === "string" ? e.trim().replace(/\s+/g, " ") : "";
      if (!re.test(t)) bad(`${k}: ${JSON.stringify(e)} is not ${what}`);
      return k === "statements" ? t.toUpperCase() : t.toLowerCase();
    });
  };
  return {
    statements: list(
      "statements",
      STATEMENT,
      "a statement's leading keywords, such as UPDATE or CALL",
    ),
    routines: list(
      "routines",
      ROUTINE,
      "a routine name, such as qsys2.qcmdexc or dblink",
    ),
  };
}
