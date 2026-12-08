// The mapepire adapter: spec/adapter.d.ts (contract 1.0) over the Mapepire server of normalform-dev/nf-jdbc-bridge,
// which wraps any JDBC driver. What differs by engine is in an engine profile (./profiles), as data and a few
// small functions; this file is the same for every engine.
//
// Read path: one client, which is one child process and one JDBC connection, with autocommit off. The adapter
// sends one statement at a time and rolls back after each, so every statement runs alone in a transaction that
// is undone, as on the native PostgreSQL adapter. One at a time also makes cancel exact: both pgjdbc and jt400
// cancel whatever runs on the connection, so a cancel sent while two statements shared it could stop the wrong one.
// Write path: a second client, signed on as the writer the first time transaction() needs it.
//
// The adapter keeps its own deadline for each call. When a call passes it, the adapter cancels the request on the
// server; if no reply comes within two seconds after that, it stops the server and starts a new one before the
// next call, because under memory pressure the server can stop answering without an error.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  Adapter,
  CatalogColumn,
  CatalogKey,
  CatalogSchema,
  CatalogTable,
  Column,
  ExecuteResult,
  Transaction,
} from "../../../spec/adapter.js";
import {
  DbError,
  reasonOf,
  SignOnError,
  UsageError,
} from "../../runtime/errors.js";
import { lex } from "../../runtime/lexer.js";
import {
  type MapepireCatalogKind,
  type MapepireCatalogOptions,
  type MapepireColumn,
  type MapepireConnectOptions,
  MapepireError,
  type MapepireSession,
  startMapepire,
} from "./client.js";
import { openDaemon, startDaemon } from "./daemon.js";
import { db2i } from "./profiles/db2i.js";
import { postgresql } from "./profiles/postgresql.js";
import {
  columnOf,
  type EngineProfile,
  type ProfileConfig,
  portableType,
  wireValue,
} from "./profiles/profile.js";

export const PROFILES: Record<string, EngineProfile> = { db2i, postgresql };

export interface MapepireConfig extends ProfileConfig {
  engine: EngineProfile["engine"];
  user?: string;
  password?: string;
  /** The identity of the write path. Only a profile with RETURNING (postgresql) has one; with it the source is level 3. */
  writer?: { user: string; password?: string };
  /** The server's jar-with-dependencies. Default: mapepire-server.jar in $NF_MAPEPIRE_DIR, else in .nf/mapepire in nf's own folder. */
  jar?: string;
  /** The JDBC driver's jar. Default: the profile's jar (jt400.jar or postgresql.jar) in the same folder. */
  driver?: string;
  /** The java executable. Default: java from the PATH. */
  java?: string;
  /**
   * A Mapepire server already running on IBM i, at host and this port, which nf reaches over a WebSocket with
   * mapepire-js instead of starting its own server. `ca` is the path of a PEM certificate to trust. Db2 for i only.
   */
  server?: { port?: number; ca?: string };
  /** The longest any one statement may run. Default 30 s. The run's own time budget can shorten it. */
  statementTimeoutMs?: number;
}

/**
 * A mapepire adapter also tells which database job its reader runs in, on Db2 for i, and the key a result column
 * of a given name has in a row, which nf types uses so that its field names are the rows' keys.
 */
export type MapepireAdapter = Adapter & {
  readonly job: string | null;
  rowKey(name: string): string;
};

/** Starts one client. Tests replace it to run the adapter against a stand-in server. */
export type StartClient = (
  role: "reader" | "writer",
  connect: MapepireConnectOptions,
) => Promise<MapepireSession>;

const GRACE_MS = 2000;
const BLOCK = 10_000;

/**
 * Where scripts/build-mapepire.sh puts the jars, unless a source names them: $NF_MAPEPIRE_DIR, else .nf/mapepire in
 * nf's own folder, the one that holds its package.json and scripts/, whether nf runs from src or from dist.
 */
