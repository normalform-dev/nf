// The schemas in spec/ against what the code produces: the dialect cards of the fake and PostgreSQL
// adapters, the messages between the prelude and the host, and an example field note. Every bridge
// message of every unit test is also checked by bridge-capture.ts; this file makes sure each kind of
// message is among them, and that the checks can fail.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, describe, expect, it, vi } from "vitest";
import { connectPostgres } from "../../src/adapters/postgres/index.js";
import { EXIT } from "../../src/runtime/errors.js";
import { run } from "../../src/runtime/run.js";
import { fakeAdapter, opts } from "./fake.js";

// The PostgreSQL adapter builds its card when it signs on. This stand-in for node-postgres answers the
// sign-on query with a safe reader, and every other query with no rows, so the card is built without a server.
vi.mock("pg", async (importOriginal) => {
  const real = (await importOriginal<{ default: Record<string, unknown> }>())
    .default;
  const WHO = {
    user: "reader",
    superuser: false,
    version: "17.2",
    max_identifier_length: 63,
    server_program: false,
    write_files: false,
    read_files: false,
    create_schema: false,
    create_table: false,
    write_table: false,
  };
  class Pool {
    on() {
      return this;
    }
    async query(text: string) {
      return { rows: /current_user AS "user"/.test(text) ? [WHO] : [] };
    }
    async end() {}
  }
  return { default: { ...real, Pool, Client: Pool } };
});

const spec = (name: string) =>
  JSON.parse(
    readFileSync(new URL(`../../spec/${name}`, import.meta.url), "utf8"),
  );
const ajv = new Ajv2020({ strict: false, allErrors: true });
const validateCard = ajv.compile(spec("card.schema.json"));
const validateNote = ajv.compile(spec("note.schema.json"));
const errors = (v: { errors?: unknown }) => JSON.stringify(v.errors);

describe("card.schema.json", () => {
  it("accepts the fake adapter's cards, with and without a writer", () => {
    for (const writer of [false, true]) {
      const card = fakeAdapter("db", [], { writer }).card;
      expect(validateCard(card), errors(validateCard)).toBe(true);
    }
  });

  it("accepts the PostgreSQL adapter's cards, with and without a writer", async () => {
    for (const writer of [undefined, { user: "writer", password: "unused" }]) {
      const adapter = await connectPostgres({
        name: "pg",
        host: "127.0.0.1",
        ...(writer ? { writer } : {}),
      });
      // The stand-in answered, not a server that happens to listen on 127.0.0.1.
      expect([adapter.identity.user, adapter.card.version]).toEqual([
        "reader",
        "17.2",
      ]);
      expect(adapter.card.level).toBe(writer ? 3 : 2);
      expect(adapter.card.identifiers.maxBytes).toBe(63);
      expect(validateCard(adapter.card), errors(validateCard)).toBe(true);
      await adapter.close();
    }
  });

  it("accepts a card that offers extensions", () => {
    const card = {
      ...fakeAdapter("db", []).card,
      extensions: ["fake/visualExplain"],
    };
    expect(validateCard(card), errors(validateCard)).toBe(true);
  });

  it("refuses a card with a field missing, a field too many, or a malformed contract", () => {
    const card = fakeAdapter("db", []).card;
    const { guard: _guard, ...noGuard } = card;
    const { contract: _contract, ...noContract } = card;
    for (const bad of [
      noGuard,
      noContract,
      { ...card, contract: "1" },
      { ...card, contract: "v1.0" },
      { ...card, dialect: "fake" },
      { ...card, guard: { sideEffectRoutines: [] } },
      { ...card, guard: { ...card.guard, extra: [] } },
      { ...card, features: { ...card.features, readOnly: "session" } },
      { ...card, extensions: ["visualExplain"] },
      { ...card, level: 4 },
    ])
      expect(validateCard(bad), JSON.stringify(bad)).toBe(false);
  });
});

