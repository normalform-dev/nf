// Contract 1.0 at the bridge: the runtime refuses an adapter whose contract version it does not support,
// the guard of observe mode refuses the card's side-effect routines and session statements before anything
// is sent, and each call carries its evidence ref as its call id, by which the runtime cancels it.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, describe, expect, it } from "vitest";
import { EXIT } from "../../src/runtime/errors.js";
import { run } from "../../src/runtime/run.js";
import { fakeAdapter, opts, type Rule } from "./fake.js";

const schema = JSON.parse(
  readFileSync(
    new URL("../../spec/envelope.schema.json", import.meta.url),
    "utf8",
  ),
);
const validate = new Ajv2020({ strict: false }).compile(schema);
const tmp = mkdtempSync(join(tmpdir(), "nf-contract-"));
const runsDir = join(tmp, "runs");
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

async function go(...a: Parameters<typeof opts>) {
  const out = await run(opts(...a));
  expect(validate(out.envelope), JSON.stringify(validate.errors)).toBe(true);
  return out;
}
const ORDERS: Rule = { match: /FROM orders/, rows: [{ id: 1 }, { id: 2 }] };
const READ = "export default async () => sql`SELECT id FROM orders`";

describe("the contract version", () => {
  it("records the adapter's contract version in the envelope", async () => {
    const { exit, envelope } = await go(READ, fakeAdapter("db", [ORDERS]));
    expect(exit).toBe(EXIT.ok);
    expect(envelope.sources[0]!.contract).toBe("1.0");
  });

  it("accepts any minor version of contract 1", async () => {
    const { exit, envelope } = await go(
      READ,
      fakeAdapter("db", [ORDERS], { card: { contract: "1.7" } }),
    );
    expect(exit).toBe(EXIT.ok);
    expect(envelope.sources[0]!.contract).toBe("1.7");
  });

  const refused: [string, unknown, RegExp][] = [
    [
      "a missing version",
      undefined,
      /source db: the adapter's card states no contract version, and nf supports contract 1\.x/,
    ],
    ["an empty version", "", /states no contract version/],
    [
      "a version that is not MAJOR.MINOR",
      "1",
      /source db: the adapter's contract version "1" is not MAJOR\.MINOR, and nf supports contract 1\.x/,
    ],
    ["a version with three parts", "1.0.0", /"1\.0\.0" is not MAJOR\.MINOR/],
    [
      "a version that is not a string",
      1,
      /contract version 1 is not MAJOR\.MINOR/,
    ],
    [
      "another major version",
      "2.0",
      /source db: the adapter implements contract 2\.0, and nf supports contract 1\.x/,
    ],
    ["major version 0", "0.9", /implements contract 0\.9/],
  ];
  it.each(refused)(
    "refuses %s before the script starts, and closes the adapter",
    async (_what, contract, message) => {
      const a = fakeAdapter("db", [ORDERS], {
        card: { contract: contract as string },
      });
      const { exit, envelope } = await go(READ, a);
      expect(exit).toBe(EXIT.usage);
      expect(envelope.error?.code).toBe("ADAPTER_CONTRACT");
      expect(envelope.error?.message).toMatch(message);
      expect(a.sent).toEqual([]);
      expect(envelope.evidence).toEqual([]);
      expect(a.closed).toBe(true);
    },
  );
});

