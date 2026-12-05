// Contract 1.0 against a real server: the guard refuses every routine on the PostgreSQL card's list in
// observe mode, one statement is cancelled by its call id while another keeps running, error positions
// count code points, and the ledger refuses a token that an earlier run applied.
//   NF_PGHOST, NF_PGPORT    default 127.0.0.1:54329
//   NF_ADMIN_URL            the admin connection
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Adapter } from "../../spec/adapter.js";
import {
  connectPostgres,
  type PostgresConfig,
} from "../../src/adapters/postgres/index.js";
import { loadConfig, resolveSource } from "../../src/cli/config.js";
import { type DbError, EXIT } from "../../src/runtime/errors.js";
import { type RunOptions, run } from "../../src/runtime/run.js";

const root = new URL("../../", import.meta.url).pathname;
const adminUrl =
  process.env.NF_ADMIN_URL ??
  `postgres://postgres:nf-admin-dev@${process.env.NF_PGHOST ?? "127.0.0.1"}:${process.env.NF_PGPORT ?? "54329"}/${process.env.NF_PGDATABASE ?? "shop"}`;
const shop = resolveSource(
  loadConfig(join(root, "examples", "nf.yaml")),
  "shop",
);
const reader: PostgresConfig = { ...shop, writer: undefined };
const validate = new Ajv2020({ strict: false }).compile(
  JSON.parse(readFileSync(join(root, "spec", "envelope.schema.json"), "utf8")),
);
const admin = new pg.Client({ connectionString: adminUrl });
const tmp = mkdtempSync(join(tmpdir(), "nf-pg-contract-"));
const META = `export const meta = { name: "pg-contract", description: "contract 1.0 against a real server" };\n`;
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

async function go(
  text: string,
  extra: Partial<RunOptions> = {},
  cfg: PostgresConfig = shop,
) {
  const out = await run({
    script: META + text,
    sources: { shop: { connect: () => connectPostgres(cfg) } },
    runsDir: null,
    progress: () => {},
    ...extra,
  });
  expect(validate(out.envelope), JSON.stringify(validate.errors)).toBe(true);
  return out;
}
const failure = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error("expected a failure");
    },
    (e: unknown) => e as DbError,
  );
/** Advisory locks on a key, held by any session. */
const advisoryLocks = async (key: number) =>
  (
    await admin.query(
      "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND objid = $1",
      [key],
    )
  ).rows[0].n as number;

let a: Adapter;
beforeAll(async () => {
  await admin.connect();
  a = await connectPostgres(reader);
});
afterAll(async () => {
  await a.close();
  await admin.end();
  rmSync(tmp, { recursive: true, force: true });
});

describe("the PostgreSQL card", () => {
  it("states contract 1.1, which the envelope records", async () => {
    expect(a.card.contract).toBe("1.1");
    const { exit, envelope } = await go(
      "export default async () => sql`SELECT 1 AS one`",
    );
    expect(exit).toBe(EXIT.ok);
    expect(envelope.sources[0]!.contract).toBe("1.1");
  });

  it("serves parallel reads from a pool of sessions, one statement per session", () => {
    expect(a.card.features.concurrentStatements).toBe(false);
  });
});

