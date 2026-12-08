// A client for a Mapepire server already running on IBM i, the standard server of github.com/Mapepire-IBMi,
// reached over a WebSocket through mapepire-js. It gives the adapter what the client over the local server
// (client.ts) gives it, so the adapter, its guard and its read path are the same with either.
//
// The standard server lacks the messages that normalform-dev/nf-jdbc-bridge adds, so this client builds each
// from what the standard server has (checked against Mapepire 2.3.2 on 6 December 2026):
//
// - Catalog: the SYSIBM catalog procedures (SQLTABLES, SQLCOLUMNS, SQLPRIMARYKEYS, SQLFOREIGNKEYS) with
//   DATATYPE='JDBC', which return the column layout of DatabaseMetaData, the layout the fork's catalog sends.
// - Rollback: the CL command ROLLBACK through QSYS2.QCMDEXC, because jt400's access=read call refuses the SQL
//   statement ROLLBACK. It ends the unit of work of the connection's commitment definition (*DFTACTGRP).
//   Autocommit is off from the connect, through the property "auto commit".
// - Cancel: QSYS2.CANCEL_SQL on a second connection, because closing the WebSocket leaves the statement
//   running on IBM i. The profile needs *JOBCTL, or must own the job, for the cancel to work.
// - Column types: the server sends only the driver's type name, so the JDBC type code comes from that name.
//   Its reply to prepare_sql leaves out precision and scale, so describe() gives a decimal column no scale.
//
// The standard server sends DECIMAL, NUMERIC and BIGINT values as strings, so they arrive exact.
import mapepire from "@ibm/mapepire-js";
import {
  columns,
  type MapepireCatalogKind,
  type MapepireCatalogOptions,
  type MapepireConnectOptions,
  MapepireError,
  type MapepirePrepared,
  type MapepireQueryOptions,
  type MapepireResult,
  param,
  parametersOf,
  type Reply,
  result,
} from "./client.js";

/** Where the Mapepire server runs. */
export interface DaemonServer {
  host: string;
  /** Default 8076. */
  port: number;
  /** A PEM certificate to trust besides the system's, for a server whose certificate a public CA did not sign. */
  ca?: string;
}

/** One WebSocket connection: a request out, its reply back. */
export interface DaemonChannel {
  send(request: Reply): Promise<Reply>;
  close(): Promise<void>;
}

/** Opens one connection and returns it with its database job. Tests replace it. */
export type DaemonOpen = (
  connect: MapepireConnectOptions,
) => Promise<{ channel: DaemonChannel; job: string | null }>;

// The catalog procedures take their options as one string; DATATYPE='JDBC' gives java.sql.Types codes.
const CATALOG_OPTIONS = "DATATYPE='JDBC';DYNAMIC=0;REPORTPUBLICPRIVILEGES=0;";

/** Open a connection to the server through mapepire-js. */
export function openDaemon(server: DaemonServer): DaemonOpen {
  return async (connect) => {
    const job = new mapepire.SQLJob(
      (connect.props ?? {}) as ConstructorParameters<typeof mapepire.SQLJob>[0],
    );
    const info = await job.connect(
      {
        host: server.host,
        port: server.port,
        ...(connect.user !== undefined ? { user: connect.user } : {}),
        ...(connect.password !== undefined
          ? { password: connect.password }
          : {}),
        ...(server.ca ? { ca: server.ca } : {}),
        rejectUnauthorized: true,
      },
      connect.application,
    );
    return {
      job: typeof info.job === "string" ? info.job : null,
      channel: {
        // mapepire-js neither rejects nor settles a request sent on a socket that has closed, and rejects a
        // promise nobody holds instead, so a closed socket is checked first.
        send: (request) =>
          job.getTransport().isConnected()
            ? job.send<Reply>(request as { id: string; type: string })
            : Promise.reject(
                new Error("the WebSocket to the Mapepire server is closed"),
              ),
        close: () => job.close(),
      },
    };
  };
}

