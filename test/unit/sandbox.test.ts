// The sandbox's limits hold wherever script code runs: in getters, toJSON and error fields the host
// reads, in chains of jobs, and in deep recursion. Every run must end with an envelope.
import { describe, expect, it } from "vitest";
import { EXIT } from "../../src/runtime/errors.js";
import { run } from "../../src/runtime/run.js";
import {
  CPU_SLICE_MS,
  createSandbox,
  strip,
} from "../../src/runtime/sandbox.js";
import { fakeAdapter, opts } from "./fake.js";

/** A run that must end with an envelope before the CPU slice could have run twice. */
async function timed(script: string) {
  const t0 = Date.now();
  const out = await run(opts(script, fakeAdapter("db", [])));
  return { ...out, ms: Date.now() - t0 };
}

const HOST = {
  info: { defaultSource: "db", sources: [{ name: "db", card: null }] },
  call: async () => ({}),
  budget: () => ({}),
  phase: () => {},
  log: () => {},
};

/** The outcome of calling a script directly in a sandbox, without the bridge. */
async function outcome(script: string) {
  const sandbox = await createSandbox(strip(script), HOST);
  try {
    sandbox.load();
    return await sandbox.call({});
  } finally {
    sandbox.dispose();
  }
}

const LIMIT = 2 * CPU_SLICE_MS;
const HANG = "for (;;) {}";

describe("script code the host reads runs under the CPU limit", () => {
  it("a getter on the return value", async () => {
    const { exit, envelope, ms } = await timed(
      `export default async () => ({ get x() { ${HANG} } });`,
    );
    expect(exit).toBe(EXIT.script);
    expect(envelope.error?.code).toBe("SCRIPT_CPU_LIMIT");
    expect(ms).toBeLessThan(LIMIT);
  }, 15_000);

  it("toJSON on the return value", async () => {
    const { exit, envelope, ms } = await timed(
      `export default async () => ({ toJSON() { ${HANG} } });`,
    );
    expect(exit).toBe(EXIT.script);
    expect(envelope.error?.code).toBe("SCRIPT_CPU_LIMIT");
    expect(ms).toBeLessThan(LIMIT);
  }, 15_000);

  it("a message getter on a thrown error, thrown after an await and before one", async () => {
    for (const body of [
      `await null; throw { get message() { ${HANG} } };`,
      `throw { get message() { ${HANG} } };`,
    ]) {
      const { exit, envelope, ms } = await timed(
        `export default async () => { ${body} };`,
      );
      expect(exit, body).toBe(EXIT.script);
      expect(envelope.error?.code, body).toBe("SCRIPT_CPU_LIMIT");
      expect(ms, body).toBeLessThan(LIMIT);
    }
    const sync = await timed(
      `export default () => { throw { get message() { ${HANG} } }; };`,
    );
    expect(sync.envelope.error?.code).toBe("SCRIPT_CPU_LIMIT");
  }, 30_000);

  it("a getter on meta", async () => {
    const { exit, envelope, ms } = await timed(
      `export const meta = { name: "t", description: "d", get x() { ${HANG} } };\nexport default async () => 1;`,
    );
    expect(exit).toBe(EXIT.script);
    expect(envelope.error?.code).toBe("SCRIPT_CPU_LIMIT");
    expect(ms).toBeLessThan(LIMIT);
  }, 15_000);

  it("a message getter on an error thrown while the module loads", async () => {
    const { exit, envelope, ms } = await timed(
      `throw { get message() { ${HANG} } };\nexport default async () => 1;`,
    );
    expect(exit).toBe(EXIT.script);
    expect(envelope.error?.code).toBe("SCRIPT_CPU_LIMIT");
    expect(ms).toBeLessThan(LIMIT);
  }, 15_000);

  it("a replaced Promise does not decide how the host waits for the script", async () => {
    const { envelope, ms } = await timed(
      `export default async () => { Promise.prototype.then = function () { ${HANG} }; globalThis.Promise = { resolve() { ${HANG} } }; return 1; };`,
    );
    expect(envelope.ok).toBe(true);
    expect(envelope.result).toBe(1);
    expect(ms).toBeLessThan(LIMIT);
  }, 15_000);
});

