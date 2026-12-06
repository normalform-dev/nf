// The client over a Mapepire server already running on IBM i (daemon.ts), against a fake channel that answers as
// the standard server does, and the server field of a mapepire source in nf.yaml. Runs with npm test.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Reply } from "../../src/adapters/mapepire/client.js";
import {
  type DaemonChannel,
  type DaemonOpen,
  jdbcType,
  startDaemon,
} from "../../src/adapters/mapepire/daemon.js";
import { connectMapepire } from "../../src/adapters/mapepire/index.js";
import { loadConfig, resolveSource } from "../../src/cli/config.js";

const JOB = "123456/QUSER/QZDASOINIT";

/**
 * A channel that records each request and answers with `answer`. It answers the rollback the client sends after
 * each statement, and once at sign-on, itself.
 */
function fake(answer: (req: Reply) => Reply | Promise<Reply>) {
  const sent: Reply[] = [];
  const channel: DaemonChannel = {
    async send(req) {
      sent.push(req);
      if (req.sql === ROLLBACK) return { id: req.id, success: true };
      return { id: req.id, success: true, ...(await answer(req)) };
    },
    async close() {},
  };
  return { sent, channel };
}

const ROLLBACK = "CALL QSYS2.QCMDEXC('ROLLBACK')";

/** An opener that returns the main channel first and the side channel after. */
function opener(main: DaemonChannel, side?: DaemonChannel) {
  const connects: Reply[] = [];
  const open: DaemonOpen = async (c) => {
    connects.push(c as unknown as Reply);
    return { channel: connects.length === 1 ? main : side!, job: JOB };
  };
  return { open, connects };
}

const connect = { url: "", user: "NFREADER", password: "s3cret" };