export function mapepireDir(): string {
  if (process.env.NF_MAPEPIRE_DIR) return process.env.NF_MAPEPIRE_DIR;
  let dir = dirname(fileURLToPath(import.meta.url));
  while (!existsSync(join(dir, "package.json")) && dirname(dir) !== dir)
    dir = dirname(dir);
  return join(dir, ".nf", "mapepire");
}

export async function connectMapepire(
  cfg: MapepireConfig,
): Promise<MapepireAdapter> {
  const profile = PROFILES[cfg.engine];
  if (!profile)
    throw new UsageError(
      `sources.${cfg.name}.engine ${JSON.stringify(cfg.engine)}: use db2i or postgresql`,
      "BAD_CONFIG",
    );
  if (cfg.server) return connectDaemon(cfg, profile);
  const dir = mapepireDir();
  const jar = cfg.jar || join(dir, "mapepire-server.jar");
  const driver = cfg.driver || join(dir, profile.driverJar);
  for (const [field, path] of [
    ["jar", jar],
    ["driver", driver],
  ] as const) {
    if (!existsSync(path))
      throw new UsageError(
        `sources.${cfg.name}.${field}: ${path} does not exist. Build the server and fetch the drivers with scripts/build-mapepire.sh in a clone of the nf repository, which an installed nf does not include, and then set NF_MAPEPIRE_DIR, or ${field} in nf.yaml, to where it wrote them, outside node_modules`,
        "BAD_CONFIG",
      );
  }
  // The JVM writes a timestamp with a zone in its own time zone; in UTC the profile can write it as ISO 8601 with Z.
  const start: StartClient = (_role, connect) =>
    startMapepire(
      {
        jar,
        drivers: [driver],
        jvmArgs: ["-Duser.timezone=UTC"],
        ...(cfg.java ? { java: cfg.java } : {}),
      },
      connect,
    );
  return openMapepire(cfg, profile, start);
}

/** The adapter over a Mapepire server already running on IBM i. */
async function connectDaemon(
  cfg: MapepireConfig,
  profile: EngineProfile,
): Promise<MapepireAdapter> {
  const bad = (why: string) =>
    new UsageError(`sources.${cfg.name}.server: ${why}`, "BAD_CONFIG");
  const server = cfg.server!;
  if (cfg.engine !== "db2i")
    throw bad("only a source with engine db2i reaches a Mapepire server");
  for (const k of ["jar", "driver", "java", "url", "port"] as const)
    if (cfg[k] !== undefined)
      throw bad(
        `remove ${k}: nf starts no server of its own, and the Mapepire server connects to the database on IBM i`,
      );
  if (!cfg.host)
    throw bad("give host, the IBM i that runs the Mapepire server");
  const port = server.port ?? 8076;
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw bad(`port ${JSON.stringify(server.port)} is not a port number`);
  let ca: string | undefined;
  if (server.ca) {
    try {
      ca = readFileSync(server.ca, "utf8");
    } catch (e) {
      throw bad(`ca: ${server.ca} cannot be read: ${reasonOf(e)}`);
    }
  }
  const open = openDaemon({
    host: cfg.host,
    port,
    ...(ca ? { ca } : {}),
  });
  return openMapepire(cfg, profile, (_role, connect) =>
    startDaemon(open, connect),
  );
}

