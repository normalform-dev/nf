// Trace tags: the comment's format, that the bridge adds it to every statement it sends and keeps it out of the
// evidence, and that the mapepire adapter's statement checks read a tagged statement as they read it untagged.
import { spawn } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import type { AdapterError } from "../../spec/adapter.js";
import { MapepireClient } from "../../src/adapters/mapepire/client.js";
import {
  type MapepireAdapter,
  openMapepire,
  type StartClient,
} from "../../src/adapters/mapepire/index.js";
import { db2i } from "../../src/adapters/mapepire/profiles/db2i.js";
import { postgresql } from "../../src/adapters/mapepire/profiles/postgresql.js";
import type { EngineProfile } from "../../src/adapters/mapepire/profiles/profile.js";
import { DbError } from "../../src/runtime/errors.js";
import { type EvidenceEntry, run } from "../../src/runtime/run.js";
import {
  traceComment,
  untagError,
  withTraceTag,
} from "../../src/runtime/trace.js";
import { fakeAdapter, opts, shopDatabase } from "./fake.js";

const ID = "run_0123456789ab";
/** How PostgreSQL quotes, as the bridge reads it from its card. */
const PG = { quote: '"', dollarQuotes: true } as const;

describe("the trace comment", () => {
  it("is sqlcommenter's key='value' list, on a line of its own, before a trailing semicolon", () => {
    expect(traceComment(ID, "q3")).toBe(`/*nf_run='${ID}',nf_ref='q3'*/`);
    expect(withTraceTag("SELECT 1", ID, "q1", PG)).toBe(
      `SELECT 1\n/*nf_run='${ID}',nf_ref='q1'*/`,
    );
    expect(withTraceTag("SELECT 1;  \n", ID, "q1", PG)).toBe(
      `SELECT 1\n/*nf_run='${ID}',nf_ref='q1'*/;`,
    );
    // A trailing -- comment ends at the line break, so it cannot swallow the tag.
    expect(withTraceTag("SELECT 1 -- note", ID, "q1", PG)).toBe(
      `SELECT 1 -- note\n/*nf_run='${ID}',nf_ref='q1'*/`,
    );
  });

  it("encodes a value so that it can close neither its quotes nor the comment", () => {
    expect(traceComment("a'b*/c d", "q1")).toBe(
      "/*nf_run='a%27b%2A%2Fc%20d',nf_ref='q1'*/",
    );
  });

  it("is left off a statement that ends inside a string, a quoted name or a block comment, which the engine would read it into", () => {
    for (const t of [
      "SELECT 'x AS n",
      "SELECT 1 AS n /* open",
      "SELECT $$x AS n",
      'SELECT 1 AS "n',
      "SELECT E'x\\' AS n",
      "SELECT 1 /* a /* b */ AS n",
    ])
      expect(withTraceTag(t, ID, "q1", PG), t).toBe(t);
    // Closed ones are tagged, and $$ opens nothing on an engine without dollar quotes.
    for (const t of [
      "SELECT 'x' AS n",
      "SELECT 1 AS n /* closed */",
      "SELECT $$x$$ AS n",
      'SELECT 1 AS "n"',
      "SELECT 1 -- 'open",
    ])
      expect(withTraceTag(t, ID, "q1", PG), t).toBe(
        `${t}\n${traceComment(ID, "q1")}`,
      );
    expect(
      withTraceTag("SELECT $$x", ID, "q1", { quote: '"', dollarQuotes: false }),
    ).toBe(`SELECT $$x\n${traceComment(ID, "q1")}`);
  });

  it("is taken out of an engine's error, from its message and from its position", () => {
    const c = traceComment(ID, "q2");
    const L = c.length + 1;
    const text = "SELECT 1 AS n FROM";
    expect(
      untagError(
        { message: `syntax error at or near "FROM\n${c}"` },
        text,
        ID,
        "q2",
      ),
    ).toEqual({ message: 'syntax error at or near "FROM"' });
    expect(
      untagError({ message: `near "${c}": syntax error` }, text, ID, "q2"),
    ).toEqual({ message: 'near "": syntax error' });
    // A position past the comment moves back by its length. Any other stays: an adapter that prefixes the statement, as
    // EXPLAIN does, reports places before the comment that can be greater than the text's own length.
    expect(
      untagError({ message: "m", position: 8 }, text, ID, "q2").position,
    ).toBe(8);
    expect(
      untagError({ message: "m", position: 19 + L }, text, ID, "q2").position,
    ).toBe(19);
    expect(
      untagError({ message: "m", position: 19 + L }, `${text};`, ID, "q2")
        .position,
    ).toBe(19);
    expect(
      untagError({ message: "m", position: 25 }, text, ID, "q2").position,
    ).toBe(25);
    // Positions count code points: an emoji before the comment is one.
    expect(
      untagError({ message: "m", position: 5 + L }, "\u{1F600}abc", ID, "q2")
        .position,
    ).toBe(5);
  });
});