describe("the client over a Mapepire server on IBM i", () => {
  it("connects with autocommit off", async () => {
    const { channel } = fake(() => ({}));
    const { open, connects } = opener(channel);
    const c = await startDaemon(open, {
      ...connect,
      props: { access: "read call" },
    });
    expect(c.job).toBe(JOB);
    expect(connects[0]).toMatchObject({
      props: { access: "read call", "auto commit": false },
    });
  });

  it("keeps the password out of a failed connect", async () => {
    const open: DaemonOpen = async () => {
      throw new Error("rejected s3cret for NFREADER");
    };
    await expect(startDaemon(open, connect)).rejects.toMatchObject({
      reason: "exited",
      message: expect.not.stringContaining("s3cret"),
    });
  });

  it("gives each column the JDBC type code of its type name", async () => {
    const { channel } = fake(() => ({
      metadata: {
        columns: [
          { name: "A", label: "A", type: "DECIMAL", precision: 31, scale: 2 },
          { name: "B", label: "B", type: "CHAR () FOR BIT DATA" },
          { name: "C", label: "C", type: "NVARCHAR" },
        ],
      },
      data: [["10.10", "0A0B", "x"]],
      is_done: true,
    }));
    const c = await startDaemon(opener(channel).open, connect);
    const r = await c.query("SELECT ...");
    expect(r.columns.map((col) => col.jdbcType)).toEqual([3, -2, -9]);
    // A binary value arrives as hex and leaves as base64, as the fork sends it.
    expect(r.rows).toEqual([["10.10", "Cgs=", "x"]]);
  });

  it("recodes binary values in later blocks, which carry no column metadata", async () => {
    let block = 0;
    const { channel } = fake((req) =>
      req.type === "sqlmore"
        ? { data: [["FF"]], is_done: true }
        : block++ === 0
          ? {
              metadata: { columns: [{ name: "B", type: "VARBINARY" }] },
              data: [["0A0B"]],
              is_done: false,
            }
          : {},
    );
    const c = await startDaemon(opener(channel).open, connect);
    const first = await c.query("SELECT b FROM t", [], { id: "q1" });
    expect(first.rows).toEqual([["Cgs="]]);
    const more = await c.fetchMore("q1");
    expect(more.rows).toEqual([["/w=="]]);
  });

  it("maps type names the server reports", () => {
    expect(
      [
        "INTEGER",
        "bigint",
        "VARCHAR () FOR BIT DATA",
        "TIMESTAMP",
        "DATALINK",
      ].map(jdbcType),
    ).toEqual([4, -5, -3, 93, 1111]);
  });

  it("reads the catalog through the SYSIBM catalog procedures", async () => {
    const { channel, sent } = fake(() => ({ data: [], is_done: true }));
    const c = await startDaemon(opener(channel).open, connect);
    await c.catalog("tables", { schema: "SAMPLE" });
    await c.catalog("columns", { schema: "SAMPLE", table: "EMPLOYEE" });
    await c.catalog("primary_keys", { schema: "SAMPLE", table: "EMPLOYEE" });
    await c.catalog("foreign_keys", { schema: "SAMPLE", table: "EMPLOYEE" });
    await c.catalog("schemas");
    // The first request is the rollback at sign-on.
    expect(sent.slice(1).map((r) => r.sql)).toEqual([
      "CALL SYSIBM.SQLTABLES(NULL, ?, ?, ?, ?)",
      "CALL SYSIBM.SQLCOLUMNS(NULL, ?, ?, ?, ?)",
      "CALL SYSIBM.SQLPRIMARYKEYS(NULL, ?, ?, ?)",
      "CALL SYSIBM.SQLFOREIGNKEYS(NULL, NULL, NULL, NULL, ?, ?, ?)",
      "SELECT SCHEMA_NAME FROM QSYS2.SYSSCHEMAS ORDER BY 1",
    ]);
    const params = sent.slice(1).map((r) => r.parameters as unknown[]);
    expect(params[0]!.slice(0, 3)).toEqual(["SAMPLE", "%", "TABLE,VIEW"]);
    expect(params[0]![3]).toContain("DATATYPE='JDBC'");
    // Without IMPORTEDKEY=1 the procedure returns no keys for a foreign key table alone.
    expect(params[3]!.slice(0, 2)).toEqual(["SAMPLE", "EMPLOYEE"]);
    expect(params[3]![2]).toContain("IMPORTEDKEY=1");
  });

  it("rolls back with the CL command, and never commits or turns autocommit on", async () => {
    const { channel, sent } = fake(() => ({}));
    const c = await startDaemon(opener(channel).open, connect);
    await c.rollback();
    expect(sent.at(-1)).toMatchObject({
      type: "sql",
      sql: "CALL QSYS2.QCMDEXC('ROLLBACK')",
    });
    await expect(c.setAutoCommit(false)).resolves.toEqual({
      autocommit: false,
    });
    await expect(c.setAutoCommit(true)).rejects.toMatchObject({
      reason: "invalid",
    });
    await expect(c.commit()).rejects.toMatchObject({ reason: "invalid" });
  });

  it("cancels a running statement with QSYS2.CANCEL_SQL on a second connection", async () => {
    let finish!: (r: Reply) => void;
    const { channel } = fake(
      () =>
        new Promise<Reply>((res) => {
          finish = res;
        }),
    );
    const side = fake(() => ({}));
    const { open, connects } = opener(channel, side.channel);
    const c = await startDaemon(open, connect);
    const running = c.query("SELECT slow", [], { id: "q1" });
    await new Promise((r) => setImmediate(r));
    const cancelling = c.cancel("q1");
    // A second cancel of the same request joins the first instead of sending its own.
    const again = c.cancel("q1");
    while (side.sent.length === 0) await new Promise((r) => setImmediate(r));
    expect(side.sent[0]).toMatchObject({
      sql: "CALL QSYS2.CANCEL_SQL(?)",
      parameters: [JOB],
    });
    expect(connects).toHaveLength(2);
    const ended = expect(running).rejects.toMatchObject({
      reason: "request",
      cancelled: true,
      sqlstate: "57014",
    });
    finish({
      success: false,
      error: "[SQL0952] Processing of the SQL statement ended.",
      sql_state: "57014",
      sql_rc: -952,
    });
    await expect(cancelling).resolves.toEqual({
      running: true,
      executing: true,
    });
    await expect(again).resolves.toEqual({ running: true, executing: true });
    expect(side.sent).toHaveLength(1);
    await ended;
    // A request that has finished needs no cancel.
    await expect(c.cancel("q1")).resolves.toEqual({
      running: false,
      executing: false,
    });
  });

  it("fails a request without the password, and fails waiting requests when closed", async () => {
    let n = 0;
    const { channel } = fake(() =>
      n++ === 0
        ? { success: false, error: "bad s3cret here", sql_state: "42000" }
        : new Promise<Reply>(() => {}),
    );
    const c = await startDaemon(opener(channel).open, connect);
    await expect(c.query("SELECT 1")).rejects.toMatchObject({
      reason: "request",
      sqlstate: "42000",
      message: "bad *** here",
    });
    const waiting = c.query("SELECT 2");
    await c.close();
    await expect(waiting).rejects.toMatchObject({ reason: "closed" });
    await expect(c.query("SELECT 3")).rejects.toMatchObject({
      reason: "closed",
    });
  });

  it("fails at sign-on when the profile cannot run the rollback", async () => {
    const channel: DaemonChannel = {
      async send(req) {
        return {
          id: req.id,
          success: false,
          error: "[SQL0551] Not authorized to QCMDEXC.",
          sql_state: "42501",
        };
      },
      async close() {},
    };
    await expect(
      startDaemon(opener(channel).open, connect),
    ).rejects.toMatchObject({
      reason: "exited",
      message: expect.stringContaining("the profile cannot roll back"),
    });
  });

  it("sends the cancel again while the statement still runs, and close waits for it", async () => {
    let finish!: (r: Reply) => void;
    const { channel } = fake(
      () =>
        new Promise<Reply>((res) => {
          finish = res;
        }),
    );
    const side = fake(() => {
      // The statement ends only after the second cancel, as one did on IBM i.
      if (side.sent.length === 2)
        setTimeout(
          () =>
            finish({
              success: false,
              error: "[SQL0952] Processing of the SQL statement ended.",
              sql_state: "57014",
            }),
          10,
        );
      return {};
    });
    const c = await startDaemon(opener(channel, side.channel).open, connect);
    const running = c.query("SELECT slow", [], { id: "q1" });
    running.catch(() => {});
    await new Promise((r) => setImmediate(r));
    const cancelling = c.cancel("q1");
    await c.close();
    expect(side.sent.map((r) => r.sql)).toEqual([
      "CALL QSYS2.CANCEL_SQL(?)",
      "CALL QSYS2.CANCEL_SQL(?)",
    ]);
    await expect(cancelling).resolves.toEqual({
      running: true,
      executing: true,
    });
    await expect(running).rejects.toMatchObject({ cancelled: true });
  });
});