describe("bridge.schema.json", () => {
  const tmp = mkdtempSync(join(tmpdir(), "nf-schemas-"));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  const bridge = globalThis.__nfBridge;
  const ORDERS = {
    match: /FROM orders/,
    rows: [
      { id: 1, status: "open" },
      { id: 2, status: "shipped" },
    ],
    estimate: 2,
  };
  const BROKEN = {
    match: /FROM nowhere/,
    error: {
      code: "UNKNOWN_TABLE" as const,
      message: 'relation "nowhere" does not exist',
      sqlstate: "42P01",
    },
  };
  const WRITE = [
    { match: /^DELETE FROM orders/, rows: [{ id: 1, status: "open" }] },
  ];
  const del = "propose(sql`DELETE FROM orders WHERE id = ${1}`)";

  it("records and checks one message of every kind", async () => {
    const before = bridge.exchanges.length;
    // Reads: rows, the catalog, describe, explain, every fragment, a failed call, phase, log, budget and save.
    const reads = await run(
      opts(
        `export default async () => {
      phase("read");
      log("reading");
      const total = budget.statements.total;
      const rows = await sql\`SELECT \${sql.id("orders", "status")}, \${sql.bucket("month", sql\`created\`)}, \${sql.decimal(sql\`price\`, 2)} FROM orders WHERE id IN \${[1, 2]} \${sql.limit(2)}\`;
      const tables = await catalog.tables();
      const columns = await sql\`SELECT id FROM orders\`.describe();
      const plan = await sql\`SELECT id FROM orders\`.opts({ label: "plan" }).explain();
      const missing = await parallel([() => sql\`SELECT 1 FROM nowhere\`]);
      await save("orders", rows);
      return { total, rows: rows.length, tables: tables.length, columns: columns.length, estimate: plan.estimatedRows, missing };
    }`,
        fakeAdapter("db", [ORDERS, BROKEN]),
        { runsDir: tmp },
      ),
    );
    expect(reads.exit, JSON.stringify(reads.envelope.error)).toBe(EXIT.ok);

    // A change: proposed to learn its token, then proposed again and applied with the token approved.
    const proposed = await run(
      opts(
        `export default async () => ${del}`,
        fakeAdapter("db", WRITE, { writer: true }),
        { mode: "propose" },
      ),
    );
    expect(proposed.exit, JSON.stringify(proposed.envelope.error)).toBe(
      EXIT.ok,
    );
    const token = proposed.envelope.changes[0]!.token;
    const applied = await run(
      opts(
        `export default async () => apply(await ${del})`,
        fakeAdapter("db", WRITE, { writer: true }),
        { mode: "apply", approve: [token] },
      ),
    );
    expect(applied.exit, JSON.stringify(applied.envelope.error)).toBe(EXIT.ok);

    // Refusals: a stop with a ref (propose in observe mode), and a save refused before any call has a ref.
    expect(
      (
        await run(
          opts(
            `export default async () => ${del}`,
            fakeAdapter("db", WRITE, { writer: true }),
          ),
        )
      ).exit,
    ).toBe(EXIT.refused);
    expect(
      (
        await run(
          opts(
            `export default async () => save("x", [{ a: 1 }])`,
            fakeAdapter("db", []),
          ),
        )
      ).exit,
    ).toBe(EXIT.refused);

    const mine = bridge.exchanges.slice(before);
    expect(mine.flatMap((x) => x.errors)).toEqual([]);
    const defs = new Set(mine.flatMap((x) => x.defs));
    for (const def of [
      "infoRequest",
      "infoAnswer",
      "budgetRequest",
      "budgetAnswer",
      "phaseRequest",
      "logRequest",
      "callRequest",
      "rowsAnswer",
      "describeAnswer",
      "explainAnswer",
      "proposeAnswer",
      "applyAnswer",
      "saveRequest",
      "saveAnswer",
      "errorAnswer",
    ])
      expect(defs, def).toContain(def);
    const kinds = new Set(
      mine
        .filter((x) => x.op === "call")
        .map((x) => (x.request as { kind: string }).kind),
    );
    expect([...kinds].sort()).toEqual([
      "apply",
      "catalog",
      "describe",
      "explain",
      "propose",
      "sql",
    ]);
    // The meta read has no sources connected, so its cards are null.
    expect(
      mine.some(
        (x) =>
          x.op === "info" &&
          (x.answer as { sources: { card: unknown }[] }).sources[0]!.card ===
            null,
      ),
    ).toBe(true);
    const errs = mine
      .filter((x) => x.defs.includes("errorAnswer"))
      .map(
        (x) => (x.answer as { error: { stop: boolean; ref?: string } }).error,
      );
    expect(errs).toContainEqual(
      expect.objectContaining({
        code: "UNKNOWN_TABLE",
        stop: false,
        ref: expect.stringMatching(/^q\d+$/),
      }),
    );
    expect(errs).toContainEqual(
      expect.objectContaining({
        code: "REFUSED",
        stop: true,
        ref: expect.stringMatching(/^q\d+$/),
      }),
    );
    expect(errs).toContainEqual(
      expect.not.objectContaining({ ref: expect.anything() }),
    );
  });

  it("refuses an answer that does not fit its kind of call", () => {
    const sqlCall = {
      kind: "sql",
      source: "db",
      parts: ["SELECT 1"],
      options: { phase: null },
    };
    const rows = {
      ref: "q1",
      label: "SELECT 1",
      columns: [{ name: "x", type: "integer", nativeType: null }],
      rows: [{ x: 1 }],
      truncated: false,
      source: "db",
      elapsedMs: 0,
      cached: false,
    };
    expect(bridge.check("call", sqlCall, rows).errors).toEqual([]);
    expect(
      bridge.check("call", sqlCall, { columns: rows.columns }).errors,
    ).not.toEqual([]);
    const { cached: _cached, ...uncached } = rows;
    expect(bridge.check("call", sqlCall, uncached).errors).not.toEqual([]);
    expect(
      bridge.check(
        "call",
        { ...sqlCall, parts: [{ f: "limit", args: ["5"] }] },
        rows,
      ).errors,
    ).not.toEqual([]);
    expect(
      bridge.check("call", sqlCall, { error: { code: "SYNTAX", message: "x" } })
        .errors,
    ).not.toEqual([]);
    expect(
      bridge.check("call", { ...sqlCall, kind: "drop" }, rows).errors,
    ).not.toEqual([]);
    expect(bridge.check("teleport", "").errors).not.toEqual([]);
  });
});

