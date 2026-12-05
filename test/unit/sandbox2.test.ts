// A CPU limit hit while the module loads or while nf reads meta is reported as SCRIPT_CPU_LIMIT, a chain
// of jobs QuickJS cannot free leaves nothing from QuickJS on stderr, and a value with no JSON form is
// named with the right article.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { EXIT } from "../../src/runtime/errors.js";
import { run } from "../../src/runtime/run.js";
import {
  CPU_SLICE_MS,
  createSandbox,
  strip,
} from "../../src/runtime/sandbox.js";
import { fakeAdapter, opts } from "./fake.js";

// The Emscripten module binds console.error when it is created, so the spies go in before the first
// sandbox in this file creates it. Both are watched because Node's console writes to process.stderr.
const written: string[] = [];
beforeAll(() => {
  vi.spyOn(console, "error").mockImplementation(
    (...a: unknown[]) => void written.push(a.map(String).join(" ")),
  );
  const write = process.stderr.write.bind(process.stderr);
  vi.spyOn(process.stderr, "write").mockImplementation(((
    chunk: unknown,
    ...rest: unknown[]
  ) => {
    written.push(String(chunk));
    return (write as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write);
});
afterAll(() => vi.restoreAllMocks());

const HOST = {
  info: { defaultSource: "db", sources: [{ name: "db", card: null }] },
  call: async () => ({}),
  budget: () => ({}),
  phase: () => {},
  log: () => {},
};
const LIMIT = 2 * CPU_SLICE_MS;
const HANG = "for (;;) {}";

async function timed(script: string) {
  const t0 = Date.now();
  const out = await run(opts(script, fakeAdapter("db", [])));
  return { ...out, ms: Date.now() - t0 };
}

describe("a CPU limit hit before the script starts is SCRIPT_CPU_LIMIT", () => {
  const cases: [string, string][] = [
    ["a loop at the top level", `${HANG}\nexport default async () => 1;`],
    [
      "a message getter on an error thrown while the module loads",
      `const e = new Error("x"); Object.defineProperty(e, "message", { get() { ${HANG} } });\nthrow e;\nexport default async () => 1;`,
    ],
    [
      "a getter on meta",
      `export const meta = { name: "t", description: "d", get x() { ${HANG} } };\nexport default async () => 1;`,
    ],
  ];
  for (const [name, script] of cases) {
    it(name, async () => {
      const { exit, envelope, ms } = await timed(script);
      expect(envelope.error?.code).toBe("SCRIPT_CPU_LIMIT");
      expect(exit).toBe(EXIT.script);
      expect(ms).toBeLessThan(LIMIT);
    }, 15_000);
  }
});

describe("a chain of jobs QuickJS cannot free prints nothing on stderr, and the next run still works", () => {
  // Each promise waits on the next, so the chain fills the memory limit, which leaves objects QuickJS
  // asserts on when the runtime is freed. With a little work in each job the CPU limit ends the run
  // after that; with less, the memory limit ends the chain first and the run returns its value.
  const cases: [string, number][] = [
    ["cut by the CPU limit", 1000],
    ["cut by the memory limit", 10],
  ];
  for (const [name, work] of cases) {
    it(name, async () => {
      const from = written.length;
      const { envelope, ms } = await timed(
        `export default async () => { const f = () => { for (let i = 0; i < ${work}; i++); return Promise.resolve().then(f); }; f(); return 1; };`,
      );
      expect(envelope.run.id).toMatch(/^run_/);
      expect(ms).toBeLessThan(LIMIT);
      expect(written.slice(from).join("")).not.toMatch(/Aborted|Assertion/);
      const next = await timed(`export default async () => 2;`);
      expect(next.envelope.result).toBe(2);
    }, 15_000);
  }
});

describe("a return value with no JSON form names its kind with the right article", () => {
  const cases: [string, RegExp][] = [
    ["return { toJSON() { return undefined; } };", /is an object,/],
    ["return () => 1;", /is a function,/],
  ];
  for (const [body, message] of cases) {
    it(body, async () => {
      const sandbox = await createSandbox(
        strip(`export default async () => { ${body} };`),
        HOST,
      );
      try {
        sandbox.load();
        const out = await sandbox.call({});
        expect(out.ok).toBe(false);
        if (!out.ok) {
          expect(out.failure.name).toBe("ResultError");
          expect(out.failure.message).toMatch(message);
        }
      } finally {
        sandbox.dispose();
      }
    });
  }
});
