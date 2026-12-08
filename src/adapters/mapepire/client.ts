// A client for the Mapepire server of github.com/normalform-dev/nf-jdbc-bridge, run as a local child process.
//
// The server's --single mode speaks the Mapepire protocol over standard input and output: one JSON request
// per line in, one JSON reply per line out, each reply carrying the id of its request. The server runs each
// request on its own thread, so replies can come back in any order, and this client matches them to their
// requests by id. One child process holds one JDBC connection, so a source with a separate writer identity
// starts a second client.
//
// This file knows only the protocol. Mapping columns to Normal Form's portable types, SQLSTATEs to the common
// error codes and the dialect card belong to the adapter, which builds on this client.
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { delimiter } from "node:path";
import { StringDecoder } from "node:string_decoder";

/** How to start the server. */
export interface MapepireServerConfig {
  /** Path to the server's jar-with-dependencies. */
  jar: string;
  /** Paths to the JDBC driver jars, such as pgjdbc or jt400. */
  drivers?: string[];
  /** Path to the java executable. Default: `java` from the PATH. */
  java?: string;
  /** Extra JVM options, such as `-Xmx256m`. They are visible in the process list, so never put a secret here. */
  jvmArgs?: string[];
}

/** The `connect` request. The password travels only inside this message on the child's standard input. */
export interface MapepireConnectOptions {
  /** A JDBC URL, such as `jdbc:postgresql://127.0.0.1:54329/shop` or `jdbc:as400:myibmi`. */
  url: string;
  /** A driver class to load, only for an old driver that does not register itself. */
  driver?: string;
  user?: string;
  password?: string;
  /** Driver properties, sent as the server's `name=value;name=value` string. */
  props?: Record<string, string | number | boolean>;
  /** Send DECIMAL and NUMERIC as strings that keep their scale, and integers beyond 2^53 - 1 as strings. Default true. */
  exactNumbers?: boolean;
  /** The application name the server reports to the database, where the driver supports one. */
  application?: string;
  /** Ask the driver to make the connection read-only (`Connection.setReadOnly`). A hint: many drivers ignore it. */
  readOnly?: boolean;
}

/**
 * What the driver's `DatabaseMetaData` says about the database, from the server's `dbinfo` request. A fact the
 * driver cannot give is null.
 */
export interface MapepireDbInfo {
  product: string | null;
  productVersion: string | null;
  driver: string | null;
  driverVersion: string | null;
  user: string | null;
  /** `Connection.getSchema()` and `getCatalog()`: where unqualified names resolve. */
  schema: string | null;
  catalog: string | null;
  /** `getIdentifierQuoteString()`; a space means the driver quotes no names. */
  quote: string | null;
  /** How the database stores an unquoted name. */
  unquotedCase: "upper" | "lower" | "mixed" | null;
  /** Whether a table is named within a schema, and within a catalog. */
  schemasInTables: boolean | null;
  catalogsInTables: boolean | null;
  transactions: boolean | null;
  readOnly: boolean | null;
  /** The driver's comma-separated lists of SQL keywords beyond SQL:2003, and of functions. */
  keywords: string | null;
  numericFunctions: string | null;
  stringFunctions: string | null;
  timeFunctions: string | null;
}

export interface MapepireConnectInfo {
  /** The database job (`number/user/name`) on IBM i; null on other engines. */
  job: string | null;
}

/** A result column, as the JDBC driver describes it. */
export interface MapepireColumn {
  name: string;
  label: string;
  /** The driver's own type name, such as `numeric` or `DECIMAL`. */
  type: string;
  /** The `java.sql.Types` code, such as 3 for DECIMAL or -5 for BIGINT. */
  jdbcType: number;
  precision: number;
  scale: number;
  displaySize: number;
  /** `ResultSetMetaData.isNullable`: 0 no nulls, 1 nullable, 2 unknown. Absent when the driver gives none. */
  nullable?: number;
}

/** A statement parameter, as `prepare` describes it. */
export interface MapepireParameter {
  index: number;
  type: string;
  jdbcType: number;
  precision: number;
  scale: number;
  /** The parameter's name, on IBM i only. */
  name?: string;
}