describe("note.schema.json", () => {
  const note = {
    id: "note_1f2e3d4c",
    source: "shop",
    subject: { schema: "public", table: "orders", column: "status" },
    text: "status 'R' means returned; it is set by the returns process, not by the order screen.",
    evidence: ["q2", "q5"],
    status: "proposed",
    run: "2026-12-05T08-00-00Z-ab12",
    accepted_by: null,
    accepted_at: null,
    columns_digest:
      "0f343b0931126a20f133d67c2b018a3b5e1a7a6f5b5b8e6a1d2c3b4a59687766",
  };

  it("accepts an example note, proposed and accepted", () => {
    expect(validateNote(note), errors(validateNote)).toBe(true);
    const accepted = {
      ...note,
      status: "accepted",
      accepted_by: "adam",
      accepted_at: "2026-12-05T09:30:00Z",
    };
    expect(validateNote(accepted), errors(validateNote)).toBe(true);
    const tableNote = {
      ...note,
      subject: { schema: "public", table: "orders" },
    };
    expect(validateNote(tableNote), errors(validateNote)).toBe(true);
  });

  it("refuses a note that is accepted by nobody, has no evidence, or has a malformed digest", () => {
    for (const bad of [
      { ...note, status: "accepted" },
      { ...note, accepted_by: "adam", accepted_at: "2026-12-05T09:30:00Z" },
      { ...note, status: "archived" },
      { ...note, evidence: [] },
      { ...note, evidence: ["2"] },
      { ...note, columns_digest: "abc" },
      { ...note, subject: { table: "orders" } },
      { ...note, author: "agent" },
    ])
      expect(validateNote(bad), JSON.stringify(bad)).toBe(false);
  });
});