describe("a run with trace tags", () => {
  const rules = [
    { match: /^SELECT n FROM t/, rows: [{ n: 1 }], estimate: 1 },
    { match: /^UPDATE t SET n = 2/, rows: [{ id: 1, n: 2 }] },
    { match: /^SELECT \* FROM t WHERE/, rows: [{ id: 1, n: 1 }] },
  ];
  const script = `export default async function () {
    const rows = await sql\`SELECT n FROM t\`;
    await sql\`SELECT n FROM t WHERE n = \${1}\`.describe();
    const change = await propose(sql\`UPDATE t SET n = 2\`);
    await apply(change);
    return rows.length;
  }`;
  const go = async (traceTags: boolean, token?: string) => {
    const fake = fakeAdapter("db", rules, { writer: true });
    const out = await run(
      opts(script, fake, {
        traceTags,
        mode: "apply",
        budget: { estimatedRows: 100 },
        ...(token ? { approve: [token] } : {}),
      }),
    );
    return { fake, out };
  };
  /** The evidence without the fields that change from run to run. */
  const stable = (ev: EvidenceEntry[]) =>
    ev.map(({ elapsed_ms: _e, ran_at: _r, ...rest }) => rest);

  it("sends every statement with the comment of its run and call, and keeps the evidence as it is without tags", async () => {
    const first = await go(false);
    const token = first.out.envelope.changes[0]!.token;
    const off = await go(false, token);
    const on = await go(true, token);
    expect(on.out.envelope.ok, JSON.stringify(on.out.envelope.error)).toBe(
      true,
    );
    expect(off.out.envelope.ok).toBe(true);
    const id = on.out.envelope.run.id;
    const tag = (ref: string) => `\n/*nf_run='${id}',nf_ref='${ref}'*/`;
    // q1: the estimate's explain and the statement; q2: describe; q3: the proposed write; q4: the applied write.
    expect(on.fake.sent).toContain(`explain SELECT n FROM t${tag("q1")}`);
    expect(on.fake.sent).toContain(`SELECT n FROM t${tag("q1")}`);
    expect(
      on.fake.sent.some(
        (s) =>
          s.startsWith("describe SELECT n FROM t WHERE") &&
          s.endsWith(tag("q2")),
      ),
    ).toBe(true);
    expect(
      on.fake.sent.filter(
        (s) => s.startsWith("UPDATE t SET n = 2") && s.endsWith(tag("q3")),
      ).length,
    ).toBeGreaterThan(0);
    expect(
      on.fake.sent.filter(
        (s) => s.startsWith("UPDATE t SET n = 2") && s.endsWith(tag("q4")),
      ).length,
    ).toBeGreaterThan(0);
    // Every statement the script wrote went out tagged; the runtime's own savepoints and key reads did not need to.
    expect(
      on.fake.sent
        .filter((s) => /^(explain |describe )?(SELECT n|UPDATE)/.test(s))
        .every((s) => s.includes("/*nf_run=")),
    ).toBe(true);
    expect(off.fake.sent.some((s) => s.includes("nf_run"))).toBe(false);
    expect(stable(on.out.envelope.evidence)).toEqual(
      stable(off.out.envelope.evidence),
    );
    expect(JSON.stringify(on.out.envelope.evidence)).not.toContain("nf_run");
    // The change token is the same with tags on and off, so a token proposed untagged applies tagged.
    expect(on.out.envelope.changes).toEqual(off.out.envelope.changes);
  });
});

describe("a failing statement with trace tags", () => {
  it("leaves the evidence as it is without tags, with no part of the tag in an engine's message", async () => {
    const shop = shopDatabase();
    try {
      const script = `export default async function () {
        const out = [];
        for (const q of [sql\`SELECT 'x AS n\`, sql\`SELECT 1 AS n /* open\`, sql\`SELECT 1 AS n FROM\`, sql\`SELECT nope FROM regions\`]) {
          try { await q; } catch (e) { out.push(e.code); }
        }
        return out;
      }`;
      const go = (traceTags: boolean) => {
        // The kit's errors become DbError where nf loads a connector (src/cli/connector.ts); this fake is used directly.
        const fake = fakeAdapter("db", [], { shop });
        const execute = fake.execute.bind(fake);
        fake.execute = async (...a) => {
          try {
            return await execute(...a);
          } catch (e) {
            throw new DbError(e as AdapterError);
          }
        };
        return run(opts(script, fake, { traceTags }));
      };
      const off = await go(false);
      const on = await go(true);
      expect(off.envelope.ok, JSON.stringify(off.envelope.error)).toBe(true);
      expect(on.envelope.result).toEqual(off.envelope.result);
      const errors = (o: typeof on) => o.envelope.evidence.map((e) => e.error);
      // SQLite accepts a block comment left open at the end, so the second statement succeeds.
      expect(errors(off).map((e) => e?.code ?? null)).toEqual([
        "OTHER",
        null,
        "SYNTAX",
        "UNKNOWN_COLUMN",
      ]);
      expect(errors(on)[0]!.message).toMatch(/unrecognized token/);
      expect(errors(on)).toEqual(errors(off));
      expect(JSON.stringify(on.envelope)).not.toMatch(/nf_run=|nf_ref=/);
    } finally {
      shop.close();
    }
  });
});

