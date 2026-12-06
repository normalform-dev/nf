// The ledger of applied tokens: ledger.jsonl in the runs directory keeps a token from being applied by a
// second run. A token whose apply rolled back may be tried again; one whose apply may have committed may not.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { earlierLedger, homeRuns, runsFolder } from "../../src/cli/folders.js";
import { DbError, EXIT } from "../../src/runtime/errors.js";
import { run } from "../../src/runtime/run.js";
import { type Fake, fakeAdapter, opts, type Rule } from "./fake.js";

const schema = JSON.parse(
  readFileSync(
    new URL("../../spec/envelope.schema.json", import.meta.url),
    "utf8",
  ),
);
const validate = new Ajv2020({ strict: false }).compile(schema);
const tmp = mkdtempSync(join(tmpdir(), "nf-ledger-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

let runsDir: string;
let n = 0;
beforeEach(() => {
  runsDir = join(tmp, `runs${++n}`);
  mkdirSync(runsDir);
});
const ledgerFile = () => join(runsDir, "ledger.jsonl");
const ledger = () =>
  readFileSync(ledgerFile(), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));

const INSERT = "sql`INSERT INTO orders (status) VALUES (${'new'})`";
const SCRIPT = `export default async () => apply(await propose(${INSERT}))`;
const rules = (extra: Partial<Rule> = {}): Rule[] => [
  { match: /^INSERT INTO orders/, rows: [{ id: 9, status: "new" }], ...extra },
];
const writer = (extra: Partial<Rule> = {}) =>
  fakeAdapter("db", rules(extra), { writer: true });
const inserts = (a: Fake) =>
  a.sent.filter((s) => s.startsWith("INSERT")).length;

async function go(a: Fake, extra: Parameters<typeof opts>[2] = {}) {
  const out = await run(opts(SCRIPT, a, { mode: "apply", runsDir, ...extra }));
  expect(validate(out.envelope), JSON.stringify(validate.errors)).toBe(true);
  return out;
}
/** The token of the change, from a propose-mode run that keeps no ledger. */
const tokenOf = async () =>
  (
    await run(
      opts(
        `export default async () => (await propose(${INSERT})).token`,
        writer(),
        { mode: "propose" },
      ),
    )
  ).envelope.result as string;

describe("the ledger of applied tokens", () => {
  it("records applying, then applied, and refuses the token in a second run", async () => {
    const token = await tokenOf();
    const first = await go(writer(), { approve: [token] });
    expect(first.exit).toBe(EXIT.ok);
    expect(ledger()).toEqual([
      {
        token,
        run: first.envelope.run.id,
        source: "db",
        state: "applying",
        at: expect.any(String),
      },
      {
        token,
        run: first.envelope.run.id,
        source: "db",
        state: "applied",
        at: expect.any(String),
      },
    ]);
    expect(Object.keys(ledger()[0]!)).toEqual([
      "token",
      "run",
      "source",
      "state",
      "at",
    ]);

    const a = writer();
    const second = await go(a, { approve: [token] });
    expect(second.exit).toBe(EXIT.approval);
    expect(second.envelope.error).toMatchObject({
      code: "APPROVAL_REQUIRED",
      ref: "q2",
      message: `change ${token} was already applied in run ${first.envelope.run.id}`,
    });
    // Only the proposal ran: the apply sent nothing.
    expect(inserts(a)).toBe(1);
    expect(second.envelope.changes[0]!.applied).toBe(false);
    expect(ledger()).toHaveLength(2);
  });

  it("lets a token whose apply rolled back be tried again", async () => {
    const token = await tokenOf();
    // The proposal's write passes; the apply's write fails on the database, inside the transaction.
    const failing = await go(
      writer({
        error: { code: "OTHER", message: "deadlock detected" },
        errorAfter: 1,
      }),
      { approve: [token] },
    );
    expect(failing.exit).toBe(EXIT.query);
    expect(ledger().map((l) => l.state)).toEqual(["applying", "rolled_back"]);

    const retry = await go(writer(), { approve: [token] });
    expect(retry.exit).toBe(EXIT.ok);
    expect(ledger().map((l) => l.state)).toEqual([
      "applying",
      "rolled_back",
      "applying",
      "applied",
    ]);
  });

  it("records rolled_back when the change drifted", async () => {
    const token = await tokenOf();
    // The apply touches two rows where the proposal touched one.
    const a = writer();
    const tx = a.transaction!.bind(a);
    a.transaction = (fn, o) =>
      o.commit
        ? tx(
            (t) =>
              fn({
                execute: async (text, params) => ({
                  ...(await t.execute(text, params)),
                  affectedRows: 2,
                }),
              }),
            o,
          )
        : tx(fn, o);
    const drifted = await go(a, { approve: [token] });
    expect(drifted.envelope.error?.code).toBe("CHANGE_DRIFTED");
    expect(ledger().map((l) => l.state)).toEqual(["applying", "rolled_back"]);
  });

  it("refuses a token whose applying line has nothing after it, because the change may have committed", async () => {
    const token = await tokenOf();
    const applying = {
      token,
      run: "run_0123456789ab",
      source: "db",
      state: "applying",
      at: "2026-12-01T00:00:00.000Z",
    };
    writeFileSync(ledgerFile(), `${JSON.stringify(applying)}\n`);
    const a = writer();
    const { exit, envelope } = await go(a, { approve: [token] });
    expect(exit).toBe(EXIT.approval);
    expect(envelope.error?.message).toMatch(
      new RegExp(
        `^change ${token} was already applied in run run_0123456789ab, or may have been: .* removes that line from .*ledger\\.jsonl$`,
      ),
    );
    expect(inserts(a)).toBe(1);
  });

  it("keeps the token as applying when the commit itself fails, and warns", async () => {
    const token = await tokenOf();
    const a = writer();
    const tx = a.transaction!.bind(a);
    a.transaction = async (fn, o) => {
      const out = await tx(fn, o);
      if (!o.commit) return out;
      throw new DbError({
        code: "OTHER",
        message: "the connection was lost during COMMIT",
      });
    };
    const { exit, envelope } = await go(a, { approve: [token] });
    expect(exit).toBe(EXIT.query);
    expect(ledger().map((l) => l.state)).toEqual(["applying"]);
    expect(
      envelope.warnings.some((w) =>
        w.includes(
          `the commit of change ${token} failed and may have taken effect`,
        ),
      ),
    ).toBe(true);
    const again = await go(writer(), { approve: [token] });
    expect(again.envelope.error?.code).toBe("APPROVAL_REQUIRED");
  });

  it("records rolled_back when the writer cannot sign on", async () => {
    const token = await tokenOf();
    const a = writer();
    const tx = a.transaction!.bind(a);
    a.transaction = async (fn, o) => {
      if (!o.commit) return tx(fn, o);
      throw new DbError({
        code: "SIGN_ON_FAILED",
        message: "password authentication failed",
      });
    };
    const { envelope } = await go(a, { approve: [token] });
    expect(envelope.error?.code).toBe("SIGN_ON_FAILED");
    expect(ledger().map((l) => l.state)).toEqual(["applying", "rolled_back"]);
  });

  it("refuses to apply when the ledger has a line that is not JSON", async () => {
    const token = await tokenOf();
    writeFileSync(ledgerFile(), "not json\n");
    const { exit, envelope } = await go(writer(), { approve: [token] });
    expect(exit).toBe(EXIT.approval);
    expect(envelope.error?.message).toMatch(
      /line 1 of .*ledger\.jsonl is not JSON/,
    );
  });

  it("is not kept by a run with no runs directory", async () => {
    const token = await tokenOf();
    const { exit } = await run(
      opts(SCRIPT, writer(), {
        mode: "apply",
        approve: [token],
        runsDir: null,
      }),
    );
    expect(exit).toBe(EXIT.ok);
    expect(existsSync(ledgerFile())).toBe(false);
  });

  it("is neither read nor written by a replay", async () => {
    const token = await tokenOf();
    const first = await go(writer(), { approve: [token] });
    const before = readFileSync(ledgerFile(), "utf8");
    const replay = await run({
      ...opts(SCRIPT, writer()),
      sources: {
        db: {
          connect: () =>
            Promise.reject(new Error("a replay connects to nothing")),
        },
      },
      mode: "apply",
      approve: [token],
      runsDir,
      replay: first.envelope.run.id,
    });
    expect(replay.exit).toBe(EXIT.ok);
    expect(replay.envelope.changes[0]!.applied).toBe(true);
    expect(readFileSync(ledgerFile(), "utf8")).toBe(before);
  });

  it("refuses a token that an earlier ledger lists, and writes only to its own (#66)", async () => {
    const token = await tokenOf();
    // A run before #66 applied the token with the ledger in another folder, as ~/.nf/runs was.
    const before = join(tmp, `before${++n}`);
    mkdirSync(before);
    expect(
      (await go(writer(), { approve: [token], runsDir: before })).exit,
    ).toBe(EXIT.ok);
    const earlier = join(before, "ledger.jsonl");
    const kept = readFileSync(earlier, "utf8");
    const a = writer();
    const { exit, envelope } = await go(a, {
      approve: [token],
      earlierLedgers: [earlier],
    });
    expect(exit).toBe(EXIT.approval);
    expect(envelope.error?.message).toMatch(
      new RegExp(`^change ${token} was already applied in run run_`),
    );
    expect(inserts(a)).toBe(1);
    expect(existsSync(ledgerFile())).toBe(false);
    expect(readFileSync(earlier, "utf8")).toBe(kept);
    // A token left as applying in the earlier ledger names that file as the one to edit.
    const other = join(tmp, `before${++n}`, "ledger.jsonl");
    mkdirSync(join(other, ".."));
    writeFileSync(
      other,
      `${JSON.stringify({ token, run: "run_0123456789ab", source: "db", state: "applying", at: "2026-12-01T00:00:00.000Z" })}\n`,
    );
    const b = await go(writer(), { approve: [token], earlierLedgers: [other] });
    expect(b.exit).toBe(EXIT.approval);
    expect(b.envelope.error?.message).toContain(
      `removes that line from ${other}`,
    );
  });

  it("refuses, after the upgrade, a token applied with the ledger in ~/.nf/runs (#66)", async () => {
    const token = await tokenOf();
    const home = join(tmp, `home${++n}`);
    const project = join(tmp, `project${n}`);
    mkdirSync(project);
    const was = {
      HOME: process.env.HOME,
      NF_RUNS_DIR: process.env.NF_RUNS_DIR,
    };
    process.env.HOME = home;
    delete process.env.NF_RUNS_DIR;
    try {
      // Before #66 a project with no runsDir kept its runs and ledger in ~/.nf/runs.
      mkdirSync(homeRuns(), { recursive: true });
      expect(
        (await go(writer(), { approve: [token], runsDir: homeRuns() })).exit,
      ).toBe(EXIT.ok);
      const old = join(homeRuns(), "ledger.jsonl");
      const kept = readFileSync(old, "utf8");
      // After it, the same project resolves .nf/runs beside nf.yaml, and nf run passes the old ledger along.
      const runs = runsFolder(undefined, {
        path: join(project, "nf.yaml"),
        toolboxOnly: false,
      });
      expect(runs.path).toBe(join(project, ".nf", "runs"));
      mkdirSync(runs.path, { recursive: true });
      const earlier = earlierLedger(runs);
      expect(earlier).toBe(old);
      const a = writer();
      const { exit, envelope } = await go(a, {
        approve: [token],
        runsDir: runs.path,
        earlierLedgers: [earlier!],
      });
      expect(exit).toBe(EXIT.approval);
      expect(envelope.error?.message).toMatch(
        new RegExp(`^change ${token} was already applied in run run_`),
      );
      expect(inserts(a)).toBe(1);
      expect(readFileSync(old, "utf8")).toBe(kept);
    } finally {
      for (const [k, v] of Object.entries(was))
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
  });
});