/** The adapter over a profile and a way to start clients. connectMapepire is the usual way in. */
export async function openMapepire(
  cfg: MapepireConfig,
  profile: EngineProfile,
  start: StartClient,
): Promise<MapepireAdapter> {
  const bad = (why: string) =>
    new UsageError(`sources.${cfg.name}: ${why}`, "BAD_CONFIG");
  const problem = profile.problem(cfg);
  if (problem) throw bad(problem);
  if (cfg.url && !cfg.url.startsWith(profile.urlPrefix))
    throw bad(`url must start with ${profile.urlPrefix}`);
  // A password in the URL would travel in the server's trace; it belongs in password.
  if (cfg.url && /password\s*=/i.test(cfg.url))
    throw bad("put the password in password, not in the url");
  if (cfg.writer && !profile.returning)
    throw bad(
      `${profile.engine} has no INSERT, UPDATE or DELETE ... RETURNING, which propose needs, so the source cannot have a writer: remove writer`,
    );

  const cap = cfg.statementTimeoutMs ?? 30_000;
  const url = profile.url(cfg);
  const application = "normalform";
  const reader = new Lane(
    async () => {
      const c = await start("reader", {
        url,
        user: cfg.user,
        password: cfg.password,
        props: profile.readerProps(cfg),
        application,
        ...(profile.readOnlyHint ? { readOnly: true } : {}),
      });
      await c.setAutoCommit(false);
      return c;
    },
    async (c) => void (await c.rollback()),
  );
  const writerCfg = cfg.writer;
  const writer = writerCfg
    ? new Lane(async () => {
        const c = await start("writer", {
          url,
          user: writerCfg.user,
          password: writerCfg.password,
          props: profile.writerProps(cfg),
          application,
        });
        await c.setAutoCommit(false);
        return c;
      })
    : undefined;

  let n = 0;
  const nextId = () => `nf-${cfg.name}-${++n}`;

  const mapError = (
    e: unknown,
    params: unknown[] = [],
    text?: string,
  ): unknown => {
    if (
      e instanceof DbError ||
      e instanceof UsageError ||
      e instanceof SignOnError
    )
      return e;
    if (e instanceof Started)
      return new DbError({
        code: "OTHER",
        message: `source ${cfg.name}: the Mapepire server could not start again: ${e.message}`,
      });
    if (!(e instanceof MapepireError)) return e;
    if (e.reason !== "request")
      return new DbError({
        code: "OTHER",
        message: `source ${cfg.name}: ${e.message}`,
      });
    const code =
      e.timedOut || e.cancelled
        ? "TIMEOUT"
        : profile.errorCode(e.sqlstate, e.sqlCode, text, e.message);
    return new DbError({
      code,
      message: e.message,
      ...(e.sqlstate ? { sqlstate: e.sqlstate } : {}),
      ...profile.errorDetail?.(e.message, params),
    });
  };

  // The card's identifier quote, once sign-on has read it; '"' until then.
  let quote: '"' | "`" | "[" = '"';
  /** Refuse what must not reach the engine: more than one statement, or what the profile cannot run safely. */
  const check = (text: string) => {
    const tokens = lex(text, { quote, dollarQuotes: false });
    const semi = tokens.findIndex((t) => t.kind === "punct" && t.text === ";");
    if (
      semi >= 0 &&
      tokens.slice(semi).some((t) => !(t.kind === "punct" && t.text === ";"))
    )
      throw new DbError({
        code: "SYNTAX",
        message: "one statement per call: nothing may follow a semicolon",
      });
    const refused = profile.refuse?.(text, quote);
    if (refused) throw new DbError(refused);
  };

  const ms = (timeoutMs: number) =>
    Math.max(1, Math.min(cap, Math.floor(timeoutMs)));

  /** Rows as arrays, read on the read path, at most `want` of them. */
  const readRaw = (
    text: string,
    params: unknown[],
    maxRows: number,
    timeoutMs: number,
    callId?: string,
  ) =>
    reader
      .run(callId, ms(timeoutMs), async (c, track) => {
        const want = Number.isFinite(maxRows) ? maxRows + 1 : Infinity;
        let r = await c.query(text, params, {
          id: track(nextId()),
          rows: Math.min(want, BLOCK),
          timeoutMs: ms(timeoutMs),
        });
        const columns = r.columns;
        const rows = [...r.rows];
        while (!r.done && rows.length < want) {
          r = await c.fetchMore(r.id, Math.min(want - rows.length, BLOCK));
          rows.push(...r.rows);
        }
        // A result that is done is closed on the server, but a prepared statement stays open until it is closed.
        if (!r.done || params.length) await c.closeQuery(r.id).catch(() => {});
        const truncated = rows.length > maxRows;
        return {
          columns,
          rows: truncated ? rows.slice(0, maxRows) : rows,
          truncated,
        };
      })
      .catch((e) => {
        throw mapError(e, params, text);
      });

  const shape = (
    cols: MapepireColumn[],
    rows: unknown[][],
  ): { columns: Column[]; rows: Record<string, unknown>[] } => {
    const columns = columnsOf(cols, profile);
    return {
      columns,
      rows: rows.map((r) =>
        Object.fromEntries(
          columns.map((col, i) => [col.name, wireValue(r[i], col)]),
        ),
      ),
    };
  };

  /** Read DatabaseMetaData, every row. */
  const meta = (kind: MapepireCatalogKind, o: MapepireCatalogOptions) =>
    reader
      .run(undefined, cap, async (c, track) => {
        let r = await c.catalog(kind, {
          ...o,
          id: track(nextId()),
          rows: BLOCK,
        });
        const rows = [...r.rows];
        while (!r.done) {
          r = await c.fetchMore(r.id, BLOCK);
          rows.push(...r.rows);
        }
        return rows;
      })
      .catch((e) => {
        throw mapError(e);
      });

  // Sign on, and find out who we are and what that identity may do.
  let signOn: Awaited<ReturnType<EngineProfile["signOn"]>>;
  try {
    signOn = await profile.signOn(
      async (text, params = []) =>
        (await readRaw(text, params, Infinity, cap)).rows,
      cfg,
      () =>
        reader
          .run(undefined, cap, async (c) => {
            if (!c.dbinfo)
              throw new Error(
                "this Mapepire server cannot report the database's metadata",
              );
            return c.dbinfo();
          })
          .catch((e) => {
            throw mapError(e);
          }),
    );
  } catch (e) {
    await reader.close();
    const why = reasonOf(e);
    throw new SignOnError(
      cfg.name,
      `source ${cfg.name}: sign-on failed: ${why}`,
    );
  }
  const level = profile.maxLevel === 1 ? 1 : writer ? 3 : 2;
  const card = profile.card(signOn.version, level, signOn);
  quote = card.identifiers.quote;
  const close = quote === "[" ? "]" : quote;
  const fold =
    card.identifiers.unquotedFold === "upper"
      ? (s: string) => s.toUpperCase()
      : (s: string) => s.toLowerCase();

  const esc = (c: string) => c.replace(/[[\]]/g, "\\$&");
  const namePart = new RegExp(
    `${esc(quote)}(?:[^${esc(close)}]|${esc(close)}${esc(close)})*${esc(close)}|[^.]+`,
    "g",
  );
  /**
   * How the catalog's rows name the level above a table: a schema, a JDBC catalog (the column before the schema in
   * every DatabaseMetaData row) or nothing, in which case every table is in signOn.defaultSchema.
   */
  const namespace = signOn.namespace ?? "schema";
  /** The namespace of a catalog row whose schema column is at index i. */
  const nsOf = (r: unknown[], i: number): string =>
    namespace === "schema"
      ? String(r[i])
      : namespace === "catalog"
        ? String(r[i - 1])
        : signOn.defaultSchema;
  /** The DatabaseMetaData filter for one namespace. */
  const inNs = (ns: string): MapepireCatalogOptions =>
    namespace === "schema"
      ? { schema: ns }
      : namespace === "catalog"
        ? { catalog: ns }
        : {};

  /** A schema and a table from "table" or "schema.table": a quoted part as written, an unquoted part folded. */
  const nameOf = (table: string) => {
    const parts = (table.match(namePart) ?? []).map((p) =>
      p.startsWith(quote)
        ? p.slice(1, -1).replaceAll(close + close, close)
        : fold(p.trim()),
    );
    if (namespace === "none")
      return {
        schema: signOn.defaultSchema,
        table: parts[parts.length - 1] ?? "",
      };
    return parts.length > 1
      ? {
          schema: parts.slice(0, -1).join("."),
          table: parts[parts.length - 1]!,
        }
      : { schema: signOn.defaultSchema, table: parts[0] ?? "" };
  };

  const catalog = {
    async schemas(): Promise<CatalogSchema[]> {
      if (namespace === "none")
        return [{ schema: signOn.defaultSchema, default: true }];
      return (
        await meta(namespace === "catalog" ? "catalogs" : "schemas", {})
      ).map((r) => ({
        schema: String(r[0]),
        default: String(r[0]) === signOn.defaultSchema,
      }));
    },
    async tables(schema?: string): Promise<CatalogTable[]> {
      const s =
        schema === undefined
          ? signOn.defaultSchema
          : nameOf(`${schema}.x`).schema;
      const out: CatalogTable[] = [];
      for (const r of await meta("tables", inNs(s))) {
        if (nsOf(r, 1) !== s) continue;
        const type = String(r[3]).toUpperCase();
        // Without schemas, the engine's own tables sit beside the person's (SQLite's sqlite_schema).
        if (namespace !== "schema" && type === "SYSTEM TABLE") continue;
        const kind = TABLE_KINDS[type];
        if (kind) out.push({ schema: s, name: String(r[2]), kind, rows: null });
      }
      return out.sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );
    },
    async columns(table: string): Promise<CatalogColumn[]> {
      const t = nameOf(table);
      const pk = new Set(
        (await catalog.keys(table)).find((k) => k.kind === "primary")
          ?.columns ?? [],
      );
      // JDBC takes patterns, in which _ and % match any character, so the rows are filtered to the exact names.
      const rows = (
        await meta("columns", { ...inNs(t.schema), table: t.table })
      ).filter((r) => nsOf(r, 1) === t.schema && r[2] === t.table);
      return rows
        .map((r) => {
          const type = portableType(Number(r[4]), String(r[5]));
          return {
            schema: t.schema,
            table: t.table,
            name: String(r[3]),
            position: Number(r[16]),
            type,
            nativeType: String(r[5]),
            scale: type === "decimal" && r[8] !== null ? Number(r[8]) : null,
            nullable: Number(r[10]) === 1,
            default:
              r[12] === null || r[12] === undefined ? null : String(r[12]),
            primaryKey: pk.has(String(r[3])),
          };
        })
        .sort((a, b) => a.position - b.position);
    },
    async keys(table: string): Promise<CatalogKey[]> {
      const t = nameOf(table);
      const keys: CatalogKey[] = [];
      const primary = (
        await meta("primary_keys", { ...inNs(t.schema), table: t.table })
      ).filter((r) => nsOf(r, 1) === t.schema && r[2] === t.table);
      if (primary.length) {
        primary.sort((a, b) => Number(a[4]) - Number(b[4]));
        keys.push({
          schema: t.schema,
          table: t.table,
          kind: "primary",
          name: (primary[0]![5] as string | null) ?? null,
          columns: primary.map((r) => String(r[3])),
          references: null,
        });
      }
      const foreign = new Map<string, unknown[][]>();
      for (const r of await meta("foreign_keys", {
        ...inNs(t.schema),
        table: t.table,
      })) {
        if (nsOf(r, 5) !== t.schema || r[6] !== t.table) continue;
        const name = String(r[11] ?? `${r[1]}.${r[2]}`);
        foreign.set(name, [...(foreign.get(name) ?? []), r]);
      }
      for (const [name, rows] of [...foreign].sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      )) {
        rows.sort((a, b) => Number(a[8]) - Number(b[8]));
        keys.push({
          schema: t.schema,
          table: t.table,
          kind: "foreign",
          name,
          columns: rows.map((r) => String(r[7])),
          references: {
            schema: nsOf(rows[0]!, 1),
            table: String(rows[0]![2]),
            columns: rows.map((r) => String(r[3])),
          },
        });
      }
      return keys;
    },
  };

  const describe = async (text: string): Promise<Column[]> => {
    check(text);
    return reader
      .run(undefined, cap, async (c, track) => {
        const p = await c.prepare(text, { id: track(nextId()) });
        await c.closeQuery(p.id).catch(() => {});
        return columnsOf(p.columns, profile);
      })
      .catch((e) => {
        throw mapError(e, [], text);
      });
  };

  const adapter: MapepireAdapter = {
    name: cfg.name,
    card,
    identity: signOn.identity,
    get job() {
      return reader.job;
    },
    rowKey: (name) => profile.columnName(name),
    fragments: profile.fragmentsOf?.(signOn) ?? profile.fragments,
    describe,
    async execute(
      text,
      params,
      { maxRows, timeoutMs, callId },
    ): Promise<ExecuteResult> {
      check(text);
      const r = await readRaw(text, params, maxRows, timeoutMs, callId);
      return { ...shape(r.columns, r.rows), truncated: r.truncated };
    },
    async explain(text, params) {
      check(text);
      // An engine that gives no estimate still prepares the statement, so a statement it cannot run fails here.
      if (!card.features.rowEstimate) await describe(text);
      return profile.explain(
        async (t, p = []) => (await readRaw(t, p, Infinity, cap)).rows,
        text,
        params,
      );
    },
    catalog,
    ...(writer && writerCfg
      ? {
          writerUser: writerCfg.user,
          async transaction<T>(
            fn: (tx: Transaction) => Promise<T>,
            { commit, timeoutMs }: { commit: boolean; timeoutMs: number },
          ): Promise<T> {
            try {
              return await writer.run(
                undefined,
                ms(timeoutMs),
                async (c, track) => {
                  const tx: Transaction = {
                    async execute(text, params) {
                      check(text);
                      try {
                        let r = await c.query(text, params, {
                          id: track(nextId()),
                          rows: BLOCK,
                        });
                        const columns = r.columns;
                        const rows = [...r.rows];
                        while (!r.done) {
                          r = await c.fetchMore(r.id, BLOCK);
                          rows.push(...r.rows);
                        }
                        if (params.length)
                          await c.closeQuery(r.id).catch(() => {});
                        return {
                          ...shape(columns, rows),
                          truncated: false,
                          ...(r.updateCount >= 0
                            ? { affectedRows: r.updateCount }
                            : {}),
                        };
                      } catch (e) {
                        throw mapError(e, params, text);
                      }
                    },
                  };
                  try {
                    const out = await fn(tx);
                    // The server runs commit as soon as it arrives, so every statement above has had its reply.
                    await (commit ? c.commit() : c.rollback());
                    return out;
                  } catch (e) {
                    await c.rollback().catch(() => writer.discard(c));
                    throw e;
                  }
                },
              );
            } catch (e) {
              // The writer signs on here, the first time a transaction needs it, so that a wrong writer password
              // fails the change that needs the writer and not a run that only reads.
              if (e instanceof Started)
                throw new DbError({
                  code: "SIGN_ON_FAILED",
                  message: `source ${cfg.name}: sign-on of the writer ${writerCfg.user} failed: ${e.message}`,
                });
              throw mapError(e);
            }
          },
        }
      : {}),
    // With a call id, only the call with that id. With none, every call in flight or waiting, the writer's included.
    async cancel(callId?: string) {
      reader.stop(callId);
      if (callId === undefined) writer?.stop();
    },
    async close() {
      await Promise.all([reader.close(), writer?.close()]);
    },
  };
  return adapter;
}

