// Custom connectors. A source with type: module names a module, by a path relative to nf.yaml or by a package
// name resolved from the folder that holds nf.yaml. Its default export, connect(options), receives the source's
// other fields and returns an Adapter. A connector runs in this process, outside the sandbox, like a driver.
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  Adapter,
  AdapterError,
  ErrorCode,
  Transaction,
} from "../../spec/adapter.js";
import { connectJdbc } from "../adapters/jdbc/index.js";
import { connectMapepire } from "../adapters/mapepire/index.js";
import { connectPostgres } from "../adapters/postgres/index.js";
import { connectToolbox } from "../adapters/toolbox/index.js";
import {
  DbError,
  SignOnError,
  StopError,
  UsageError,
} from "../runtime/errors.js";
import type { SourceConfig } from "./config.js";

/** Where a connector came from. The package and version are null for a connector named by a path. */
export interface ConnectorInfo {
  module: string;
  path: string;
  package: string | null;
  version: string | null;
  /** "proven" when the conformance kit's report for the source shows this package and version at the card's level. */
  level?: "proven" | "declared";
}
export type ConnectorAdapter = Adapter & { readonly connector: ConnectorInfo };

/** Where `nf adapter test` writes the conformance report of a source: under .nf/conformance beside nf.yaml. */
export const conformancePath = (configDir: string, source: string) =>
  join(configDir, ".nf", "conformance", `${source}.json`);

/**
 * Whether the kit proved the connector's level. It did when the source's conformance report names the same
 * package and version and shows that the connector reached the level its card states. A connector named by a
 * path has no version that the report could be tied to, so its level is always declared.
 */
export function levelOf(
  source: string,
  dir: string,
  info: ConnectorInfo,
  level: unknown,
): "proven" | "declared" {
  if (!info.package || !info.version) return "declared";
  try {
    const r = JSON.parse(
      readFileSync(conformancePath(dir, source), "utf8"),
    ) as {
      connector?: { package?: unknown; version?: unknown };
      declared?: unknown;
      reached?: unknown;
    };
    return r.connector?.package === info.package &&
      r.connector.version === info.version &&
      r.declared === level &&
      r.reached === level
      ? "proven"
      : "declared";
  } catch {
    return "declared";
  }
}

/** Connect one source of nf.yaml, whose path is configPath. */
export function connectSource(
  s: SourceConfig,
  configPath: string,
): Promise<Adapter> {
  if (s.type === "module") return connectModule(s, dirname(configPath));
  if (s.type === "mapepire")
    return connectMapepire({
      ...s,
      engine: s.engine!,
      driver: s.driver as string | undefined,
    });
  if (s.type === "jdbc")
    return connectJdbc({
      name: s.name,
      url: s.url!,
      driver: s.driver as string[],
      ...(s.user !== undefined ? { user: s.user } : {}),
      ...(s.password !== undefined ? { password: s.password } : {}),
      ...(s.driverClass ? { driverClass: s.driverClass } : {}),
      ...(s.jar ? { jar: s.jar } : {}),
      ...(s.java ? { java: s.java } : {}),
      ...(s.statementTimeoutMs !== undefined
        ? { statementTimeoutMs: s.statementTimeoutMs }
        : {}),
    });
  if (s.type === "toolbox")
    return connectToolbox({
      name: s.name,
      file: s.file!,
      ...(s.source ? { source: s.source } : {}),
    });
  return connectPostgres(s);
}

const isPath = (m: string) =>
  m === "." ||
  m === ".." ||
  m.startsWith("./") ||
  m.startsWith("../") ||
  isAbsolute(m);
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

const RESOLVE = "nf-connector-resolve:";

/**
 * The URL that `import(name)` loads from a module in the folder dir. import.meta.resolve takes no parent without
 * an experimental flag, so a resolve hook, registered only for this call, hands Node's own import resolution
 * (the "import" condition of a package's exports, or its main) the folder's nf.yaml as the parent.
 */
function resolveImport(name: string, dir: string): string {
  const parentURL = pathToFileURL(join(dir, "nf.yaml")).href;
  const hooks = registerHooks({
    resolve: (specifier, context, next) =>
      specifier.startsWith(RESOLVE)
        ? next(specifier.slice(RESOLVE.length), { ...context, parentURL })
        : next(specifier, context),
  });
  try {
    return import.meta.resolve(RESOLVE + name);
  } finally {
    hooks.deregister();
  }
}

/** The file a source's module names, and for a package, its name and version. */
export function locate(
  name: string,
  module: string,
  dir: string,
): ConnectorInfo {
  const bad = (why: string) =>
    new UsageError(`sources.${name}.module: ${why}`, "BAD_CONFIG");
  if (isPath(module)) {
    const path = resolve(dir, module);
    if (!existsSync(path)) throw bad(`${path} does not exist`);
    return { module, path, package: null, version: null };
  }
  let url: string;
  try {
    url = resolveImport(module, dir);
  } catch (e) {
    throw bad(
      `cannot find the package ${module} from ${dir}: ${message(e)}. Install it in that folder`,
    );
  }
  if (!url.startsWith("file:"))
    throw bad(
      `${module} is not a package installed in ${dir}: it resolves to ${url}`,
    );
  const path = fileURLToPath(url);
  // The package's own package.json is the nearest one above its entry file that carries its name.
  const pkg = module.startsWith("@")
    ? module.split("/").slice(0, 2).join("/")
    : module.split("/")[0]!;
  for (let d = dirname(path); ; d = dirname(d)) {
    const file = join(d, "package.json");
    if (existsSync(file)) {
      try {
        const json = JSON.parse(readFileSync(file, "utf8")) as {
          name?: unknown;
          version?: unknown;
        };
        if (json.name === pkg)
          return {
            module,
            path,
            package: pkg,
            version: typeof json.version === "string" ? json.version : null,
          };
      } catch {
        /* not this one */
      }
    }
    if (dirname(d) === d) return { module, path, package: pkg, version: null };
  }
}

