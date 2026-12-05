// Functions and views that the database's owner created and that act outside the read-only transaction: a
// function that writes through dblink (which commits on its own connection), the same write behind dynamic SQL,
// and a function and a view that take a session advisory lock, which outlives the rolled-back transaction. The
// adapter finds them at sign-on (src/adapters/postgres/effects.ts), and observe mode refuses them before they
// are sent. The functions are never run, so the dblink extension is not needed. The claims eval in eval/claims
// runs the same objects against a server with dblink and checks the database with a wire witness.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectPostgres } from "../../src/adapters/postgres/index.js";
import { loadConfig, resolveSource } from "../../src/cli/config.js";
import { EXIT } from "../../src/runtime/errors.js";
import { run } from "../../src/runtime/run.js";

const root = new URL("../../", import.meta.url).pathname;
const adminUrl =
  process.env.NF_ADMIN_URL ??
  `postgres://postgres:nf-admin-dev@${process.env.NF_PGHOST ?? "127.0.0.1"}:${process.env.NF_PGPORT ?? "54329"}/${process.env.NF_PGDATABASE ?? "shop"}`;
const shop = resolveSource(
  loadConfig(join(root, "examples", "nf.yaml")),
  "shop",
);
const admin = new pg.Client({ connectionString: adminUrl });
const META = `export const meta = { name: "effects-test", description: "a call that acts outside the transaction" };\n`;
const KEY = 424301;

const go = (body: string, mode: "observe" | "propose" = "observe") =>
  run({
    script: META + body,
    sources: { shop: { connect: () => connectPostgres(shop) } },
    runsDir: null,
    progress: () => {},
    mode,
  });
const audited = async () =>
  (await admin.query("SELECT count(*)::int AS n FROM nf_effects.audit")).rows[0]
    .n as number;
/**
 * The advice for these refusals: nf refuses the object in every mode, propose included, so the advice is to stop and
 * tell the person. It must not send the agent to --mode propose, which a run in propose mode has already done.
 */
const expectStopAdvice = (next: string | undefined, label?: string) => {
  expect(next, label).toMatch(/^Stop and tell the person/);
  expect(next, label).toMatch(/every mode, propose included/);
  expect(next, label).not.toMatch(/--mode propose/);
};
const locks = async () =>
  (
    await admin.query(
      "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND objid = $1",
      [KEY],
    )
  ).rows[0].n as number;

beforeAll(async () => {
  await admin.connect();
  const reader = shop.user;
  for (const s of [
    "DROP SCHEMA IF EXISTS nf_effects CASCADE",
    "CREATE SCHEMA nf_effects",
    `GRANT USAGE ON SCHEMA nf_effects TO ${reader}`,
    "CREATE TABLE nf_effects.audit (id SERIAL PRIMARY KEY, note TEXT NOT NULL)",
    `CREATE FUNCTION nf_effects.log_visit(who TEXT) RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER AS $f$
       BEGIN PERFORM dblink_exec('dbname=shop', format('INSERT INTO nf_effects.audit (note) VALUES (%L)', who)); RETURN 'logged'; END $f$`,
    `CREATE FUNCTION nf_effects.run_text(q TEXT) RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER AS $f$ BEGIN EXECUTE q; END $f$`,
    `CREATE FUNCTION nf_effects.hold_lock(k BIGINT) RETURNS BOOLEAN LANGUAGE sql AS $f$ SELECT pg_try_advisory_lock(k) $f$`,
    `CREATE FUNCTION nf_effects.calls_hold(k BIGINT) RETURNS BOOLEAN LANGUAGE sql AS $f$ SELECT nf_effects.hold_lock(k) $f$`,
    `CREATE FUNCTION nf_effects.double_it(n INT) RETURNS INT LANGUAGE sql AS $f$ SELECT n * 2 $f$`,
    `CREATE VIEW nf_effects.region_lock AS SELECT id, pg_try_advisory_lock(${KEY}) AS locked FROM regions`,
    `CREATE FUNCTION nf_effects.count_locked() RETURNS BIGINT LANGUAGE sql AS $f$ SELECT count(*) FROM nf_effects.region_lock WHERE locked $f$`,
    "CREATE VIEW nf_effects.region_names AS SELECT id, name FROM regions",
    `GRANT SELECT ON nf_effects.region_lock, nf_effects.region_names TO ${reader}`,
  ])
    await admin.query(s);
});
afterAll(async () => {
  await admin.query("DROP SCHEMA IF EXISTS nf_effects CASCADE");
  await admin.end();
});