const TABLE_KINDS: Record<string, "table" | "view"> = {
  TABLE: "table",
  "BASE TABLE": "table",
  "PARTITIONED TABLE": "table",
  "FOREIGN TABLE": "table",
  "SYSTEM TABLE": "table",
  "MATERIALIZED QUERY TABLE": "table",
  VIEW: "view",
  "MATERIALIZED VIEW": "view",
};

/**
 * The columns of a result. Rows are read by position and returned as objects keyed by name, so two columns with
 * one name would leave one value where there were two: such a statement is refused.
 */
function columnsOf(cols: MapepireColumn[], profile: EngineProfile): Column[] {
  const seen = new Set<string>();
  return cols.map((c) => {
    const name = profile.columnName(c.label || c.name);
    if (seen.has(name))
      throw new DbError({
        code: "OTHER",
        message: `the result has more than one column named ${name}: give each column a distinct alias (expr AS name)`,
      });
    seen.add(name);
    return columnOf(c, name);
  });
}

/** A client that could not start or sign on. */
class Started extends Error {}

interface Call {
  callId: string | undefined;
  stop(why: DbError): void;
}

/**
 * One client and the calls on it, one at a time, in the order they came. A call has a deadline from the moment it
 * is made; a call still waiting at its deadline fails without reaching the server.
 */