describe("the server field of a mapepire source", () => {
  const tmp = mkdtempSync(join(tmpdir(), "nf-daemon-"));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  let n = 0;
  const write = (body: string) => {
    const file = join(tmp, `nf${++n}.yaml`);
    writeFileSync(
      file,
      `sources:\n  ibmi:\n    type: mapepire\n    host: h\n    user: u\n    password: p\n${body}`,
    );
    return file;
  };

  it("takes a port and a ca relative to nf.yaml, and a port from a variable", () => {
    process.env.NF_TEST_DAEMON_PORT = "9471";
    const s = resolveSource(
      loadConfig(
        write(
          "    engine: db2i\n    server:\n      port: ${NF_TEST_DAEMON_PORT}\n      ca: certs/ibmi.pem\n",
        ),
      ),
      "ibmi",
    );
    expect(s.server).toEqual({ port: 9471, ca: join(tmp, "certs/ibmi.pem") });
    delete process.env.NF_TEST_DAEMON_PORT;
  });

  it("is refused on a postgresql engine, and with an unknown field", () => {
    expect(() =>
      loadConfig(
        write("    engine: postgresql\n    server:\n      port: 8076\n"),
      ),
    ).toThrow(/only a mapepire source with engine db2i takes it/);
    expect(() =>
      loadConfig(write("    engine: db2i\n    server:\n      prot: 8076\n")),
    ).toThrow(/prot is not a field of server/);
  });

  it("refuses the fields of nf's own server, before connecting", async () => {
    for (const field of [{ jar: "x.jar" }, { port: 8471 }])
      await expect(
        connectMapepire({
          name: "ibmi",
          engine: "db2i",
          host: "h",
          server: {},
          ...field,
        }),
      ).rejects.toMatchObject({
        code: "BAD_CONFIG",
        message: expect.stringContaining("nf starts no server of its own"),
      });
    await expect(
      connectMapepire({
        name: "ibmi",
        engine: "db2i",
        host: "h",
        server: { ca: join(tmp, "missing.pem") },
      }),
    ).rejects.toMatchObject({
      code: "BAD_CONFIG",
      message: expect.stringContaining("cannot be read"),
    });
  });
});