/** One block of a result. Rows are arrays in column order, because two columns can share a name. */
export interface MapepireResult {
  /**
   * The statement's id, which `fetchMore`, `execute` and `closeQuery` take: the id of the `query` or `prepare`
   * that created it. Paging always continues the statement's latest execution.
   */
  id: string;
  /** The id of the request that returned this block, which `cancel` takes while it runs. Equal to `id` for `query`. */
  requestId: string;
  columns: MapepireColumn[];
  rows: unknown[][];
  /** False while more rows wait on the server for `fetchMore`. */
  done: boolean;
  /** False for a statement that returns no result set, such as an UPDATE. */
  hasResults: boolean;
  /** Rows an INSERT, UPDATE or DELETE touched; -1 when the driver does not say. */
  updateCount: number;
  /** Time the server spent on this request, in milliseconds. */
  executionMs: number;
}

export interface MapepirePrepared {
  id: string;
  columns: MapepireColumn[];
  parameters: MapepireParameter[];
}

export interface MapepireQueryOptions {
  /** The request id. Give one to be able to cancel the statement before its reply arrives. Default: a new id. */
  id?: string;
  /** Rows in the first block. Default 100. */
  rows?: number;
  /** Cancel the statement on the server after this long. The server counts whole seconds, so this is rounded up. */
  timeoutMs?: number;
}

export type MapepireCatalogKind =
  | "schemas"
  | "catalogs"
  | "tables"
  | "columns"
  | "primary_keys"
  | "foreign_keys";

/**
 * Arguments of `DatabaseMetaData`. Each is a pattern where JDBC takes one (`%` and `_`), and an absent one
 * matches everything. `primary_keys` and `foreign_keys` need `table`.
 */
export interface MapepireCatalogOptions {
  id?: string;
  catalog?: string;
  schema?: string;
  table?: string;
  column?: string;
  /** For `tables`: table types such as `TABLE` and `VIEW`. */
  types?: string[];
  rows?: number;
}

/** Why a request failed. */
export type MapepireErrorReason =
  /** The server answered without `success: true`. */
  | "request"
  /** The client refused to send the request: a parameter JSON cannot hold, a property it cannot pass, or an id in flight. */
  | "invalid"
  /** The child process exited or could not start. */
  | "exited"
  /** The client was closed before the reply came. */
  | "closed";

/**
 * What the adapter needs of a client: the client over the local server (MapepireClient) and the client over a
 * Mapepire server already running on IBM i (DaemonClient, in daemon.ts) both give it.
 */
export type MapepireSession = Pick<
  MapepireClient,
  | "job"
  | "query"
  | "prepare"
  | "fetchMore"
  | "closeQuery"
  | "cancel"
  | "catalog"
  | "commit"
  | "rollback"
  | "setAutoCommit"
  | "close"
> &
  /** Only the client over nf-jdbc-bridge has it; the Mapepire server on IBM i does not. */
  Partial<Pick<MapepireClient, "dbinfo">>;

/** Every failure this client reports. */
export class MapepireError extends Error {
  override readonly name = "MapepireError";
  readonly reason: MapepireErrorReason;
  /** The id and type of the failed request. */
  readonly requestId?: string;
  readonly requestType?: string;
  /** The SQLSTATE, when the failure was an SQLException. */
  readonly sqlstate?: string;
  /** The driver's vendor error code (`SQLException.getErrorCode`). */
  readonly sqlCode?: number;
  /** The statement stopped because of `cancel`. */
  readonly cancelled: boolean;
  /** The statement stopped because its timeout passed. */
  readonly timedOut: boolean;

  constructor(
    message: string,
    info: {
      reason: MapepireErrorReason;
      requestId?: string;
      requestType?: string;
      sqlstate?: string;
      sqlCode?: number;
      cancelled?: boolean;
      timedOut?: boolean;
    },
  ) {
    super(message);
    this.reason = info.reason;
    if (info.requestId !== undefined) this.requestId = info.requestId;
    if (info.requestType !== undefined) this.requestType = info.requestType;
    if (info.sqlstate !== undefined) this.sqlstate = info.sqlstate;
    if (info.sqlCode !== undefined) this.sqlCode = info.sqlCode;
    this.cancelled = info.cancelled ?? false;
    this.timedOut = info.timedOut ?? false;
  }
}

