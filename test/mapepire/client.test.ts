// The client's handling of the protocol, against fake-server.mjs, so it needs neither Java nor a database:
// requests on the wire, replies out of order, lines cut across chunks, failures, a crash and closing.
//   npx vitest run test/mapepire/client.test.ts
import { spawn } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import {
  MapepireClient,
  MapepireError,
} from "../../src/adapters/mapepire/client.js";

const fake = new URL("./fake-server.mjs", import.meta.url).pathname;
const clients: MapepireClient[] = [];

function start(): MapepireClient {
  const c = new MapepireClient(
    spawn(process.execPath, [fake], { stdio: ["pipe", "pipe", "pipe"] }),
  );
  clients.push(c);
  return c;
}

async function failure(p: Promise<unknown>): Promise<MapepireError> {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(MapepireError);
  return e as MapepireError;
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
});

describe("Mapepire client protocol", () => {
  it("sends the request fields the server reads", async () => {
    const c = start();
    await c.connect({
      url: "jdbc:fake:",
      user: "u",
      password: "p",
      props: { naming: "sql", prompt: false },
      application: "nf",
    });
    const r = await c.query("echo", ["10.10", 9007199254740993n, null], {
      timeoutMs: 1500,
      rows: 7,
    });
    const req = r.rows[0]?.[0] as Record<string, unknown>;
    expect(req).toMatchObject({
      type: "prepare_sql_execute",
      sql: "echo",
      rows: 7,
      terse: true,
      timeout: 2,
      parameters: ["10.10", "9007199254740993", null],
    });
    const plain = (await c.query("echo")).rows[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(plain.type).toBe("sql");
    expect(plain).not.toHaveProperty("timeout");
    const short = (await c.query("echo", [], { timeoutMs: 1 }))
      .rows[0]?.[0] as Record<string, unknown>;
    expect(short.timeout).toBe(1);
  });

  it("matches replies to requests by id when they come back out of order", async () => {
    const c = start();
    const order: string[] = [];
    const slow = c.query("sleep 300", [], { id: "slow" }).then((r) => {
      order.push("slow");
      return r;
    });
    const fast = c.query("sleep 10").then((r) => {
      order.push("fast");
      return r;
    });
    expect(c.inFlight()).toContain("slow");
    const [s, f] = await Promise.all([slow, fast]);
    expect(order).toEqual(["fast", "slow"]);
    expect(s.id).toBe("slow");
    expect(s.rows).toEqual([["sleep 300"]]);
    expect(f.rows).toEqual([["sleep 10"]]);
    expect(f.columns[0]).toMatchObject({ name: "v", jdbcType: 12 });
    expect(c.inFlight()).toEqual([]);
  });

  it("refuses a request id that is already in flight", async () => {
    const c = start();
    const first = c.query("sleep 100", [], { id: "dup" });
    const e = await failure(c.query("sleep 1", [], { id: "dup" }));
    expect(e.reason).toBe("invalid");
    expect(e.message).toMatch(/already in flight/);
    await first;
  });

  it("skips a line that is not protocol and joins a reply cut across chunks", async () => {
    const c = start();
    const r = await c.query("split");
    expect(r.rows).toEqual([["héllo €"]]);
  });

  it("turns a failed reply into a typed error with the SQLSTATE", async () => {
    const c = start();
    const e = await failure(c.query("fail", [], { id: "f1" }));
    expect(e).toMatchObject({
      reason: "request",
      requestId: "f1",
      requestType: "sql",
      sqlstate: "42P01",
      sqlCode: -204,
      cancelled: false,
      timedOut: false,
    });
    expect(e.message).toBe("no such table");
  });

  it("treats a reply without success: true as a failure", async () => {
    const c = start();
    const e = await failure(c.query("nosuccess", [], { id: "oom" }));
    expect(e).toMatchObject({ reason: "request", requestId: "oom" });
    expect(e.message).toMatch(/did not say the request succeeded/);
  });

  it("refuses a parameter that JSON cannot hold, and frees its id", async () => {
    const c = start();
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    for (const bad of [[[1n]], [circular]]) {
      const e = await failure(c.query("echo", bad, { id: "p1" }));
      expect(e).toMatchObject({
        reason: "invalid",
        requestId: "p1",
        requestType: "prepare_sql_execute",
      });
    }
    expect(c.inFlight()).toEqual([]);
    expect((await c.query("echo", [1], { id: "p1" })).id).toBe("p1");
  });

  it("refuses a connection property the server's property string cannot carry", async () => {
    const c = start();
    const bad: Record<string, string>[] = [
      { "a;b": "1" },
      { "a=b": "1" },
      { naming: "sql;prompt=true" },
    ];
    for (const props of bad) {
      const e = await failure(c.connect({ url: "jdbc:fake:", props }));
      expect(e).toMatchObject({ reason: "invalid", requestType: "connect" });
    }
    await c.connect({
      url: "jdbc:fake:",
      props: { "query timeout mechanism": "cancel", libraries: "A,B" },
    });
  });

  it("gives an execute its own request id, and keeps the statement id for paging", async () => {
    const c = start();
    const r = await c.execute("stmt1", ["x"], { id: "run1", rows: 3 });
    expect(r).toMatchObject({ id: "stmt1", requestId: "run1" });
    const r2 = await c.query("echo", [], { id: "q1" });
    expect(r2).toMatchObject({ id: "q1", requestId: "q1" });
  });

  it("reads a long reply in time linear in its length", async () => {
    const c = start();
    const n = 50_000_000;
    const t0 = Date.now();
    const r = await c.query(`big ${n}`);
    expect((r.rows[0]?.[0] as string).length).toBe(n);
    expect(Date.now() - t0).toBeLessThan(5000);
  }, 30_000);

  it("keeps at most 40 log lines, from standard output as well", async () => {
    const c = start();
    const e = await failure(c.query("noise"));
    const lines = e.message.split("\n").slice(1);
    expect(lines.length).toBeLessThanOrEqual(40);
    expect(lines.at(-1)).toMatch(/noise line 99/);
  });

  it("keeps the password out of error messages", async () => {
    const c = start();
    const e = await failure(
      c.connect({ url: "jdbc:fake:", user: "u", password: "wrong" }),
    );
    expect(e.sqlstate).toBe("28P01");
    expect(e.message).not.toContain("wrong");
  });

  it("fails every waiting request when the server exits, and every later one", async () => {
    const c = start();
    const waiting = c.query("sleep 5000", [], { id: "w" });
    const crash = c.query("crash");
    const [we, ce] = await Promise.all([failure(waiting), failure(crash)]);
    expect(we).toMatchObject({ reason: "exited", requestId: "w" });
    expect(we.message).toMatch(/exited with code 4/);
    expect(we.message).toMatch(/OutOfMemoryError/);
    expect(ce.reason).toBe("exited");
    expect((await failure(c.query("echo"))).reason).toBe("exited");
  });

  it("closes: waiting requests fail as closed, the child exits, and close can be called twice", async () => {
    const c = start();
    const waiting = c.query("sleep 5000");
    const closing = c.close();
    expect((await failure(waiting)).reason).toBe("closed");
    await Promise.all([closing, c.close()]);
    expect(() => process.kill(c.pid as number, 0)).toThrow();
    expect((await failure(c.query("echo"))).reason).toBe("closed");
  });

  it("closes a client whose java has not yet failed to start", async () => {
    const c = new MapepireClient(
      spawn("/nonexistent/java", [], { stdio: ["pipe", "pipe", "pipe"] }),
    );
    const t0 = Date.now();
    await c.close();
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it("reports a java that cannot start", async () => {
    const c = new MapepireClient(
      spawn("/nonexistent/java", [], { stdio: ["pipe", "pipe", "pipe"] }),
    );
    clients.push(c);
    const e = await failure(c.query("echo"));
    expect(e.reason).toBe("exited");
    expect(e.message).toMatch(/could not start/);
  });
});