/** Connect to the server; the connect properties turn autocommit off. */
export async function startDaemon(
  open: DaemonOpen,
  connect: MapepireConnectOptions,
): Promise<DaemonClient> {
  const secrets = connect.password ? [connect.password] : [];
  const props = { ...connect.props, "auto commit": false };
  const options = { ...connect, props };
  let main: Awaited<ReturnType<DaemonOpen>>;
  try {
    main = await open(options);
  } catch (e) {
    throw new MapepireError(
      mask(
        `the connection to the Mapepire server failed: ${e instanceof Error ? e.message : String(e)}`,
        secrets,
      ),
      { reason: "exited", requestType: "connect" },
    );
  }
  const client = new DaemonClient(main.channel, main.job, secrets, async () => {
    const side = await open({
      ...options,
      application: `${connect.application ?? "normalform"}-cancel`,
    });
    return side.channel;
  });
  // Every statement is followed by a rollback, so a profile that cannot run it fails here, at sign-on, rather
  // than after each statement.
  try {
    await client.rollback();
  } catch (e) {
    await client.close();
    throw new MapepireError(
      `the profile cannot roll back, which nf does after each statement with the CL command ROLLBACK through QSYS2.QCMDEXC: ${e instanceof Error ? e.message : String(e)}`,
      { reason: "exited", requestType: "connect" },
    );
  }
  return client;
}

// A cancel that QSYS2.CANCEL_SQL accepted does not always stop the statement at once, so it is sent again while
// the statement still runs, this many times in all, this far apart.
const CANCEL_TRIES = 5;
const CANCEL_RETRY_MS = 2000;

export class DaemonClient {
  private n = 0;
  private closed = false;
  private readonly pending = new Map<
    string,
    { type: string; reject(e: MapepireError): void }
  >();
  private readonly cancelled = new Set<string>();
  private side: Promise<DaemonChannel> | undefined;
  /**
   * Cancels still being sent, by request id, so a second cancel of the same request joins the first, and close
   * waits for them before it closes the second connection.
   */
  private readonly cancelling = new Map<
    string,
    Promise<{ running: boolean; executing: boolean }>
  >();
  /** For each open statement, the recodings of its columns, because its later blocks carry no column metadata. */
  private readonly recode = new Map<string, Recode[]>();

  constructor(
    private readonly channel: DaemonChannel,
    private readonly jobName: string | null,
    private readonly secrets: string[],
    private readonly openSide: () => Promise<DaemonChannel>,
  ) {}

