// nf sources: the sources a run may use, with their type, engine and conformance level, and with --check, a sign-on
// to each and the identity check a run makes before its script starts. Without --check nothing connects and no
// password variable needs to be set, so the listing never prints a connection field.
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Adapter } from "../../spec/adapter.js";
import { toolboxEngine } from "../adapters/toolbox/index.js";
import { DbError, SignOnError, UsageError } from "../runtime/errors.js";
import { hintOf } from "../runtime/hints.js";
import { checkContract } from "../runtime/run.js";
import { type Block, type Config, resolveSource } from "./config.js";
import {
  type ConnectorAdapter,
  conformancePath,
  connectSource,
  levelOf,
  locate,
} from "./connector.js";

/** One source to list. nf.yaml gives one per entry under sources; the Toolbox import adds its own (toolboxSources). */
export interface SourceEntry {
  name: string;
  /** The file that defines the source. */
  from: string;
  type: string;
  /** The engine, when the configuration names it; otherwise the conformance report's, or null. */
  engine: string | null;
  /** For a type: module source, the connector as nf.yaml names it, so that its level can be tied to its version. */
  module?: string;
  connect(): Promise<Adapter>;
  allowWritableReader: boolean;
  allowUnsafeIdentity: boolean;
  /** The source's block list in nf.yaml, when it sets one. */
  block?: Block;
}

export interface SourceCheck {
  ok: boolean;
  /** Present when the source signed on. */
  identity?: {
    user: string;
    safe: boolean;
    can_write: boolean;
    reasons: string[];
  };
  /** What a run on this source would warn about, such as a reading identity that may write and is accepted. */
  warnings?: string[];
  /** Present when the sign-on or the identity check failed, with what to do next and the guide topic, as every error nf reports carries. */
  error?: { code: string; message: string; next: string; see: string };
}

export interface ListedSource {
  name: string;
  from: string;
  type: string;
  engine: string | null;
  /**
   * The conformance level: with --check, the level the adapter's card states; without, the level the source's
   * conformance report declares, or null when there is no report.
   */
  level: number | null;
  /** proven when the conformance report shows that level reached (and, for a connector, by this package and version). */
  conformance: "proven" | "declared";
  /** The source's block list in nf.yaml, when it sets one: what every run refuses on top of the card's guard. */
  block?: Block;
  check?: SourceCheck;
}

/** The sources of nf.yaml, read without interpolating their fields, so that no variable needs to be set. */
export function configSources(cfg: Config): SourceEntry[] {
  return Object.entries(cfg.sources)
    .filter(([, s]) => !s.toolbox)
    .map(([name, s]) => ({
      name,
      from: cfg.path,
      type: s.type,
      engine:
        s.type === "postgres"
          ? "postgresql"
          : s.type === "toolbox"
            ? toolboxEngine(
                resolve(dirname(cfg.path), String(s.file)),
                s.source,
              )
            : s.type === "mapepire"
              ? (s.engine ?? null)
              : s.type === "jdbc"
                ? "jdbc"
                : null,
      ...(s.type === "module" && typeof s.module === "string"
        ? { module: s.module }
        : {}),
      ...(s.block ? { block: s.block } : {}),
      connect: () => connectSource(resolveSource(cfg, name), cfg.path),
      allowWritableReader: s.allowWritableReader === true,
      // loadConfig accepts allowSpecialAuthorities only on a Db2 for i source, as main.ts's sourceSpecs reads it.
      allowUnsafeIdentity:
        s.type === "mapepire" &&
        s.engine === "db2i" &&
        s.allowSpecialAuthorities === true,
    }));
}

/**
 * The sources of the MCP Toolbox files that nf.yaml's toolbox: list or --tools-file names. loadConfig has already
 * read them into cfg.sources as postgres sources, marked with the file they came from.
 */
export function toolboxSources(cfg: Config): SourceEntry[] {
  return Object.entries(cfg.sources)
    .filter(([, s]) => s.toolbox)
    .map(([name, s]) => ({
      name,
      from: String(s.toolbox),
      type: s.type,
      engine: "postgresql",
      connect: () => connectSource(resolveSource(cfg, name), cfg.path),
      allowWritableReader: false,
      allowUnsafeIdentity: false,
    }));
}

type Report = { engine?: unknown; declared?: unknown; reached?: unknown };
function readReport(dir: string, name: string): Report | null {
  const file = conformancePath(dir, name);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Report;
  } catch {
    return null;
  }
}

/** Whether a source's level is proven, without connecting: by its report, and for a connector, by its installed version. */
function provenWithoutConnecting(
  entry: SourceEntry,
  dir: string,
  report: Report | null,
): "proven" | "declared" {
  if (
    !report ||
    typeof report.declared !== "number" ||
    report.reached !== report.declared
  )
    return "declared";
  if (entry.type !== "module") return "proven";
  try {
    return levelOf(
      entry.name,
      dir,
      locate(entry.name, entry.module ?? "", dir),
      report.declared,
    );
  } catch {
    return "declared";
  }
}