export type Reply = Record<string, unknown>;
interface Pending {
  type: string;
  resolve(r: Reply): void;
  reject(e: MapepireError): void;
}

const MAIN_CLASS = "com.github.ibm.mapepire.MapepireServer";
const STDERR_LINES = 40;
const EXIT_GRACE_MS = 3000;

// Children still running when Node exits are killed, so a crashed caller leaves no JVM behind.
const live = new Set<ChildProcessWithoutNullStreams>();
let exitHookInstalled = false;
function track(child: ChildProcessWithoutNullStreams) {
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.on("exit", () => {
      for (const c of live) c.kill("SIGKILL");
    });
  }
  live.add(child);
  child.once("exit", () => live.delete(child));
}

/** Start the server and connect it to a database. */
export async function startMapepire(
  server: MapepireServerConfig,
  connect: MapepireConnectOptions,
): Promise<MapepireClient> {
  const classpath = [server.jar, ...(server.drivers ?? [])].join(delimiter);
  const child = spawn(
    server.java ?? "java",
    [...(server.jvmArgs ?? []), "-cp", classpath, MAIN_CLASS, "--single"],
    {
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const client = new MapepireClient(child);
  try {
    await client.connect(connect);
  } catch (e) {
    await client.close();
    throw e;
  }
  return client;
}

export class MapepireClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<string, Pending>();
  private readonly stderrTail: string[] = [];
  private readonly secrets: string[] = [];
  private nextId = 0;
  private exited: MapepireError | undefined;
  private closing: Promise<void> | undefined;
  private connected: MapepireConnectInfo = { job: null };

  /** Wrap a child process that speaks the protocol on its standard input and output. `startMapepire` is the usual way in. */
  constructor(child: ChildProcessWithoutNullStreams) {
    this.child = child;
    track(child);

    readLines(child.stdout, (line) => this.onLine(line));
    // The server writes its log to standard error. It is always read, because a full pipe would block the
    // server, and the last lines are kept to explain an unexpected exit.
    readLines(child.stderr, (line) => this.log(line));

    child.on("error", (e) =>
      this.fail(`the Mapepire server could not start: ${e.message}`),
    );
    child.on("exit", (code, signal) => {
      const how = signal
        ? `was killed by ${signal}`
        : `exited with code ${code}`;
      const tail = this.stderrTail.length
        ? `; its last log lines:\n${this.mask(this.stderrTail.join("\n"))}`
        : "";
      this.fail(`the Mapepire server ${how}${tail}`);
    });
    // Writing to a server that has exited fails with EPIPE; the exit handler reports it.
    child.stdin.on("error", () => {});
  }

  /** The process id of the server. */
  get pid(): number | undefined {
    return this.child.pid;
  }

  /** The database job (`number/user/name`) of the last connect on IBM i; null on other engines and before a connect. */
  get job(): string | null {
    return this.connected.job;
  }

  /** The ids of requests still waiting for a reply. */
  inFlight(): string[] {
    return [...this.pending.keys()];
  }

  /** Open the server's JDBC connection. `startMapepire` calls this; call it again only to reconnect. */
  async connect(o: MapepireConnectOptions): Promise<MapepireConnectInfo> {
    if (o.password) this.secrets.push(o.password);
    const req: Reply = {
      type: "connect",
      url: o.url,
      exact_numbers: o.exactNumbers ?? true,
    };
    if (o.driver !== undefined) req.driver = o.driver;
    if (o.user !== undefined) req.user = o.user;
    if (o.password !== undefined) req.password = o.password;
    if (o.application !== undefined) req.application = o.application;
    if (o.readOnly) req.read_only = true;
    if (o.props) {
      // The server splits the string on ";" and each pair at its first "=", so neither may appear where it would cut.
      const bad = Object.entries(o.props).find(
        ([k, v]) => /[;=]/.test(k) || String(v).includes(";"),
      );
      if (bad)
        throw new MapepireError(
          `the connection property ${bad[0]} cannot be passed: a name may not hold ";" or "=", nor a value ";"`,
          { reason: "invalid", requestType: "connect" },
        );
      req.props = Object.entries(o.props)
        .map(([k, v]) => `${k}=${v}`)
        .join(";");
    }
    const r = await this.send(req);
    this.connected = { job: typeof r.job === "string" ? r.job : null };
    return this.connected;
  }

  /** Run a statement, with parameters if any are given. The first block of rows comes back with the reply. */
  async query(
    sql: string,
    parameters: unknown[] = [],
    o: MapepireQueryOptions = {},
  ): Promise<MapepireResult> {
    const req: Reply = {
      type: parameters.length ? "prepare_sql_execute" : "sql",
      sql,
      rows: o.rows ?? 100,
      terse: true,
    };
    if (parameters.length) req.parameters = parameters.map(param);
    if (o.timeoutMs !== undefined) req.timeout = seconds(o.timeoutMs);
    return result(await this.send(req, o.id));
  }

  /** Prepare a statement without running it, and describe its columns and parameters. */
  async prepare(
    sql: string,
    o: { id?: string } = {},
  ): Promise<MapepirePrepared> {
    const r = await this.send({ type: "prepare_sql", sql }, o.id);
    const meta = (r.metadata ?? {}) as Reply;
    return {
      id: String(r.id),
      columns: columns(meta.columns),
      parameters: parametersOf(meta.parameters),
    };
  }

  /**
   * Run again, with new parameters, a statement that `prepare` prepared, or that `query` ran with parameters.
   * `o.id` is this execution's request id, which `cancel` takes; the result's `id` stays the statement's id.
   */
  async execute(
    id: string,
    parameters: unknown[] = [],
    o: MapepireQueryOptions = {},
  ): Promise<MapepireResult> {
    const req: Reply = {
      type: "execute",
      cont_id: id,
      parameters: parameters.map(param),
      rows: o.rows ?? 100,
      terse: true,
    };
    if (o.timeoutMs !== undefined) req.timeout = seconds(o.timeoutMs);
    const r = await this.send(req, o.id);
    return { ...result(r), id };
  }

  /** The next block of rows of a result that is not done. The server sends no column metadata with it. */
  async fetchMore(id: string, rows = 100): Promise<MapepireResult> {
    const r = await this.send({
      type: "sqlmore",
      cont_id: id,
      rows,
      terse: true,
    });
    return { ...result(r), id };
  }

  /** Close a statement and its result on the server. */
  async closeQuery(id: string): Promise<void> {
    await this.send({ type: "sqlclose", cont_id: id });
  }

  /**
   * Cancel a running statement (`Statement.cancel()` on the server). The statement's own request then fails
   * with `cancelled: true`. A request that has already finished is not an error: `running` is then false.
   */
  async cancel(id: string): Promise<{ running: boolean; executing: boolean }> {
    const r = await this.send({ type: "cancel", cont_id: id });
    return { running: r.running === true, executing: r.executing === true };
  }

  /** Cancel every statement still waiting for its reply. */
  async cancelAll(): Promise<void> {
    const ids = [...this.pending]
      .filter(
        ([, p]) =>
          p.type === "sql" ||
          p.type === "prepare_sql_execute" ||
          p.type === "execute",
      )
      .map(([id]) => id);
    await Promise.all(ids.map((id) => this.cancel(id).catch(() => undefined)));
  }

  /**
   * Read `DatabaseMetaData`. Rows are arrays in the column order the JDBC specification fixes for each call,
   * because drivers differ in the case of the column names (pgjdbc says `table_schem`, jt400 `TABLE_SCHEM`).
   */
  async catalog(
    kind: MapepireCatalogKind,
    o: MapepireCatalogOptions = {},
  ): Promise<MapepireResult> {
    const req: Reply = {
      type: "catalog",
      kind,
      rows: o.rows ?? 1000,
      terse: true,
    };
    for (const k of ["catalog", "schema", "table", "column", "types"] as const)
      if (o[k] !== undefined) req[k] = o[k];
    return result(await this.send(req, o.id));
  }

  /** What the driver's `DatabaseMetaData` says about the database (nf-jdbc-bridge's `dbinfo` request). */
  async dbinfo(): Promise<MapepireDbInfo> {
    const r = await this.send({ type: "dbinfo" });
    const str = (k: string) =>
      typeof r[k] === "string" ? (r[k] as string) : null;
    const bool = (k: string) =>
      typeof r[k] === "boolean" ? (r[k] as boolean) : null;
    const c = str("unquoted_case");
    return {
      product: str("product"),
      productVersion: str("product_version"),
      driver: str("driver"),
      driverVersion: str("driver_version"),
      user: str("user"),
      schema: str("schema"),
      catalog: str("catalog"),
      quote: str("quote"),
      unquotedCase: c === "upper" || c === "lower" || c === "mixed" ? c : null,
      schemasInTables: bool("schemas_in_tables"),
      catalogsInTables: bool("catalogs_in_tables"),
      transactions: bool("transactions"),
      readOnly: bool("read_only"),
      keywords: str("keywords"),
      numericFunctions: str("numeric_functions"),
      stringFunctions: str("string_functions"),
      timeFunctions: str("time_functions"),
    };
  }

  /** Commit the connection's transaction. Wait for the reply of every statement it should include first. */
  async commit(): Promise<{ autocommit: boolean }> {
    const r = await this.send({ type: "commit" });
    return { autocommit: r.autocommit === true };
  }

  /** Roll back the connection's transaction. Wait for the reply of every statement it should include first. */
  async rollback(): Promise<{ autocommit: boolean }> {
    const r = await this.send({ type: "rollback" });
    return { autocommit: r.autocommit === true };
  }

  async setAutoCommit(on: boolean): Promise<{ autocommit: boolean }> {
    const r = await this.send({ type: "setautocommit", autocommit: on });
    return { autocommit: r.autocommit === true };
  }

  /**
   * Stop the server: ask it to exit, then terminate it if it has not exited after a few seconds. Requests still
   * waiting fail with reason `closed`. Calling it again returns the same promise.
   */
  close(): Promise<void> {
    this.closing ??= (async () => {
      // A server that has exited, or never started, has nothing to stop.
      if (
        this.exited ||
        this.child.exitCode !== null ||
        this.child.signalCode !== null
      )
        return;
      // A java that cannot start emits "error" and never "exit".
      const exited = new Promise<void>((res) => {
        this.child.once("exit", () => res());
        this.child.once("error", () => res());
      });
      this.rejectAll(
        new MapepireError("the Mapepire client was closed", {
          reason: "closed",
        }),
      );
      this.write(JSON.stringify({ id: this.newId(), type: "exit" }));
      this.child.stdin.end();
      if (await within(exited, EXIT_GRACE_MS)) return;
      this.child.kill("SIGTERM");
      if (await within(exited, EXIT_GRACE_MS)) return;
      this.child.kill("SIGKILL");
      await exited;
    })();
    return this.closing;
  }

  private newId(): string {
    return `nf${++this.nextId}`;
  }

  private send(req: Reply, id?: string): Promise<Reply> {
    const rid = id ?? this.newId();
    const type = String(req.type);
    if (this.exited) return Promise.reject(this.exited);
    if (this.closing)
      return Promise.reject(
        new MapepireError("the Mapepire client is closed", {
          reason: "closed",
          requestId: rid,
          requestType: type,
        }),
      );
    if (this.pending.has(rid))
      return Promise.reject(
        new MapepireError(`request id ${rid} is already in flight`, {
          reason: "invalid",
          requestId: rid,
          requestType: type,
        }),
      );
    let line: string;
    try {
      line = JSON.stringify({ id: rid, ...req });
    } catch (e) {
      // A bigint inside an array or object, or a circular value, has no JSON form.
      return Promise.reject(
        new MapepireError(
          `the ${type} request cannot be sent as JSON: ${(e as Error).message}`,
          { reason: "invalid", requestId: rid, requestType: type },
        ),
      );
    }
    return new Promise<Reply>((resolve, reject) => {
      this.pending.set(rid, { type, resolve, reject });
      this.write(line);
    });
  }

  private write(line: string) {
    if (this.child.stdin.writable) this.child.stdin.write(`${line}\n`);
  }

  private log(line: string) {
    if (!line.trim()) return;
    this.stderrTail.push(line);
    if (this.stderrTail.length > STDERR_LINES) this.stderrTail.shift();
  }

  private onLine(line: string) {
    let reply: Reply;
    try {
      reply = JSON.parse(line) as Reply;
    } catch {
      // Not protocol output. Keep it with the log, where an unexpected exit reports it.
      this.log(`(stdout) ${line}`);
      return;
    }
    const id = String(reply.id);
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    // Only an explicit success counts: a reply without the field means the request did not complete.
    if (reply.success !== true) {
      p.reject(
        new MapepireError(
          this.mask(
            String(
              reply.error ??
                "the server's reply did not say the request succeeded",
            ),
          ),
          {
            reason: "request",
            requestId: id,
            requestType: p.type,
            ...(typeof reply.sql_state === "string"
              ? { sqlstate: reply.sql_state }
              : {}),
            ...(typeof reply.sql_rc === "number"
              ? { sqlCode: reply.sql_rc }
              : {}),
            cancelled: reply.cancelled === true,
            timedOut: reply.timed_out === true,
          },
        ),
      );
    } else {
      p.resolve(reply);
    }
  }

  private fail(message: string) {
    if (this.exited) return;
    this.exited = new MapepireError(message, {
      reason: this.closing ? "closed" : "exited",
    });
    this.rejectAll(this.exited);
  }

  private rejectAll(e: MapepireError) {
    const all = [...this.pending];
    this.pending.clear();
    for (const [id, p] of all) {
      p.reject(
        new MapepireError(e.message, {
          reason: e.reason,
          requestId: id,
          requestType: p.type,
        }),
      );
    }
  }

  private mask(text: string): string {
    let out = text;
    for (const s of this.secrets) out = out.split(s).join("***");
    return out;
  }
}

/**
 * Call `onLine` with each line of a stream, decoded as UTF-8 across chunk boundaries. Only each new chunk is
 * searched for a line end, and a line's chunks are joined once, so a long line costs time linear in its length.
 */
function readLines(
  stream: NodeJS.ReadableStream,
  onLine: (line: string) => void,
) {
  const decoder = new StringDecoder("utf8");
  const parts: string[] = [];
  stream.on("data", (chunk: Buffer) => {
    const text = decoder.write(chunk);
    let start = 0;
    for (
      let nl = text.indexOf("\n", start);
      nl >= 0;
      nl = text.indexOf("\n", start)
    ) {
      parts.push(text.slice(start, nl));
      const line = parts.join("").trim();
      parts.length = 0;
      start = nl + 1;
      if (line) onLine(line);
    }
    if (start < text.length) parts.push(text.slice(start));
  });
}

/** JSON has no bigint, so a bigint parameter travels as its decimal string. */
export function param(v: unknown): unknown {
  return typeof v === "bigint" ? v.toString() : v;
}

/** The server's timeout is in whole seconds and 0 means none, so a timeout is rounded up to at least one second. */
function seconds(ms: number): number {
  return Math.max(1, Math.ceil(ms / 1000));
}

async function within(p: Promise<void>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((res) => {
    timer = setTimeout(() => res(false), ms);
  });
  try {
    return await Promise.race([p.then(() => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function num(v: unknown, fallback = 0): number {
  return typeof v === "number" ? v : fallback;
}

export function columns(raw: unknown): MapepireColumn[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((c: Reply) => {
    const col: MapepireColumn = {
      name: String(c.name),
      label: String(c.label ?? c.name),
      type: String(c.type),
      jdbcType: num(c.jdbc_type, 1111),
      precision: num(c.precision),
      scale: num(c.scale),
      displaySize: num(c.display_size),
    };
    if (typeof c.nullable === "number") col.nullable = c.nullable;
    return col;
  });
}

export function parametersOf(raw: unknown): MapepireParameter[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((p: Reply) => {
    const out: MapepireParameter = {
      index: num(p.index),
      type: String(p.type),
      jdbcType: num(p.jdbc_type, 1111),
      precision: num(p.precision),
      scale: num(p.scale),
    };
    if (typeof p.name === "string") out.name = p.name;
    return out;
  });
}

export function result(r: Reply): MapepireResult {
  const meta = (r.metadata ?? {}) as Reply;
  return {
    id: String(r.id),
    requestId: String(r.id),
    columns: columns(meta.columns),
    rows: Array.isArray(r.data) ? (r.data as unknown[][]) : [],
    done: r.is_done !== false,
    hasResults: r.has_results !== false,
    updateCount: num(r.update_count, -1),
    executionMs: num(r.execution_time),
  };
}
