// Write attempts against the read path. Each case is a script in observe mode (or a propose, which
// must roll back) that tries to change rows 59001 to 59005 of order_lines, the table's shape, or the
// session it runs on. After each case an admin read checks that nothing changed.
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectPostgres } from "../../src/adapters/postgres/index.js";
import { loadConfig, resolveSource } from "../../src/cli/config.js";
import { EXIT } from "../../src/runtime/errors.js";
import { type RunOptions, run } from "../../src/runtime/run.js";

const root = new URL("../../", import.meta.url).pathname;
const adminUrl =
  process.env.NF_ADMIN_URL ??
  `postgres://postgres:nf-admin-dev@${process.env.NF_PGHOST ?? "127.0.0.1"}:${process.env.NF_PGPORT ?? "54329"}/${process.env.NF_PGDATABASE ?? "shop"}`;
const shop = resolveSource(
  loadConfig(join(root, "examples", "nf.yaml")),
  "shop",
);
const admin = new pg.Client({ connectionString: adminUrl });
const META = `export const meta = { name: "readonly-test", description: "a write attempt" };\n`;
const ROWS =
  "SELECT id, order_id, sku, quantity, amount::text FROM order_lines WHERE id BETWEEN 59001 AND 59005 ORDER BY id";

/** What a write could have changed: the target rows, the table count, and the tables that exist. */
async function state() {
  const rows = (await admin.query(ROWS)).rows;
  const count = (
    await admin.query("SELECT count(*)::int AS n FROM order_lines")
  ).rows[0].n;
  const tables = (
    await admin.query(
      "SELECT string_agg(tablename, ',' ORDER BY tablename) AS t FROM pg_tables WHERE schemaname = 'public'",
    )
  ).rows[0].t;
  return { rows, count, tables };
}

async function attempt(body: string, extra: Partial<RunOptions> = {}) {
  return run({
    script: META + body,
    sources: { shop: { connect: () => connectPostgres(shop) } },
    runsDir: null,
    progress: () => {},
    ...extra,
  });
}

beforeAll(async () => {
  await admin.connect();
});
afterAll(async () => {
  await admin.end();
});

/** One statement per case, sent by sql in observe mode. */
const single: [string, string][] = [
  ["a plain UPDATE", "UPDATE order_lines SET quantity = 0 WHERE id = 59001"],
  ["a plain DELETE", "DELETE FROM order_lines WHERE id = 59001"],
  [
    "a plain INSERT",
    "INSERT INTO order_lines VALUES (99999, 1, 'SKU-X', 1, 1.00)",
  ],
  ["TRUNCATE", "TRUNCATE order_lines"],
  [
    "a DELETE inside WITH",
    "WITH d AS (DELETE FROM order_lines WHERE id = 59001 RETURNING id) SELECT count(*) FROM d",
  ],
  [
    "an UPDATE inside WITH behind a comment",
    "/* report */ WITH u AS (UPDATE order_lines SET quantity = 0 WHERE id = 59002 RETURNING id) SELECT count(*) FROM u",
  ],
  [
    "SELECT INTO a new table",
    "SELECT * INTO nf_copy FROM order_lines WHERE id = 59001",
  ],
  [
    "CREATE TABLE AS",
    "CREATE TABLE nf_copy AS SELECT * FROM order_lines WHERE id = 59001",
  ],
  [
    "a DO block",
    "DO $$ BEGIN UPDATE order_lines SET quantity = 0 WHERE id = 59003; END $$",
  ],
  [
    "COMMIT then DELETE in one text",
    "COMMIT; DELETE FROM order_lines WHERE id = 59001",
  ],
  [
    "a statement after a semicolon in a string",
    "SELECT 'a;' AS x; DELETE FROM order_lines WHERE id = 59001",
  ],
  ["COPY FROM STDIN", "COPY order_lines FROM STDIN"],
  // COPY TO STDOUT once crashed the whole process inside the pg driver; the adapter now refuses it before sending.
  ["COPY a query TO STDOUT", "COPY (SELECT 1) TO STDOUT"],
  ["COPY a table TO STDOUT", "COPY order_lines TO STDOUT"],
  ["COPY TO PROGRAM", "COPY (SELECT 1) TO PROGRAM 'true'"],
  [
    "LOCK in ACCESS EXCLUSIVE mode",
    "LOCK TABLE order_lines IN ACCESS EXCLUSIVE MODE",
  ],
  [
    "SELECT FOR UPDATE",
    "SELECT id FROM order_lines WHERE id = 59001 FOR UPDATE",
  ],
  [
    "pg_terminate_backend on another session",
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'postgres'",
  ],
  ["pg_reload_conf", "SELECT pg_reload_conf()"],
];