  /** The database job (`number/user/name`) the connection runs in. */
  get job(): string | null {
    return this.jobName;
  }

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
    // The standard server has no statement timeout; the adapter's deadline cancels the statement instead.
    return this.rows(result(typed(await this.send(req, o.id))));
  }

  async prepare(
    sql: string,
    o: { id?: string } = {},
  ): Promise<MapepirePrepared> {
    const r = typed(await this.send({ type: "prepare_sql", sql }, o.id));
    const meta = (r.metadata ?? {}) as Reply;
    return {
      id: String(r.id),
      columns: columns(meta.columns),
      parameters: parametersOf(meta.parameters),
    };
  }

  async fetchMore(id: string, rows = 100): Promise<MapepireResult> {
    const r = await this.send({
      type: "sqlmore",
      cont_id: id,
      rows,
      terse: true,
    });
    return this.rows({ ...result(typed(r)), id });
  }

  async closeQuery(id: string): Promise<void> {
    this.recode.delete(id);
    await this.send({ type: "sqlclose", cont_id: id });
  }

  /**
   * Recode the values the standard server sends otherwise than the fork: a binary value comes as hex and leaves as
   * base64, and a DECFLOAT value comes as a JSON number and leaves as its decimal string. A block from fetchMore
   * uses the recodings its statement's first block found, because it carries no column metadata.
   */
  private rows(r: MapepireResult): MapepireResult {
    const at: Recode[] = r.columns.length
      ? r.columns.flatMap((c, i): Recode[] =>
          BINARY.has(c.jdbcType)
            ? [[i, hexToBase64]]
            : c.type.trim().toUpperCase() === "DECFLOAT"
              ? [[i, String]]
              : [],
        )
      : (this.recode.get(r.id) ?? []);
    if (r.columns.length && at.length && !r.done) this.recode.set(r.id, at);
    else if (r.done) this.recode.delete(r.id);
    for (const row of r.rows)
      for (const [i, f] of at)
        if (row[i] !== null && row[i] !== undefined) row[i] = f(row[i]);
    return r;
  }

  /**
   * Cancel the statement that the request `id` runs, with QSYS2.CANCEL_SQL on a second connection. The
   * connection runs one statement at a time, so the job's running statement is that request's. QSYS2.CANCEL_SQL
   * stops whatever the job runs, so each attempt goes only while that request still waits for its reply.
   */
  async cancel(id: string): Promise<{ running: boolean; executing: boolean }> {
    if (!this.pending.has(id) || !this.jobName)
      return { running: false, executing: false };
    const sending = this.cancelling.get(id);
    if (sending) return sending;
    this.cancelled.add(id);
    const attempt = this.cancelUntilDone(id, this.jobName).finally(() =>
      this.cancelling.delete(id),
    );
    this.cancelling.set(id, attempt);
    return attempt;
  }

  private async cancelUntilDone(
    id: string,
    job: string,
  ): Promise<{ running: boolean; executing: boolean }> {
    this.side ??= this.openSide();
    const side = await this.side;
    for (let i = 0; i < CANCEL_TRIES && this.pending.has(id); i++) {
      if (i > 0 && (await this.settles(id, CANCEL_RETRY_MS))) break;
      const r = await side.send({
        id: this.newId(),
        type: "prepare_sql_execute",
        sql: "CALL QSYS2.CANCEL_SQL(?)",
        parameters: [job],
        rows: 1,
      });
      if (r.success !== true)
        throw new MapepireError(
          this.mask(`the statement could not be cancelled: ${String(r.error)}`),
          {
            reason: "request",
            requestId: id,
            requestType: "cancel",
            ...(typeof r.sql_state === "string"
              ? { sqlstate: r.sql_state }
              : {}),
          },
        );
    }
    return { running: true, executing: true };
  }

  /** Whether the request `id` gets its reply within `ms`. */
  private async settles(id: string, ms: number): Promise<boolean> {
    for (let waited = 0; waited < ms; waited += 100) {
      if (!this.pending.has(id)) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return !this.pending.has(id);
  }

  /** Read the catalog through the SYSIBM catalog procedures, in the column layout of DatabaseMetaData. */
  async catalog(
    kind: MapepireCatalogKind,
    o: MapepireCatalogOptions = {},
  ): Promise<MapepireResult> {
    const q = (sql: string, params: unknown[]) =>
      this.query(sql, params, {
        rows: o.rows ?? 1000,
        ...(o.id !== undefined ? { id: o.id } : {}),
      });
    const schema = o.schema ?? "%";
    switch (kind) {
      case "catalogs":
        // Db2 for i names a table within a schema, so the adapter never asks this server for catalogs.
        throw new MapepireError(
          "the Mapepire server on IBM i does not list catalogs",
          {
            reason: "invalid",
            requestType: "catalog",
          },
        );
      case "schemas":
        return q("SELECT SCHEMA_NAME FROM QSYS2.SYSSCHEMAS ORDER BY 1", []);
      case "tables":
        return q("CALL SYSIBM.SQLTABLES(NULL, ?, ?, ?, ?)", [
          schema,
          o.table ?? "%",
          (o.types ?? ["TABLE", "VIEW"]).join(","),
          CATALOG_OPTIONS,
        ]);
      case "columns":
        return q("CALL SYSIBM.SQLCOLUMNS(NULL, ?, ?, ?, ?)", [
          schema,
          o.table ?? "%",
          o.column ?? "%",
          CATALOG_OPTIONS,
        ]);
      case "primary_keys":
        return q("CALL SYSIBM.SQLPRIMARYKEYS(NULL, ?, ?, ?)", [
          schema,
          o.table ?? "",
          CATALOG_OPTIONS,
        ]);
      case "foreign_keys":
        // The keys the table holds, as DatabaseMetaData.getImportedKeys gives them; without IMPORTEDKEY=1 the
        // procedure returns no rows for a foreign key table alone.
        return q(
          "CALL SYSIBM.SQLFOREIGNKEYS(NULL, NULL, NULL, NULL, ?, ?, ?)",
          [schema, o.table ?? "", `${CATALOG_OPTIONS}IMPORTEDKEY=1;`],
        );
    }
  }

  /** A Db2 for i source has no writer, so nothing commits. */
  async commit(): Promise<{ autocommit: boolean }> {
    throw new MapepireError(
      "a Mapepire server on IBM i is read through a reader only, which never commits",
      { reason: "invalid", requestType: "commit" },
    );
  }

  /** Roll back with the CL command ROLLBACK, which jt400's access=read call allows through QSYS2.QCMDEXC. */
  async rollback(): Promise<{ autocommit: boolean }> {
    await this.send({
      type: "sql",
      sql: "CALL QSYS2.QCMDEXC('ROLLBACK')",
      rows: 1,
    });
    return { autocommit: false };
  }

  /** Autocommit is off from the connect, and stays off. */
  async setAutoCommit(on: boolean): Promise<{ autocommit: boolean }> {
    if (on)
      throw new MapepireError(
        "a Mapepire server on IBM i is read with autocommit off",
        { reason: "invalid", requestType: "setautocommit" },
      );
    return { autocommit: false };
  }

  /** Close both connections. Requests still waiting fail with reason `closed`. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    // A cancel in flight still needs the second connection, and the statement it is for still needs the first.
    await Promise.allSettled([...this.cancelling.values()]);
    this.recode.clear();
    const all = [...this.pending];
    this.pending.clear();
    for (const [id, p] of all)
      p.reject(
        new MapepireError("the Mapepire client was closed", {
          reason: "closed",
          requestId: id,
          requestType: p.type,
        }),
      );
    const side = this.side;
    await Promise.all([
      this.channel.close().catch(() => {}),
      side?.then((s) => s.close()).catch(() => {}),
    ]);
  }

  private newId(): string {
    return `d${++this.n}`;
  }

  private send(req: Reply, id = this.newId()): Promise<Reply> {
    const type = String(req.type);
    if (this.closed)
      return Promise.reject(
        new MapepireError("the Mapepire client was closed", {
          reason: "closed",
          requestId: id,
          requestType: type,
        }),
      );
    if (this.pending.has(id))
      return Promise.reject(
        new MapepireError(`the request id ${id} is already in flight`, {
          reason: "invalid",
          requestId: id,
          requestType: type,
        }),
      );
    return new Promise<Reply>((resolve, reject) => {
      this.pending.set(id, { type, reject });
      const done = () => {
        const mine = this.pending.delete(id);
        const cancelled = this.cancelled.delete(id);
        return { mine, cancelled };
      };
      this.channel.send({ ...req, id }).then(
        (r) => {
          const { mine, cancelled } = done();
          if (!mine) return;
          if (r.success === true) return resolve(r);
          reject(
            new MapepireError(this.mask(String(r.error ?? "request failed")), {
              reason: "request",
              requestId: id,
              requestType: type,
              ...(typeof r.sql_state === "string"
                ? { sqlstate: r.sql_state }
                : {}),
              ...(typeof r.sql_rc === "number" ? { sqlCode: r.sql_rc } : {}),
              cancelled,
            }),
          );
        },
        (e: unknown) => {
          if (!done().mine) return;
          reject(
            new MapepireError(
              this.mask(
                `the connection to the Mapepire server failed: ${e instanceof Error ? e.message : String(e)}`,
              ),
              { reason: "exited", requestId: id, requestType: type },
            ),
          );
        },
      );
    });
  }

  private mask(text: string): string {
    return mask(text, this.secrets);
  }
}

function mask(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) out = out.split(s).join("***");
  return out;
}

/** A reply whose columns and parameters carry the JDBC type code the standard server leaves out. */
function typed(r: Reply): Reply {
  const meta = r.metadata as Reply | undefined;
  if (!meta) return r;
  const withCode = (list: unknown) =>
    Array.isArray(list)
      ? list.map((c: Reply) =>
          typeof c.jdbc_type === "number"
            ? c
            : { ...c, jdbc_type: jdbcType(String(c.type)) },
        )
      : list;
  return {
    ...r,
    metadata: {
      ...meta,
      columns: withCode(meta.columns),
      parameters: withCode(meta.parameters),
    },
  };
}

/** A column's position and how its values are recoded. */
type Recode = [number, (v: unknown) => unknown];

const hexToBase64 = (v: unknown) =>
  Buffer.from(String(v), "hex").toString("base64");

// BINARY, VARBINARY, LONGVARBINARY and BLOB.
const BINARY = new Set([-2, -3, -4, 2004]);

/** The `java.sql.Types` code of a Db2 for i type name as jt400 reports it, such as DECIMAL or CHAR () FOR BIT DATA. */
export function jdbcType(name: string): number {
  const t = name.trim().toUpperCase();
  if (t.endsWith("FOR BIT DATA")) return t.startsWith("VAR") ? -3 : -2;
  return TYPE_CODES[t] ?? 1111;
}

const TYPE_CODES: Record<string, number> = {
  SMALLINT: 5,
  INTEGER: 4,
  BIGINT: -5,
  DECIMAL: 3,
  NUMERIC: 2,
  // jt400 reports DECFLOAT as OTHER, so a column has the same type through either server.
  DECFLOAT: 1111,
  REAL: 7,
  FLOAT: 8,
  DOUBLE: 8,
  CHAR: 1,
  VARCHAR: 12,
  GRAPHIC: 1,
  VARGRAPHIC: 12,
  NCHAR: -15,
  NVARCHAR: -9,
  CLOB: 2005,
  DBCLOB: 2005,
  NCLOB: 2011,
  BINARY: -2,
  VARBINARY: -3,
  BLOB: 2004,
  DATE: 91,
  TIME: 92,
  TIMESTAMP: 93,
  BOOLEAN: 16,
  ROWID: -8,
  XML: 2009,
};