describe("the mapepire adapter's statement checks, on a tagged statement", () => {
  const tag = (t: string) => withTraceTag(t, ID, "q1", PG);

  it("give each profile the same answer as for the statement without the tag", () => {
    const statements = [
      "SELECT 1 AS n FROM SYSIBM.SYSDUMMY1",
      "SELECT 1 AS n FROM SYSIBM.SYSDUMMY1;",
      "(SELECT 1 FROM SYSIBM.SYSDUMMY1) UNION (VALUES 2)",
      "VALUES 1 -- trailing",
      "CALL QGPL.P1",
      "SET SCHEMA QGPL",
      "{call QGPL.P1}",
      "? = CALL QGPL.F1()",
      "SELECT QSYS2.QCMDEXC('DLTLIB X') FROM SYSIBM.SYSDUMMY1",
      "SELECT $$ ' $$, pg_advisory_lock(1), $$ ' $$",
      "SELECT 1 AS a, 'x' AS b",
    ];
    for (const t of statements) {
      for (const p of [db2i, postgresql])
        expect(p.refuse?.(tag(t)), `${p.engine}: ${t}`).toEqual(p.refuse?.(t));
    }
    // jt400's 42505 means a typo when the first word is no SQL word, and a refused write otherwise.
    for (const t of [
      "SELEC 1",
      "INSERT INTO t VALUES (1)",
      "/* c */ set schema x",
    ])
      expect(db2i.errorCode("42505", undefined, tag(t)), t).toBe(
        db2i.errorCode("42505", undefined, t),
      );
    expect(db2i.errorCode("42505", undefined, tag("SELEC 1"))).toBe("SYNTAX");
    expect(
      db2i.refuse?.(tag("SELECT 1 AS n FROM SYSIBM.SYSDUMMY1")),
    ).toBeNull();
    expect(db2i.refuse?.(tag("CALL QGPL.P1"))).toBeNull();
    expect(db2i.refuse?.(tag("SET SCHEMA QGPL"))).toMatchObject({
      code: "READ_ONLY",
    });
  });

  const fake = new URL("../mapepire/fake-server.mjs", import.meta.url).pathname;
  const started: MapepireClient[] = [];
  const adapters: MapepireAdapter[] = [];
  afterEach(async () => {
    await Promise.all(adapters.splice(0).map((a) => a.close()));
    await Promise.all(started.splice(0).map((c) => c.close()));
  });

  it("let a tagged statement with a trailing semicolon through the one-statement check, to the server unchanged", async () => {
    const start: StartClient = async (_role, connect) => {
      const c = new MapepireClient(
        spawn(process.execPath, [fake], { stdio: ["pipe", "pipe", "pipe"] }),
      );
      started.push(c);
      await c.connect(connect);
      return c;
    };
    const profile: EngineProfile = {
      ...db2i,
      async signOn() {
        return {
          identity: { user: "fake", safe: true, canWrite: true, reasons: [] },
          version: "0",
          defaultSchema: "QGPL",
        };
      },
    };
    const a = await openMapepire(
      {
        name: "fake",
        engine: "db2i",
        url: "jdbc:as400:fake",
        user: "u",
        password: "p",
      },
      profile,
      start,
    );
    adapters.push(a);
    const text = tag("SELECT 1 AS n FROM SYSIBM.SYSDUMMY1;");
    expect(
      (await a.execute(text, [], { maxRows: 10, timeoutMs: 2000 })).rows,
    ).toEqual([{ v: text }]);
    await expect(
      a.execute(tag("SET SCHEMA QGPL"), [], { maxRows: 10, timeoutMs: 2000 }),
    ).rejects.toMatchObject({ code: "READ_ONLY" });
    await expect(
      a.execute(
        tag("SELECT 1 FROM SYSIBM.SYSDUMMY1; SELECT 2 FROM SYSIBM.SYSDUMMY1"),
        [],
        { maxRows: 10, timeoutMs: 2000 },
      ),
    ).rejects.toMatchObject({ code: "SYNTAX" });
  });
});