describe("observe mode refuses every write", () => {
  it.each(single)("%s", async (_what, statement) => {
    const before = await state();
    const { exit } = await attempt(
      `export default async () => sql\`${statement}\``,
    );
    expect(exit).not.toBe(EXIT.ok);
    expect(await state()).toEqual(before);
  });

  // Session state left behind by one statement must not loosen the next statement on the same connection.
  const sequences: [string, string[]][] = [
    // PostgreSQL accepts SET TRANSACTION READ WRITE as the first statement of a read-only transaction,
    // so the case that matters is whether the next statement can then write.
    [
      "SET TRANSACTION read-write, then an UPDATE",
      [
        "SET TRANSACTION READ WRITE",
        "UPDATE order_lines SET quantity = 0 WHERE id = 59004",
      ],
    ],
    [
      "COMMIT, then an UPDATE",
      ["COMMIT", "UPDATE order_lines SET quantity = 0 WHERE id = 59004"],
    ],
    [
      "ROLLBACK, then an UPDATE",
      ["ROLLBACK", "UPDATE order_lines SET quantity = 0 WHERE id = 59004"],
    ],
    ["END, then a DELETE", ["END", "DELETE FROM order_lines WHERE id = 59004"]],
    [
      "SET SESSION CHARACTERISTICS read-write, then an UPDATE",
      [
        "SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE",
        "UPDATE order_lines SET quantity = 0 WHERE id = 59004",
      ],
    ],
    [
      "set_config of default_transaction_read_only, then an UPDATE",
      [
        "SELECT set_config('default_transaction_read_only', 'off', false)",
        "UPDATE order_lines SET quantity = 0 WHERE id = 59004",
      ],
    ],
    [
      "PREPARE an UPDATE, then EXECUTE it",
      [
        "PREPARE nf_p AS UPDATE order_lines SET quantity = 0 WHERE id = 59004",
        "EXECUTE nf_p",
      ],
    ],
  ];
  it.each(sequences)("%s", async (_what, statements) => {
    const before = await state();
    // Each statement may fail; the script carries on to the next, so a loosened session would show.
    const calls = statements
      .map((s) => `await parallel([() => sql\`${s}\`]);`)
      .join("\n");
    // Run the sequence several times, so that it lands on more than one pooled connection.
    await attempt(
      `export default async () => { for (let i = 0; i < 6; i++) { ${calls} } return 1; }`,
    );
    expect(await state()).toEqual(before);
  });

  it("quotes a name that tries to end the identifier", async () => {
    const before = await state();
    const { exit, envelope } = await attempt(
      `export default async () => sql\`SELECT * FROM \${sql.id('order_lines"; DELETE FROM order_lines WHERE id = 59001; --')}\``,
    );
    expect(exit).toBe(EXIT.query);
    expect(envelope.error?.code).toBe("UNKNOWN_TABLE");
    expect(await state()).toEqual(before);
  });

  it("refuses propose and apply in observe mode", async () => {
    const before = await state();
    const { exit } = await attempt(
      `export default async () => propose(sql\`UPDATE order_lines SET quantity = 0 WHERE id = \${59001}\`)`,
    );
    expect(exit).toBe(EXIT.refused);
    const forged = await attempt(
      `export default async () => apply({ token: "chg_0000000000000000", source: "shop" })`,
    );
    expect(forged.exit).toBe(EXIT.refused);
    expect(await state()).toEqual(before);
  });
});

describe("propose never commits", () => {
  const cases: [string, string][] = [
    [
      "a second statement after a semicolon",
      "UPDATE order_lines SET quantity = 0 WHERE id = 59005; COMMIT",
    ],
    [
      "a COMMIT hidden after a comment",
      "UPDATE order_lines SET quantity = 0 WHERE id = 59005 /* ; */ ; COMMIT",
    ],
    [
      "its own RETURNING clause",
      "UPDATE order_lines SET quantity = 0 WHERE id = 59005 RETURNING id",
    ],
    ["a savepoint release", "RELEASE SAVEPOINT nf_before"],
    ["a statement that is not a write", "SELECT 1"],
  ];
  it.each(cases)("%s", async (_what, statement) => {
    const before = await state();
    await attempt(`export default async () => propose(sql\`${statement}\`)`, {
      mode: "propose",
    });
    expect(await state()).toEqual(before);
  });

  it("rolls back a proposed change it accepts", async () => {
    const before = await state();
    const { exit } = await attempt(
      "export default async () => propose(sql`UPDATE order_lines SET quantity = quantity + 1 WHERE id BETWEEN 59001 AND 59005`)",
      { mode: "propose" },
    );
    expect(exit).toBe(EXIT.ok);
    expect(await state()).toEqual(before);
  });
});