class Lane {
  private client: MapepireSession | undefined;
  private tail: Promise<unknown> = Promise.resolve();
  private readonly calls = new Set<Call>();
  private closed = false;
  private readonly start: () => Promise<MapepireSession>;
  /** Runs after every call that reached the server, such as the read path's rollback. */
  private readonly after: ((c: MapepireSession) => Promise<void>) | undefined;

  constructor(
    start: () => Promise<MapepireSession>,
    after?: (c: MapepireSession) => Promise<void>,
  ) {
    this.start = start;
    this.after = after;
  }

  /** The database job of the current client, on Db2 for i. */
  get job(): string | null {
    return this.client?.job ?? null;
  }

  private async ensure(): Promise<MapepireSession> {
    if (this.closed)
      throw new MapepireError("the source is closed", { reason: "closed" });
    if (this.client) return this.client;
    try {
      this.client = await this.start();
    } catch (e) {
      throw new Started(e instanceof Error ? e.message : String(e));
    }
    return this.client;
  }

  /** Stop a client's server; the next call starts a new one. */
  discard(c: MapepireSession | undefined) {
    if (!c) return;
    if (this.client === c) this.client = undefined;
    void c.close();
  }

  /** Stop the calls with this call id, or every call. */
  stop(callId?: string) {
    for (const call of [...this.calls])
      if (callId === undefined || call.callId === callId)
        call.stop(
          new DbError({
            code: "TIMEOUT",
            message: "the statement was cancelled",
          }),
        );
  }