describe("a return value with no JSON form is a ResultError", () => {
  const cases: [string, RegExp][] = [
    ["const o = {}; o.self = o; return o;", /no JSON form: TypeError/],
    ["return 1n;", /no JSON form: TypeError/],
    ["return { n: 1n };", /no JSON form: TypeError/],
    ["return () => 1;", /is a function/],
    ["return Symbol('s');", /is a symbol/],
  ];
  for (const [body, message] of cases) {
    it(body, async () => {
      const out = await outcome(`export default async () => { ${body} };`);
      expect(out.ok).toBe(false);
      if (!out.ok) {
        expect(out.failure.name).toBe("ResultError");
        expect(out.failure.message).toMatch(message);
      }
    });
  }

  it("an ordinary value still crosses as JSON", async () => {
    expect(
      await outcome(
        `export default async () => ({ a: [1, "x", null], d: new Date(0) });`,
      ),
    ).toEqual({
      ok: true,
      value: { a: [1, "x", null], d: "1970-01-01T00:00:00.000Z" },
    });
  });

  it("the prelude's error fields still reach the host", async () => {
    const out = await outcome(
      `export default async () => { const e = new Error("no"); e.name = "CallError"; e.code = "QUERY_FAILED"; e.position = 3; e.bad = 1n; throw e; };`,
    );
    expect(out).toMatchObject({
      ok: false,
      failure: {
        name: "CallError",
        message: "no",
        details: { code: "QUERY_FAILED", position: 3 },
        line: 1,
      },
    });
  });
});

describe("runaway jobs and deep recursion", () => {
  it("a chain of jobs that never ends is a CPU failure, and the next run still works", async () => {
    const { exit, envelope, ms } = await timed(
      `export default async () => { const f = () => { Promise.resolve().then(f); }; f(); return 1; };`,
    );
    expect(exit).toBe(EXIT.script);
    expect(envelope.error?.code).toBe("SCRIPT_CPU_LIMIT");
    expect(ms).toBeLessThan(LIMIT);
    const next = await timed(`export default async () => 2;`);
    expect(next.envelope.result).toBe(2);
  }, 15_000);

  it("a chain of jobs that QuickJS cannot free still ends with an envelope, and the next run still works", async () => {
    // Each promise waits on the next, so the chain usually fills the memory limit before the CPU slice
    // ends: the chain's promise rejects with null, which the script never awaits, and QuickJS asserts
    // when the runtime is freed. On a slow machine the CPU limit comes first. When the memory runs out in a job
    // that QuickJS cannot recover from, the run ends with the memory limit. Either way the run ends.
    const { envelope, ms } = await timed(
      `export default async () => { const f = () => Promise.resolve().then(f); f(); return 1; };`,
    );
    expect(envelope.run.id).toMatch(/^run_/);
    if (envelope.ok) expect(envelope.result).toBe(1);
    else
      expect(["SCRIPT_CPU_LIMIT", "SCRIPT_MEMORY_LIMIT"]).toContain(
        envelope.error?.code,
      );
    expect(ms).toBeLessThan(LIMIT);
    const next = await timed(`export default async () => 2;`);
    expect(next.envelope.result).toBe(2);
  }, 15_000);

  it("deep recursion is a script stack failure", async () => {
    for (const body of [
      "function f() { return f() + 1; } return f();",
      "let o = {}; for (let i = 0; i < 1e4; i++) o = { o }; return JSON.stringify(o).length;",
    ]) {
      const { exit, envelope } = await timed(
        `export default async () => { ${body} };`,
      );
      expect(exit, body).toBe(EXIT.script);
      expect(envelope.error?.code, body).toBe("SCRIPT_STACK_LIMIT");
    }
  }, 15_000);

  it("V8's stack running out inside QuickJS is a script stack failure, and the next run still works", async () => {
    // QuickJS's parser has no stack check of its own that fires before V8's.
    for (const body of [
      `return eval("(".repeat(1e5));`,
      `await null; return eval("(".repeat(1e5));`,
    ]) {
      const { exit, envelope } = await timed(
        `export default async () => { ${body} };`,
      );
      expect(exit, body).toBe(EXIT.script);
      expect(envelope.error?.code, body).toBe("SCRIPT_STACK_LIMIT");
      const next = await timed(`export default async () => 2;`);
      expect(next.envelope.result, body).toBe(2);
    }
  }, 15_000);

  it("source nested deeper than QuickJS's parser can go fails the script, and the next sandbox still works", async () => {
    // strip() refuses such source itself, so this goes to the sandbox directly.
    const sandbox = await createSandbox(
      `export default async () => ${"[".repeat(100_000)}${"]".repeat(100_000)};`,
      HOST,
    );
    try {
      expect(() => sandbox.load()).toThrow(/stack overflow/);
    } finally {
      sandbox.dispose();
    }
    expect(await outcome(`export default async () => 3;`)).toEqual({
      ok: true,
      value: 3,
    });
  }, 15_000);
});

describe("the clock", () => {
  it("no path leads back to the real Date constructor", async () => {
    const thrown = await timed(
      `export default async () => new (Object.getPrototypeOf(new Date(0)).constructor)().toISOString();`,
    );
    expect(thrown.exit).toBe(EXIT.script);
    expect(thrown.envelope.error?.message).toMatch(/not available in a script/);
    const same = await timed(
      `export default async () => [new Date(0).constructor === Date, Date.prototype.constructor === Date];`,
    );
    expect(same.envelope.result).toEqual([true, true]);
  });
});