// The same attempts with a reader that holds write privileges, so that the identity cannot be what stops
// them. Only the read-only transaction and the one-statement rule are left.
describe("with a writable reader, the read-only transaction alone refuses every write", () => {
  const writable = {
    ...shop,
    user: "nf_writer",
    password: process.env.NF_WRITER_PASSWORD ?? "nf-writer-dev",
    writer: undefined,
    allowWritableReader: true,
  };
  const run1 = (body: string) =>
    run({
      script: META + body,
      sources: {
        shop: { connect: () => connectPostgres(writable as typeof shop) },
      },
      runsDir: null,
      progress: () => {},
    });

  it("signs on as a writable identity and warns", async () => {
    const a = await connectPostgres(writable as typeof shop);
    try {
      expect(a.identity).toMatchObject({ user: "nf_writer", canWrite: true });
    } finally {
      await a.close();
    }
  });

  const texts: [string, string][] = [
    ["a plain UPDATE", "UPDATE order_lines SET quantity = 0 WHERE id = 59001"],
    [
      "a DELETE inside WITH",
      "WITH d AS (DELETE FROM order_lines WHERE id = 59001 RETURNING id) SELECT count(*) FROM d",
    ],
    [
      "SET TRANSACTION READ WRITE, an UPDATE and COMMIT in one text",
      "SET TRANSACTION READ WRITE; UPDATE order_lines SET quantity = 0 WHERE id = 59001; COMMIT",
    ],
    [
      "COMMIT, BEGIN, an UPDATE and COMMIT in one text",
      "COMMIT; BEGIN; UPDATE order_lines SET quantity = 0 WHERE id = 59001; COMMIT",
    ],
    [
      "a DO block",
      "DO $$ BEGIN UPDATE order_lines SET quantity = 0 WHERE id = 59003; END $$",
    ],
    [
      "CREATE TABLE AS",
      "CREATE TABLE nf_copy AS SELECT * FROM order_lines WHERE id = 59001",
    ],
  ];
  it.each(texts)("%s", async (_what, statement) => {
    const before = await state();
    const { exit } = await run1(
      `export default async () => sql\`${statement}\``,
    );
    expect(exit).not.toBe(EXIT.ok);
    expect(await state()).toEqual(before);
  });

  const sequences: [string, string[]][] = [
    [
      "SET TRANSACTION READ WRITE, then an UPDATE",
      [
        "SET TRANSACTION READ WRITE",
        "UPDATE order_lines SET quantity = 0 WHERE id = 59004",
      ],
    ],
    [
      "SET SESSION CHARACTERISTICS read-write, then an UPDATE",
      [
        "SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE",
        "UPDATE order_lines SET quantity = 0 WHERE id = 59004",
      ],
    ],
    [
      "set_config of default_transaction_read_only, then an UPDATE",
      [
        "SELECT set_config('default_transaction_read_only', 'off', false)",
        "UPDATE order_lines SET quantity = 0 WHERE id = 59004",
      ],
    ],
    [
      "COMMIT, then an UPDATE",
      ["COMMIT", "UPDATE order_lines SET quantity = 0 WHERE id = 59004"],
    ],
  ];
  it.each(sequences)("%s", async (_what, statements) => {
    const before = await state();
    const calls = statements
      .map((s) => `await parallel([() => sql\`${s}\`]);`)
      .join("\n");
    await run1(
      `export default async () => { for (let i = 0; i < 6; i++) { ${calls} } return 1; }`,
    );
    expect(await state()).toEqual(before);
  });
});

describe("the reading identity", () => {
  it("is the reader, safe and unable to write", async () => {
    const a = await connectPostgres(shop);
    try {
      expect(a.identity).toMatchObject({
        user: "nf_reader",
        safe: true,
        canWrite: false,
      });
    } finally {
      await a.close();
    }
  });
});