describe("the guard of observe mode", () => {
  const guarded = (
    rules: Rule[] = [ORDERS, { match: /./, rows: [{ x: 1 }] }],
  ) =>
    fakeAdapter("db", rules, {
      writer: true,
      card: {
        guard: {
          sideEffectRoutines: ["pg_advisory_lock", "pg_catalog.pg_sleep"],
          sessionStatements: ["DO"],
        },
      },
    });

  it("refuses a listed routine with READ_ONLY and exit 4, records it as evidence, and sends nothing", async () => {
    const a = guarded();
    const { exit, envelope } = await go(
      "export default async () => sql`SELECT pg_advisory_lock(${1}) AS locked`",
      a,
    );
    expect(exit).toBe(EXIT.refused);
    expect(envelope.error).toMatchObject({
      code: "READ_ONLY",
      ref: "q1",
      message:
        "pg_advisory_lock is on the source's list of routines with side effects, which observe mode refuses",
    });
    expect(envelope.evidence).toEqual([
      expect.objectContaining({
        ref: "q1",
        kind: "sql",
        statement: "SELECT pg_advisory_lock($1) AS locked",
        error: expect.objectContaining({ code: "READ_ONLY" }),
      }),
    ]);
    expect(envelope.evidence[0]!.rows).toBeUndefined();
    expect(envelope.budget.statements.spent).toBe(0);
    expect(a.sent).toEqual([]);
  });

  it("ends the run even when the script catches the refusal", async () => {
    const a = guarded();
    const { exit, envelope } = await go(
      "export default async () => { try { await sql`SELECT pg_advisory_lock(1)`; } catch {} return sql`SELECT id FROM orders`; }",
      a,
    );
    expect(exit).toBe(EXIT.refused);
    expect(envelope.error?.code).toBe("READ_ONLY");
    expect(a.sent).toEqual([]);
  });

  it("refuses a session statement from the card's list", async () => {
    const a = guarded();
    const { exit, envelope } = await go(
      "export default async () => sql`DO $$ BEGIN PERFORM 1; END $$`",
      a,
    );
    expect(exit).toBe(EXIT.refused);
    expect(envelope.error?.message).toBe(
      "DO is on the source's list of session statements, which observe mode refuses",
    );
    expect(a.sent).toEqual([]);
  });

  it("lets a listed name pass inside a string, and a qualified entry pass an unqualified call", async () => {
    const a = guarded();
    const { exit } = await go(
      "export default async () => [await sql`SELECT 'pg_advisory_lock(1)' AS note`, await sql`SELECT pg_sleep(1) AS slept`]",
      a,
    );
    expect(exit).toBe(EXIT.ok);
    expect(a.sent).toHaveLength(2);
  });

  it("refuses a parameter's value never: only the statement's text is read", async () => {
    const a = guarded();
    const { exit } = await go(
      "export default async () => sql`SELECT ${'pg_advisory_lock(1)'} AS v`",
      a,
    );
    expect(exit).toBe(EXIT.ok);
  });

  it("checks neither describe nor catalog", async () => {
    const a = guarded();
    const { exit } = await go(
      "export default async () => [await sql`SELECT pg_advisory_lock(1)`.describe(), await catalog.tables()]",
      a,
    );
    expect(exit).toBe(EXIT.ok);
    expect(a.sent).toEqual(["describe SELECT pg_advisory_lock(1)"]);
  });

  it("checks nothing in propose mode", async () => {
    const a = guarded();
    const { exit } = await go(
      "export default async () => sql`SELECT pg_advisory_lock(1)`",
      a,
      { mode: "propose" },
    );
    expect(exit).toBe(EXIT.ok);
    expect(a.sent).toEqual(["SELECT pg_advisory_lock(1)"]);
  });

  it("ends a replay with the same refusal, from the journal", async () => {
    const script =
      "export default async () => { const n = await sql`SELECT id FROM orders`; await sql`SELECT pg_advisory_lock(1)`; return n; }";
    const first = await go(script, guarded(), { runsDir });
    expect(first.envelope.error?.code).toBe("READ_ONLY");
    const replay = await run({
      ...opts(script, guarded()),
      sources: {
        db: {
          connect: () =>
            Promise.reject(new Error("a replay connects to nothing")),
        },
      },
      runsDir,
      replay: first.envelope.run.id,
    });
    expect(replay.exit).toBe(EXIT.refused);
    expect(replay.envelope.error).toMatchObject({
      code: "READ_ONLY",
      ref: "q2",
      message: first.envelope.error!.message,
    });
    expect(replay.envelope.sources[0]!.contract).toBe("1.0");
  });
});