describe("the guard refuses the card's side-effect routines in observe mode", () => {
  it("lets pg_advisory_lock through the read-only transaction when the guard is bypassed, and the lock outlives the rollback", async () => {
    // The adapter alone, with no bridge: this is why the routine is on the list.
    const b = await connectPostgres(reader);
    try {
      await b.execute("SELECT pg_advisory_lock(424201)::text AS locked", [], {
        maxRows: 1,
        timeoutMs: 5000,
      });
      expect(await advisoryLocks(424201)).toBe(1);
    } finally {
      await b.close();
    }
    await sleep(200);
    expect(await advisoryLocks(424201)).toBe(0);
  });

  it("refuses pg_advisory_lock before it is sent, so no lock is taken", async () => {
    const { exit, envelope } = await go(
      "export default async () => sql`SELECT pg_advisory_lock(424202)::text AS locked`",
    );
    expect(exit).toBe(EXIT.refused);
    expect(envelope.error).toMatchObject({
      code: "READ_ONLY",
      ref: "q1",
      message:
        "pg_advisory_lock is on the source's list of routines with side effects, which observe mode refuses",
    });
    expect(envelope.budget.statements.spent).toBe(0);
    expect(envelope.evidence[0]).toMatchObject({
      ref: "q1",
      statement: "SELECT pg_advisory_lock(424202)::text AS locked",
    });
    expect(envelope.evidence[0]!.rows).toBeUndefined();
    expect(await advisoryLocks(424202)).toBe(0);
  });

  it("refuses every routine on the list, called plainly and through pg_catalog", async () => {
    for (const name of a.card.guard.sideEffectRoutines) {
      for (const call of [
        `${name}(1)`,
        `pg_catalog.${name.toUpperCase()} (1)`,
      ]) {
        const { exit, envelope } = await go(
          `export default async () => sql\`SELECT ${call} AS x\``,
        );
        expect(exit, call).toBe(EXIT.refused);
        expect(envelope.error?.code, call).toBe("READ_ONLY");
        expect(envelope.budget.statements.spent, call).toBe(0);
      }
    }
  }, 60_000);

  it("refuses a DO block, whose body could call a listed routine", async () => {
    const { exit, envelope } = await go(
      "export default async () => sql`DO $$ BEGIN PERFORM pg_advisory_lock(424203); END $$`",
    );
    expect(exit).toBe(EXIT.refused);
    expect(envelope.error?.message).toBe(
      "DO is on the source's list of session statements, which observe mode refuses",
    );
    expect(await advisoryLocks(424203)).toBe(0);
  });

  it("refuses a listed routine in attribute notation, which the server runs as a call", async () => {
    const text = "SELECT (424204::bigint).pg_advisory_lock AS x";
    // The adapter alone shows that the server reads this as pg_advisory_lock(424204).
    const b = await connectPostgres(reader);
    try {
      await b.execute(text, [], { maxRows: 1, timeoutMs: 5000 });
      expect(await advisoryLocks(424204)).toBe(1);
    } finally {
      await b.close();
    }
    await sleep(200);
    const { exit, envelope } = await go(
      `export default async () => sql\`${text}\``,
    );
    expect(exit).toBe(EXIT.refused);
    expect(envelope.error?.message).toBe(
      "pg_advisory_lock is on the source's list of routines with side effects, which observe mode refuses",
    );
    expect(envelope.budget.statements.spent).toBe(0);
    expect(await advisoryLocks(424204)).toBe(0);
  });

  it("refuses a call after a non-breaking space and a $, which the server reads as a name, not a dollar quote", async () => {
    const text = "SELECT 1 AS \u00a0$q$, pg_advisory_lock(424205) AS b$q$";
    // The adapter alone shows that the server runs the call between the two names.
    const b = await connectPostgres(reader);
    try {
      const r = await b.execute(text, [], { maxRows: 1, timeoutMs: 5000 });
      expect(r.columns.map((c) => c.name)).toEqual(["\u00a0$q$", "b$q$"]);
      expect(await advisoryLocks(424205)).toBe(1);
    } finally {
      await b.close();
    }
    await sleep(200);
    const { exit, envelope } = await go(
      `export default async () => sql\`${text.replace(/\$/g, "\\$")}\``,
    );
    expect(exit).toBe(EXIT.refused);
    expect(envelope.error?.message).toBe(
      "pg_advisory_lock is on the source's list of routines with side effects, which observe mode refuses",
    );
    expect(await advisoryLocks(424205)).toBe(0);
  });

  it("refuses tablefunc's connectby, which runs a subquery given as its table name", async () => {
    const text =
      "SELECT * FROM connectby($$(SELECT pg_advisory_lock(424206)::text AS k, '1'::text AS p) s$$, 'k', 'p', '1', 0) AS t(k text, p text, level int)";
    await admin.query("CREATE EXTENSION IF NOT EXISTS tablefunc");
    try {
      // The adapter alone shows that the hidden call runs.
      const b = await connectPostgres(reader);
      try {
        await b.execute(text, [], { maxRows: 10, timeoutMs: 5000 });
        expect(await advisoryLocks(424206)).toBe(1);
      } finally {
        await b.close();
      }
      await sleep(200);
      const { exit, envelope } = await go(
        `export default async () => sql\`${text.replace(/\$/g, "\\$")}\``,
      );
      expect(exit).toBe(EXIT.refused);
      expect(envelope.error?.message).toBe(
        "connectby is on the source's list of routines with side effects, which observe mode refuses",
      );
      expect(await advisoryLocks(424206)).toBe(0);
    } finally {
      await admin.query("DROP EXTENSION IF EXISTS tablefunc");
    }
  });

  it("still runs a statement that only mentions a listed routine in a string", async () => {
    const { exit, envelope } = await go(
      "export default async () => sql`SELECT 'pg_advisory_lock(1)' AS note, $$pg_terminate_backend(1)$$ AS other`",
    );
    expect(exit).toBe(EXIT.ok);
    expect(envelope.result).toEqual([
      { note: "pg_advisory_lock(1)", other: "pg_terminate_backend(1)" },
    ]);
  });
});