async function connectModule(
  s: SourceConfig,
  dir: string,
): Promise<ConnectorAdapter> {
  // notes and block belong to the runtime, not to the connector.
  const {
    type: _type,
    module = "",
    notes: _notes,
    block: _block,
    ...fields
  } = s;
  const info = locate(s.name, module, dir);
  const label = info.package
    ? `${info.package}${info.version ? `@${info.version}` : ""}`
    : info.path;
  let loaded: { default?: unknown };
  try {
    loaded = (await import(pathToFileURL(info.path).href)) as {
      default?: unknown;
    };
  } catch (e) {
    throw new UsageError(
      `source ${s.name}: cannot load the connector ${label}: ${message(e)}`,
      "BAD_CONFIG",
    );
  }
  const connect = loaded.default;
  if (typeof connect !== "function")
    throw new UsageError(
      `source ${s.name}: the connector ${label} has no default export connect(options)`,
      "BAD_CONFIG",
    );
  let adapter: Adapter;
  try {
    adapter = (await connect({
      ...fields,
      name: s.name,
      configDir: dir,
    })) as Adapter;
  } catch (e) {
    if (e instanceof UsageError || e instanceof SignOnError) throw e;
    throw new SignOnError(
      s.name,
      `source ${s.name}: the connector ${label} could not connect: ${message(e)}`,
    );
  }
  const a = adapter as Partial<Adapter> | null | undefined;
  const missing =
    !a || typeof a !== "object"
      ? ["everything"]
      : [
          ...(["card", "identity", "fragments", "catalog"] as const).filter(
            (k) => !a[k] || typeof a[k] !== "object",
          ),
          ...(
            ["describe", "execute", "explain", "cancel", "close"] as const
          ).filter((k) => typeof a[k] !== "function"),
        ];
  if (missing.length) {
    await Promise.resolve(a?.close?.()).catch(() => {});
    throw new UsageError(
      `source ${s.name}: the connector ${label} did not return an adapter: it lacks ${missing.join(", ")}`,
      "BAD_CONFIG",
    );
  }
  // A level 1 connector cannot make the engine refuse a write, so the person who configures the source must
  // state that its account may only read.
  if (!(adapter.card.level >= 2) && s.readOnlyAccount !== true) {
    await adapter.close().catch(() => {});
    throw new UsageError(
      `source ${s.name}: the connector ${label} is level ${adapter.card.level} and cannot enforce read-only. Sign on as an account that may only read, then set readOnlyAccount: true on the source`,
      "BAD_CONFIG",
    );
  }
  return wrap(adapter, s.name, {
    ...info,
    level: levelOf(s.name, dir, info, adapter.card.level),
  });
}

const ERROR_CODES = new Set<string>([
  "UNKNOWN_COLUMN",
  "UNKNOWN_TABLE",
  "SYNTAX",
  "READ_ONLY",
  "DENIED",
  "TYPE",
  "TIMEOUT",
  "SIGN_ON_FAILED",
  "OTHER",
] satisfies ErrorCode[]);

/** A connector's error in the common shape becomes the runtime's DbError. Anything else passes through. */
function toDbError(e: unknown): unknown {
  if (
    e instanceof DbError ||
    e instanceof StopError ||
    e instanceof UsageError ||
    e instanceof SignOnError
  )
    return e;
  const o = e as Partial<AdapterError> | null;
  if (
    o &&
    typeof o === "object" &&
    typeof o.code === "string" &&
    ERROR_CODES.has(o.code) &&
    typeof o.message === "string"
  )
    return new DbError(o as AdapterError);
  return e;
}
const guard =
  <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
  async (...args: A): Promise<R> => {
    try {
      return await fn(...args);
    } catch (e) {
      throw toDbError(e);
    }
  };

/**
 * The connector's adapter under the source's name, with its errors as DbError, which is how the bridge tells a
 * failed call from a fault in nf, and with where it came from.
 */
function wrap(
  a: Adapter,
  name: string,
  connector: ConnectorInfo,
): ConnectorAdapter {
  return {
    name,
    card: a.card,
    identity: a.identity,
    ...(a.writerUser ? { writerUser: a.writerUser } : {}),
    fragments: a.fragments,
    describe: guard((text: string) => a.describe(text)),
    execute: guard(
      (
        text: string,
        params: unknown[],
        options: Parameters<Adapter["execute"]>[2],
      ) => a.execute(text, params, options),
    ),
    explain: guard((text: string, params: unknown[]) =>
      a.explain(text, params),
    ),
    catalog: {
      schemas: guard(() => a.catalog.schemas()),
      tables: guard((schema?: string) => a.catalog.tables(schema)),
      columns: guard((table: string) => a.catalog.columns(table)),
      keys: guard((table: string) => a.catalog.keys(table)),
    },
    ...(a.transaction
      ? {
          transaction: <T>(
            fn: (tx: Transaction) => Promise<T>,
            options: { commit: boolean; timeoutMs: number },
          ) =>
            guard(() =>
              a.transaction!(
                (tx) =>
                  fn({
                    execute: guard((text: string, params: unknown[]) =>
                      tx.execute(text, params),
                    ),
                  }),
                options,
              ),
            )(),
        }
      : {}),
    cancel: (callId?: string) => a.cancel(callId),
    ...(a.extensions ? { extensions: a.extensions } : {}),
    close: () => a.close(),
    connector,
  };
}