describe("cancel by call", () => {
  it("gives each statement its evidence ref as its call id", async () => {
    const a = fakeAdapter("db", [ORDERS]);
    const { exit } = await go(
      "export default async () => parallel([() => sql`SELECT id FROM orders`, () => sql`SELECT id FROM orders WHERE id > 1`])",
      a,
    );
    expect(exit).toBe(EXIT.ok);
    expect([...a.callIds].sort()).toEqual(["q1", "q2"]);
  });

  it("cancels a call past its deadline by its call id, and halts the run with cancel()", async () => {
    // The fake ignores the deadline it is given, so only the runtime can stop the statement.
    const a = fakeAdapter("db", [{ ...ORDERS, delayMs: 2500 }]);
    const { exit, envelope } = await go(READ, a, { budget: { seconds: 0.5 } });
    expect(exit).toBe(EXIT.budget);
    expect(envelope.error?.code).toBe("TIME_EXCEEDED");
    expect(a.cancelled).toBeGreaterThan(0);
    expect(a.cancelledCalls).toEqual(["q1"]);
  });

  it("cancels no call that finished before its deadline", async () => {
    const a = fakeAdapter("db", [ORDERS]);
    await go(READ, a, { budget: { seconds: 0.2 } });
    await new Promise((ok) => setTimeout(ok, 1400));
    expect(a.cancelledCalls).toEqual([]);
  });
});

describe("a source's block list", () => {
  const BLOCK = {
    statements: ["CALL", "UPDATE"],
    routines: ["qcmdexc", "dblink"],
  };
  const blocked = (
    script: string,
    extra: Parameters<typeof opts>[2] = {},
    a = fakeAdapter("db", [ORDERS, { match: /./, rows: [{ x: 1 }] }], {
      writer: true,
    }),
  ) => {
    const o = opts(script, a, extra);
    o.sources.db = { ...o.sources.db!, block: BLOCK };
    return { a, out: run(o) };
  };

  it("refuses a listed statement in observe mode with READ_ONLY, names the source, and sends nothing", async () => {
    const { a, out } = blocked(
      "export default async () => sql`CALL mylib.mypgm(${1})`",
    );
    const { exit, envelope } = await out;
    expect(exit).toBe(EXIT.refused);
    expect(envelope.error).toMatchObject({
      code: "READ_ONLY",
      ref: "q1",
      message:
        "the statement CALL is on the block list of source db, which refuses it in every mode",
    });
    expect(envelope.error?.next).toMatch(/^Stop and tell the person/);
    expect(a.sent).toEqual([]);
  });

  it("refuses a listed routine in any schema and in any case", async () => {
    const { a, out } = blocked(
      "export default async () => sql`SELECT QSYS2.QCMDEXC('DLTLIB X')`",
    );
    const { envelope } = await out;
    expect(envelope.error?.message).toBe(
      "the routine qcmdexc is on the block list of source db, which refuses it in every mode",
    );
    expect(a.sent).toEqual([]);
  });

  it("refuses in propose mode too, both a read and a proposed write", async () => {
    const read = blocked(
      "export default async () => sql`SELECT dblink('x', 'y')`",
      {
        mode: "propose",
      },
    );
    expect((await read.out).envelope.error?.code).toBe("READ_ONLY");
    expect(read.a.sent).toEqual([]);
    const write = blocked(
      "export default async () => propose(sql`UPDATE orders SET status = 'x' WHERE id = ${1}`)",
      { mode: "propose" },
    );
    const { envelope } = await write.out;
    expect(envelope.error).toMatchObject({
      code: "READ_ONLY",
      message: expect.stringMatching(
        /^the statement UPDATE is on the block list/,
      ),
    });
    expect(write.a.sent).toEqual([]);
  });

  it("refuses in describe() and explain() too, and a qualified entry matches an unqualified call", async () => {
    for (const call of ["describe", "explain"]) {
      const { a, out } = blocked(
        `export default async () => sql\`CALL mylib.p(1)\`.${call}()`,
      );
      expect((await out).envelope.error?.code, call).toBe("READ_ONLY");
      expect(a.sent, call).toEqual([]);
    }
    const o = opts(
      "export default async () => sql`SELECT dblink_exec('x')`",
      fakeAdapter("db", [{ match: /./, rows: [{ x: 1 }] }]),
    );
    o.sources.db = {
      ...o.sources.db!,
      block: { statements: [], routines: ["public.dblink_exec"] },
    };
    const { envelope } = await run(o);
    expect(envelope.error?.message).toBe(
      "the routine public.dblink_exec is on the block list of source db, which refuses it in every mode",
    );
  });

  it("lets a statement that is not listed through, and a listed name inside a string", async () => {
    const { a, out } = blocked(
      "export default async () => sql`SELECT id FROM orders WHERE note <> 'qcmdexc(1)'`",
    );
    const { exit } = await out;
    expect(exit).toBe(EXIT.ok);
    expect(a.sent).toHaveLength(1);
  });
});