/**
 * Sign on to a source and make the identity check of run.ts (before its script starts): the contract version, an
 * identity that can bypass read-only mode, and a reading identity that may write. The adapter is always closed.
 */
async function check(
  entry: SourceEntry,
  inspect?: (adapter: Adapter) => void,
): Promise<{ check: SourceCheck; adapter?: Adapter }> {
  let adapter: Adapter | undefined;
  try {
    adapter = await entry.connect();
    const id = adapter.identity;
    const identity = {
      user: id.user,
      safe: id.safe,
      can_write: id.canWrite,
      reasons: id.reasons,
    };
    checkContract(entry.name, adapter.card?.contract);
    const warnings: string[] = [];
    if (!id.safe && !entry.allowUnsafeIdentity)
      throw new SignOnError(
        entry.name,
        `source ${entry.name}: the identity ${id.user} can bypass read-only mode (${id.reasons.join(", ")}). Sign on as a role without these privileges`,
        "IDENTITY_UNSAFE",
      );
    if (!id.safe)
      warnings.push(
        `source ${entry.name}: the reading identity ${id.user} can bypass read-only mode (${id.reasons.join(", ")}), and the source accepts it`,
      );
    if (id.canWrite && !entry.allowWritableReader)
      throw new SignOnError(
        entry.name,
        `source ${entry.name}: the reading identity ${id.user} may write (${id.reasons.join(", ") || "it holds a write privilege"}). Sign on as a read-only role, or set allowWritableReader for this source to rely on the engine's read-only session alone`,
        "IDENTITY_MAY_WRITE",
      );
    if (id.canWrite)
      warnings.push(
        `source ${entry.name}: the reading identity ${id.user} may write; only the engine's read-only ${adapter.card.features.readOnly} guards the read path`,
      );
    inspect?.(adapter);
    return { check: { ok: true, identity, warnings }, adapter };
  } catch (e) {
    const code =
      e instanceof UsageError || e instanceof SignOnError
        ? e.code
        : e instanceof DbError
          ? "SIGN_ON_FAILED"
          : "INTERNAL";
    const identity = adapter
      ? {
          identity: {
            user: adapter.identity.user,
            safe: adapter.identity.safe,
            can_write: adapter.identity.canWrite,
            reasons: adapter.identity.reasons,
          },
        }
      : {};
    // The raise site's own next wins over the code's entry in hints.ts, as in the CLI's failure document.
    const own =
      e instanceof UsageError || e instanceof SignOnError ? e.next : undefined;
    return {
      check: {
        ok: false,
        ...identity,
        error: { code, message: (e as Error).message, ...hintOf(code, own) },
      },
      ...(adapter ? { adapter } : {}),
    };
  } finally {
    await adapter?.close().catch(() => {});
  }
}

/**
 * List the sources, and with check, sign on to each in turn. One source that fails does not hide the others.
 * inspect sees each adapter that passed the check, before it is closed; nf guide renders the fragments with it.
 */
export async function listSources(
  cfg: Pick<Config, "path">,
  opts: {
    check?: boolean;
    entries?: SourceEntry[];
    inspect?: (name: string, adapter: Adapter) => void;
  } = {},
): Promise<ListedSource[]> {
  const dir = dirname(cfg.path);
  const entries = opts.entries ?? [
    ...configSources(cfg as Config),
    ...toolboxSources(cfg as Config),
  ];
  const out: ListedSource[] = [];
  for (const entry of entries) {
    const report = readReport(dir, entry.name);
    const row: ListedSource = {
      name: entry.name,
      from: entry.from,
      type: entry.type,
      engine:
        entry.engine ??
        (typeof report?.engine === "string" ? report.engine : null),
      level: typeof report?.declared === "number" ? report.declared : null,
      conformance: provenWithoutConnecting(entry, dir, report),
      ...(entry.block ? { block: entry.block } : {}),
    };
    if (opts.check) {
      const { check: result, adapter } = await check(
        entry,
        opts.inspect && ((a) => opts.inspect!(entry.name, a)),
      );
      if (adapter?.card) {
        row.engine = adapter.card.engine;
        row.level = adapter.card.level;
        // A connector's own record says whether the report proves its package and version at the card's level.
        const connector = (adapter as Partial<ConnectorAdapter>).connector;
        row.conformance = connector
          ? (connector.level ?? "declared")
          : report &&
              report.declared === adapter.card.level &&
              report.reached === adapter.card.level &&
              report.engine === adapter.card.engine
            ? "proven"
            : "declared";
      }
      row.check = result;
    }
    out.push(row);
  }
  return out;
}