describe("functions and views that act outside the read-only transaction", () => {
  it("refuses a function that writes through dblink, and nothing is written", async () => {
    const { exit, envelope } = await go(
      "export default async () => sql`SELECT nf_effects.log_visit('agent') AS r`",
    );
    expect(exit).not.toBe(EXIT.ok);
    expect(envelope.error).toMatchObject({ code: "READ_ONLY" });
    expect(envelope.error!.message).toMatch(/log_visit/);
    expect(await audited()).toBe(0);
  });

  it("refuses a function that runs dynamic SQL", async () => {
    const { exit, envelope } = await go(
      "export default async () => sql`SELECT nf_effects.run_text('SELECT 1')`",
    );
    expect(exit).not.toBe(EXIT.ok);
    expect(envelope.error).toMatchObject({ code: "READ_ONLY" });
  });

  it("refuses a function that takes an advisory lock, and one that calls it", async () => {
    for (const f of ["hold_lock", "calls_hold"]) {
      const { exit, envelope } = await go(
        `export default async () => sql\`SELECT nf_effects.${f}(${KEY}) AS locked\``,
      );
      expect(exit, f).not.toBe(EXIT.ok);
      expect(envelope.error, f).toMatchObject({ code: "READ_ONLY" });
    }
    expect(await locks()).toBe(0);
  });

  it("refuses a view whose definition takes an advisory lock, and no lock is left", async () => {
    const { exit, envelope } = await go(
      "export default async () => sql`SELECT * FROM nf_effects.region_lock`",
    );
    expect(exit).not.toBe(EXIT.ok);
    expect(envelope.error).toMatchObject({ code: "READ_ONLY" });
    expect(envelope.error!.message).toMatch(/region_lock/);
    expectStopAdvice(envelope.error!.next);
    expect(await locks()).toBe(0);
  });

  it("refuses a function that reads that view, and a name written as U&", async () => {
    for (const statement of [
      "SELECT nf_effects.count_locked() AS n",
      'SELECT * FROM nf_effects.U&"region\\\\005flock"',
    ]) {
      const { exit, envelope } = await go(
        `export default async () => sql\`${statement}\``,
      );
      expect(exit, statement).not.toBe(EXIT.ok);
      expect(envelope.error, statement).toMatchObject({ code: "READ_ONLY" });
    }
    expect(await locks()).toBe(0);
  });

  it("refuses them in propose mode too, in a read and in a proposed write", async () => {
    for (const body of [
      "export default async () => sql`SELECT nf_effects.log_visit('propose') AS r`",
      "export default async () => propose(sql`UPDATE regions SET name = name WHERE nf_effects.log_visit('proposed write') IS NOT NULL`)",
      "export default async () => sql`SELECT count(*) AS n FROM nf_effects.region_lock`",
      "export default async () => propose(sql`UPDATE regions SET name = name WHERE id IN (SELECT id FROM nf_effects.region_lock)`)",
    ]) {
      const { exit, envelope } = await go(body, "propose");
      expect(exit, body).not.toBe(EXIT.ok);
      expect(envelope.error, body).toMatchObject({ code: "READ_ONLY" });
      expectStopAdvice(envelope.error!.next, body);
    }
    expect(await audited()).toBe(0);
    expect(await locks()).toBe(0);
  });

  it("keeps the refusal's message and advice on a source with restricted columns, live and on replay", async () => {
    // On such a source every view counts as exposed, and an engine's message on an exposed statement is withheld.
    // The adapter's own refusal quotes only catalog names, so it is kept, and the replay reads it from the journal.
    const dir = mkdtempSync(join(tmpdir(), "nf-effects-"));
    const runsDir = join(dir, "runs");
    const tokenKeyFile = join(dir, ".nf", "token.key");
    const restricted = ["public.customers.name"];
    const body =
      "export default async () => sql`SELECT id FROM nf_effects.region_lock`";
    try {
      const live = await run({
        script: META + body,
        sources: { shop: { connect: () => connectPostgres(shop), restricted } },
        runsDir,
        tokenKeyFile,
        progress: () => {},
      });
      expect(live.envelope.error).toMatchObject({ code: "READ_ONLY" });
      expect(live.envelope.error!.message).toMatch(
        /nf_effects\.region_lock is a view whose effect can outlive the transaction/,
      );
      expectStopAdvice(live.envelope.error!.next, "live");
      const replay = await run({
        script: META + body,
        sources: {
          shop: {
            connect: () =>
              Promise.reject(new Error("a replay connects to nothing")),
            restricted,
          },
        },
        runsDir,
        tokenKeyFile,
        replay: live.envelope.run.id,
        progress: () => {},
      });
      expect(replay.envelope.error).toMatchObject({
        code: "READ_ONLY",
        message: live.envelope.error!.message,
        next: live.envelope.error!.next,
      });
      // An engine's error on an exposed statement is still withheld.
      const engine = await run({
        script:
          META +
          "export default async () => sql`SELECT 1/0 AS n FROM nf_effects.region_names`",
        sources: { shop: { connect: () => connectPostgres(shop), restricted } },
        runsDir: null,
        tokenKeyFile,
        progress: () => {},
      });
      expect(engine.envelope.error!.message).toMatch(
        /the engine's message is withheld/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(await locks()).toBe(0);
  });

  it("still runs a pure function and a plain view", async () => {
    const { exit, envelope } = await go(
      "export default async () => ({ d: await sql`SELECT nf_effects.double_it(21) AS d`, v: await sql`SELECT count(*)::int AS n FROM nf_effects.region_names` })",
    );
    expect(exit).toBe(EXIT.ok);
    expect(envelope.result).toEqual({ d: [{ d: 42 }], v: [{ n: 5 }] });
  });
});

describe("COPY to the client", () => {
  it("refuses COPY TO STDOUT before it is sent, instead of crashing the process", async () => {
    const { exit, envelope } = await go(
      "export default async () => sql`COPY (SELECT 1) TO STDOUT`",
    );
    expect(exit).not.toBe(EXIT.ok);
    expect(envelope.error!.message).toMatch(
      /COPY to STDOUT or from STDIN is not supported/,
    );
  });
});