describe("cancel by call", () => {
  it("cancels one statement by its call id while another, started at the same time, finishes", async () => {
    const t0 = performance.now();
    let slowAt = 0;
    let quickAt = 0;
    const slow = failure(
      a.execute("SELECT pg_sleep(5) AS slept", [], {
        maxRows: 1,
        timeoutMs: 20_000,
        callId: "q1",
      }),
    ).finally(() => (slowAt = performance.now()));
    const quick = a
      .execute(
        "SELECT pg_sleep(1.5)::text AS slept, pg_backend_pid() AS pid",
        [],
        { maxRows: 1, timeoutMs: 20_000, callId: "q2" },
      )
      .finally(() => (quickAt = performance.now()));
    // Both statements must be running before the cancel: an id that is not running yet is ignored.
    let running: { pid: number; query: string }[] = [];
    for (let i = 0; i < 100 && running.length < 2; i++) {
      running = (
        await admin.query(
          "SELECT pid, query FROM pg_stat_activity WHERE datname = current_database() AND usename = 'nf_reader' AND state = 'active' AND query LIKE 'SELECT pg_sleep(%'",
        )
      ).rows;
      if (running.length < 2) await sleep(50);
    }
    // The pool serves the two calls on two sessions at once.
    expect(new Set(running.map((r) => r.pid)).size).toBe(2);
    await a.cancel("q9"); // an id that is not running is ignored
    await a.cancel("q1");
    const e = await slow;
    expect(e).toMatchObject({ code: "TIMEOUT", sqlstate: "57014" });
    const r = await quick;
    expect(r.rows).toHaveLength(1);
    expect(running.find((x) => x.query.includes("pg_sleep(1.5)"))!.pid).toBe(
      r.rows[0]!.pid,
    );
    expect(slowAt).toBeLessThan(quickAt);
    // Run one after the other, the two would take 6.5 s.
    expect(quickAt - t0).toBeLessThan(4000);
  });

  it("gives a cancelled session back to the pool unharmed", async () => {
    const results = await Promise.all(
      [1, 2, 3, 4, 5, 6].map((n) =>
        a.execute(`SELECT ${n} AS n`, [], {
          maxRows: 1,
          timeoutMs: 5000,
          callId: `q${n}`,
        }),
      ),
    );
    expect(results.map((r) => r.rows[0]!.n)).toEqual([1, 2, 3, 4, 5, 6]);
  });
});

describe("error positions", () => {
  // Two characters outside the BMP before the error: each is one code point and two UTF-16 units.
  const text = "SELECT '😀😀' AS a, FROM order_lines";
  const codePoints = [...text.slice(0, text.indexOf("FROM"))].length + 1;

  it("counts code points, as PostgreSQL reports them under UTF-8", async () => {
    expect(
      (await admin.query("SELECT current_setting('server_encoding') AS e"))
        .rows[0].e,
    ).toBe("UTF8");
    const e = await failure(
      a.execute(text, [], { maxRows: 1, timeoutMs: 5000 }),
    );
    expect(e.code).toBe("SYNTAX");
    expect(e.position).toBe(codePoints);
    expect(e.position).not.toBe(text.indexOf("FROM") + 1);
    expect([...text][e.position! - 1]).toBe("F");
  });

  it("reaches the envelope unchanged", async () => {
    const { exit, envelope } = await go(
      "export default async () => sql`SELECT '😀😀' AS a, FROM order_lines`",
    );
    expect(exit).toBe(EXIT.query);
    expect(envelope.error).toMatchObject({
      code: "SYNTAX",
      position: codePoints,
    });
  });
});

describe("the ledger of applied tokens", () => {
  // The INSERT's id comes from the table, so it can be proposed again after it was applied, and its
  // token, which an INSERT binds to the statement, its parameters and its row count, is the same each run.
  const insert =
    "sql`INSERT INTO orders SELECT max(id) + 1, ${1}, DATE '2026-12-05', ${'ledger'} FROM orders`";
  const script = `export default async () => apply(await propose(${insert}))`;
  const inserted = async () =>
    (
      await admin.query(
        "SELECT count(*)::int AS n FROM orders WHERE status = 'ledger'",
      )
    ).rows[0].n as number;

  it("refuses in a second run a token that the first run applied", async () => {
    const runsDir = join(tmp, "runs");
    try {
      const proposed = await go(
        `export default async () => (await propose(${insert})).token`,
        { mode: "propose" },
      );
      const token = proposed.envelope.result as string;
      const first = await go(script, {
        mode: "apply",
        approve: [token],
        runsDir,
      });
      expect(first.exit).toBe(EXIT.ok);
      expect(await inserted()).toBe(1);

      const second = await go(script, {
        mode: "apply",
        approve: [token],
        runsDir,
      });
      expect(second.exit).toBe(EXIT.approval);
      expect(second.envelope.error?.message).toBe(
        `change ${token} was already applied in run ${first.envelope.run.id}`,
      );
      expect(second.envelope.changes).toEqual([
        expect.objectContaining({ token, applied: false }),
      ]);
      expect(await inserted()).toBe(1);

      const lines = readFileSync(join(runsDir, "ledger.jsonl"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      expect(lines.map((l) => [l.run, l.state])).toEqual([
        [first.envelope.run.id, "applying"],
        [first.envelope.run.id, "applied"],
      ]);
    } finally {
      await admin.query("DELETE FROM orders WHERE status = 'ledger'");
    }
  });
});