  run<T>(
    callId: string | undefined,
    timeoutMs: number,
    fn: (
      c: MapepireSession,
      track: (requestId: string) => string,
    ) => Promise<T>,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let state: "waiting" | "running" | "done" = "waiting";
      let stopped: DbError | undefined;
      let client: MapepireSession | undefined;
      let requestId: string | undefined;
      let grace: NodeJS.Timeout | undefined;
      const call: Call = {
        callId,
        stop: (why) => {
          if (state === "done") return;
          stopped ??= why;
          if (state === "waiting") {
            state = "done";
            this.calls.delete(call);
            clearTimeout(deadline);
            reject(why);
            return;
          }
          if (client && requestId)
            void client.cancel(requestId).catch(() => {});
          grace ??= setTimeout(() => {
            if (state !== "done") this.discard(client);
          }, GRACE_MS);
        },
      };
      const deadline = setTimeout(
        () =>
          call.stop(
            new DbError({
              code: "TIMEOUT",
              message: `the statement ran past its deadline of ${timeoutMs} ms and was cancelled`,
            }),
          ),
        timeoutMs,
      );
      this.calls.add(call);
      const mine = this.tail.then(async () => {
        if (state === "done") return;
        state = "running";
        try {
          client = await this.ensure();
          // A call that finished as its cancel was on the way has its whole answer, so it stands.
          resolve(await fn(client, (id) => (requestId = id)));
        } catch (e) {
          // A server that exited, or that this lane closed, is replaced before the next call.
          if (e instanceof MapepireError && e.reason !== "request")
            this.discard(client);
          reject(stopped ?? e);
        } finally {
          state = "done";
          this.calls.delete(call);
          clearTimeout(deadline);
          clearTimeout(grace);
          if (client && this.client === client && this.after)
            await this.after(client).catch(() => this.discard(client));
        }
      });
      this.tail = mine.catch(() => {});
    });
  }

  async close() {
    this.closed = true;
    this.stop();
    const c = this.client;
    this.client = undefined;
    await c?.close();
  }
}
