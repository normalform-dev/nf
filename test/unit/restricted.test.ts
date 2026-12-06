// Restricted columns without a database: the token, the key file, the test for an exposed statement, what
// happens to a result and to a change's samples, and the checks a run makes when such a source connects.
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Column, DialectCard } from "../../spec/adapter.js";
import { loadConfig, resolveSource } from "../../src/cli/config.js";
import { EXIT, RestrictedError } from "../../src/runtime/errors.js";
import {
  loadTokenKey,
  parseRestricted,
  Restricted,
  restrictResult,
  TOKEN,
  tokenOf,
} from "../../src/runtime/restricted.js";
import { run } from "../../src/runtime/run.js";
import { fakeAdapter } from "./fake.js";

const tmp = mkdtempSync(join(tmpdir(), "nf-restricted-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const card: DialectCard = {
  contract: "1.1",
  engine: "test",
  version: "1",
  level: 2,
  parameters: { style: "numbered" },
  identifiers: { quote: '"', unquotedFold: "lower" },
  limit: "limit",
  catalog: "none",
  features: {
    describe: true,
    describeExpressionTypes: true,
    exactDecimal: true,
    rowEstimate: true,
    returning: true,
    readOnly: "transaction",
    concurrentStatements: false,
    columnOrigin: true,
  },
  guard: { sideEffectRoutines: [], sessionStatements: [] },
  exposing: {
    routines: ["query_to_xml", "row_to_json"],
    relations: ["pg_stats"],
    statements: ["EXECUTE", "DO"],
  },
  notes: [],
};
const key = Buffer.alloc(32, 7);
const email = { schema: "public", table: "customers", column: "email" };
const r = new Restricted(card, [email], ["v_customers"], key);
const col = (name: string, origin?: Column["origin"]): Column => ({
  name,
  type: "text",
  nativeType: "text",
  ...(origin ? { origin } : {}),
});

describe("the token", () => {
  it("is tok_ and the first 16 bytes of HMAC-SHA256 over the value's wire form, in lower-case base32", () => {
    // Computed independently with Python's hmac and base64.b32encode.
    expect(tokenOf(key, "Customer 0001")).toBe(
      "tok_qqnb7aqqgdxrermf63a5k22f7i",
    );
    expect(tokenOf(key, "Customer 0001")).toMatch(TOKEN);
  });

  it("gives equal values equal tokens, and different values, types or keys different tokens", () => {
    expect(tokenOf(key, "a@example.com")).toBe(tokenOf(key, "a@example.com"));
    expect(tokenOf(key, "a@example.com")).not.toBe(
      tokenOf(key, "b@example.com"),
    );
    expect(tokenOf(key, "42")).not.toBe(tokenOf(key, 42));
    expect(tokenOf(key, "a@example.com")).not.toBe(
      tokenOf(Buffer.alloc(32, 8), "a@example.com"),
    );
  });

  it("keeps NULL, and does not tokenize a token again in a result read back from a journal", () => {
    expect(r.token(null)).toBeNull();
    const t = tokenOf(key, "x");
    expect(r.token(t, true)).toBe(t);
    // A fresh value that only looks like a token is tokenized like any other.
    expect(r.token(t)).toBe(tokenOf(key, t));
  });
});

describe("the key file", () => {
  it("is created with mode 600 the first time, and read back unchanged", () => {
    const file = join(tmp, "project", ".nf", "token.key");
    const first = loadTokenKey(file);
    expect(first).toHaveLength(32);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(loadTokenKey(file).equals(first)).toBe(true);
  });

  it("refuses a file that is not 64 hexadecimal digits with BAD_CONFIG, without quoting it", () => {
    const file = join(tmp, "bad.key");
    writeFileSync(file, "not a key, secret-ish text");
    expect(() => loadTokenKey(file)).toThrow(
      expect.objectContaining({ code: "BAD_CONFIG" }),
    );
    try {
      loadTokenKey(file);
    } catch (e) {
      expect((e as Error).message).not.toContain("secret-ish");
    }
  });
});

describe("an entry of restricted:", () => {
  it("is schema.table.column with three non-empty parts", () => {
    expect(parseRestricted("public.customers.email")).toEqual(email);
    for (const bad of ["customers.email", "a.b.c.d", "a..c", " a.b.c", 3, null])
      expect(parseRestricted(bad), String(bad)).toBeNull();
  });

  it("is checked when nf.yaml loads, and used as written, with no variables filled in", () => {
    const file = (body: string) => {
      const path = join(tmp, `nf-${Math.random().toString(36).slice(2)}.yaml`);
      writeFileSync(
        path,
        `sources:\n  shop:\n    type: postgres\n    url: postgres://h/db\n${body}`,
      );
      return path;
    };
    expect(() =>
      loadConfig(file("    restricted: public.customers.email\n")),
    ).toThrow(expect.objectContaining({ code: "BAD_CONFIG" }));
    expect(() =>
      loadConfig(file("    restricted: [customers.email]\n")),
    ).toThrow(/"customers.email" is not schema.table.column/);
    const cfg = loadConfig(file("    restricted: [public.customers.email]\n"));
    expect(resolveSource(cfg, "shop").restricted).toEqual([
      "public.customers.email",
    ]);
  });
});

describe("an exposed statement", () => {
  const why = (text: string) => r.exposure(text);

  it("names a table that holds a restricted column, qualified or not and in any case", () => {
    expect(why("SELECT email FROM customers")?.tables).toEqual(["customers"]);
    expect(why("SELECT * FROM public.CUSTOMERS c")?.tables).toEqual([
      "customers",
    ]);
    expect(why('SELECT * FROM "customers"')?.tables).toEqual(["customers"]);
    expect(why('SELECT * FROM U&"\\0063ustomers"')?.tables).toEqual([
      "customers",
    ]);
  });

  it("does not count a name inside a string literal or a comment", () => {
    expect(
      why("SELECT 'customers' AS t FROM orders -- customers\n"),
    ).toBeNull();
    expect(why("SELECT count(*) FROM orders /* customers */")).toBeNull();
  });

  it("names a view of the source, or a relation on the card's list", () => {
    expect(why("SELECT * FROM v_customers")?.views).toEqual(["v_customers"]);
    expect(
      why("SELECT histogram_bounds FROM pg_catalog.pg_stats")?.relations,
    ).toEqual(["pg_stats"]);
  });

  it("calls a routine on the card's list, which can read a table named in a string", () => {
    expect(
      why(
        "SELECT query_to_xml('select email from cust' || 'omers', true, false, '')",
      )?.routines,
    ).toEqual(["query_to_xml"]);
    expect(why("SELECT row_to_json(o) FROM orders o")?.routines).toEqual([
      "row_to_json",
    ]);
  });

  it("is EXECUTE of a prepared statement or a DO block, which run SQL their text does not show", () => {
    expect(why("EXECUTE leak")?.statements).toEqual(["EXECUTE"]);
    expect(why("explain analyze execute leak(1)")?.statements).toEqual([
      "EXECUTE",
    ]);
    expect(why("DO $$ BEGIN RAISE EXCEPTION 'x'; END $$")?.statements).toEqual([
      "DO",
    ]);
    expect(why("SELECT 'EXECUTE' AS x")).toBeNull();
  });

  it("is not a statement that names none of these", () => {
    expect(
      why("SELECT region, sum(amount) FROM orders GROUP BY region"),
    ).toBeNull();
  });

  it("names a table by a longer name that the engine cuts to the table's name", () => {
    // PostgreSQL cuts a name to its first 63 bytes, at a character boundary, and resolves the cut name.
    const long = "t".repeat(63);
    const wide = "w".repeat(62); // as PostgreSQL stores "w" x 62 + "é", whose 64 bytes do not fit
    const cutting = new Restricted(
      { ...card, identifiers: { ...card.identifiers, maxBytes: 63 } },
      [
        { ...email, table: long },
        { ...email, table: wide },
      ],
      ["v".repeat(63)],
      key,
    );
    expect(
      cutting.exposure(`SELECT email || '' FROM ${long}_xyz`)?.tables,
    ).toEqual([long]);
    expect(
      cutting.exposure(`SELECT email || '' FROM "${long.toUpperCase()}_xyz"`)
        ?.tables,
    ).toEqual([long]);
    expect(cutting.exposure(`SELECT 1 FROM ${wide}éé`)?.tables).toEqual([wide]);
    expect(cutting.exposure(`SELECT 1 FROM ${"v".repeat(70)}`)?.views).toEqual([
      "v".repeat(63),
    ]);
    expect(cutting.exposure(`SELECT 1 FROM ${long.slice(1)}_xyz`)).toBeNull();
    // An engine whose card does not say it cuts names compares them whole.
    expect(
      new Restricted(card, [{ ...email, table: long }], [], key).exposure(
        `SELECT 1 FROM ${long}_xyz`,
      ),
    ).toBeNull();
  });
});

describe("a result", () => {
  const rows = [
    { id: 1, email: "a@example.com" },
    { id: 2, email: null },
  ];

  it("of an exposed statement has its restricted column tokenized, with the type text", () => {
    const out = r.result("SELECT id, email FROM customers", {
      rows,
      columns: [
        col("id", { ...email, column: "id" }),
        { ...col("email", email), type: "unknown" },
      ],
    });
    expect(out.rows).toEqual([
      { id: 1, email: tokenOf(key, "a@example.com") },
      { id: 2, email: null },
    ]);
    expect(out.columns[1]).toMatchObject({
      name: "email",
      type: "text",
      origin: email,
    });
  });

  it("of an exposed statement is refused with RESTRICTED when a column has no origin", () => {
    const res = { rows: [{ n: 2 }], columns: [col("n")] };
    expect(() => r.result("SELECT count(*) AS n FROM customers", res)).toThrow(
      RestrictedError,
    );
    expect(() =>
      r.result("SELECT lower(email) AS n FROM customers", res),
    ).toThrow(/customers, which holds a restricted column.*n is not/);
  });

  it("of a statement that is not exposed passes unchanged, and so does any result of a source with no restricted columns", () => {
    const res = { rows: [{ n: 2 }], columns: [col("n")] };
    expect(r.result("SELECT count(*) AS n FROM orders", res)).toBe(res);
    expect(
      restrictResult(undefined, "SELECT count(*) AS n FROM customers", res),
    ).toBe(res);
  });

  it("still has a restricted column tokenized when the statement does not name its table", () => {
    const out = r.result("SELECT x FROM somewhere_else", {
      rows: [{ x: "a@example.com" }],
      columns: [col("x", email)],
    });
    expect(out.rows[0]!.x).toMatch(TOKEN);
  });
});

describe("a change's samples", () => {
  const idOf = (table: string) =>
    col("id", { schema: "public", table, column: "id" });
  it("have the target's restricted column tokenized before the change, and the after sample of an exposed statement withheld", () => {
    const columns = [idOf("customers"), col("email", email)];
    const before = { rows: [{ id: 1, email: "a@example.com" }], columns };
    const after = { rows: [{ id: 1, email: "b@example.com" }], columns };
    const s = r.samples(
      "UPDATE customers SET email = 'b@example.com' WHERE id = 1",
      before,
      after,
    );
    expect(s).toEqual({
      before: [{ id: 1, email: tokenOf(key, "a@example.com") }],
      after: [],
      withheldBefore: false,
      withheldAfter: true,
    });
    const plain = { rows: [{ id: 1 }], columns: [idOf("orders")] };
    expect(
      r.samples("UPDATE orders SET status = 'x' WHERE id = 1", plain, plain),
    ).toEqual({
      before: [{ id: 1 }],
      after: [{ id: 1 }],
      withheldBefore: false,
      withheldAfter: false,
    });
  });

  it("tokenize a restricted column by its origin, whatever name the statement gives the table", () => {
    const before = {
      rows: [{ id: 1, email: "a@example.com" }],
      columns: [idOf("customers"), col("email", email)],
    };
    const s = r.samples('DELETE FROM U&"customers" AS u WHERE id = 1', before, {
      rows: [],
      columns: [],
    });
    expect(s.before).toEqual([{ id: 1, email: tokenOf(key, "a@example.com") }]);
  });

  it("withhold a sample with a column that has no origin, such as a column of a view the change wrote through", () => {
    const before = {
      rows: [{ id: 1, email: "a@example.com" }],
      columns: [col("id"), col("email")],
    };
    expect(
      r.samples("DELETE FROM some_view WHERE id = 1", before, {
        rows: [],
        columns: [],
      }),
    ).toEqual({
      before: [],
      after: [],
      withheldBefore: true,
      withheldAfter: false,
    });
  });
});

describe("a run with restricted columns", () => {
  const META = `export const meta = { name: "restricted", description: "restricted columns" };\n`;
  const catalogColumns = [
    {
      schema: "public",
      table: "customers",
      name: "email",
      position: 1,
      type: "text",
      nativeType: "text",
      scale: null,
      nullable: true,
      default: null,
      primaryKey: false,
    },
  ];
  const source = (extra: Partial<DialectCard> = {}) => {
    const a = fakeAdapter(
      "shop",
      [
        {
          match: /SELECT email FROM customers/,
          rows: [{ email: "a@example.com" }],
          columns: [col("email", email)],
        },
        { match: /count/, rows: [{ n: 1 }], columns: [col("n")] },
      ],
      { card: { features: card.features, exposing: card.exposing, ...extra } },
    );
    a.catalog.columns = async () => catalogColumns as never;
    a.catalog.schemas = async () => [{ schema: "public", default: true }];
    a.catalog.tables = async () => [];
    return a;
  };
  const go = (
    script: string,
    restricted: string[],
    extra: Partial<DialectCard> = {},
  ) =>
    run({
      script: META + script,
      sources: { shop: { connect: async () => source(extra), restricted } },
      runsDir: null,
      tokenKeyFile: join(tmp, "run", "token.key"),
    });

  it("lets a note that a run writes or updates hold only the token of a restricted value, never the value", async () => {
    const notesDir = join(tmp, "notes");
    const runsDir = join(tmp, "notes-runs");
    const write = (script: string, args?: unknown) =>
      run({
        script: META + script,
        args,
        sources: {
          shop: {
            connect: async () => source(),
            restricted: ["public.customers.email"],
          },
        },
        runsDir,
        notesDir,
        tokenKeyFile: join(tmp, "run", "token.key"),
      });
    const proposed = await write(`export default async () => {
  const rows = await sql\`SELECT email FROM customers\`;
  return (await notes.propose({ table: "customers", column: "email", text: "one customer: " + rows[0].email, evidence: [rows.ref] })).id;
}`);
    expect(proposed.exit, JSON.stringify(proposed.envelope.error)).toBe(
      EXIT.ok,
    );
    const id = proposed.envelope.result as string;
    const updated = await write(
      `export default async () => {
  const rows = await sql\`SELECT email FROM customers\`;
  return (await notes.update(args.id, { text: "still " + rows[0].email, evidence: [rows.ref] })).id;
}`,
      { id },
    );
    expect(updated.exit, JSON.stringify(updated.envelope.error)).toBe(EXIT.ok);
    const file = readFileSync(join(notesDir, "shop", `${id}.json`), "utf8");
    expect(JSON.parse(file).text).toMatch(/^still tok_[a-z2-7]{26}$/);
    expect(file).not.toContain("a@example.com");
    // Nor does the journal of either run, which holds the note as written.
    for (const out of [proposed, updated])
      expect(
        readFileSync(
          join(runsDir, out.envelope.run.id, "journal.jsonl"),
          "utf8",
        ),
      ).not.toContain("a@example.com");
  });

  it("returns tokens for a plain select and refuses a count with RESTRICTED, exit 4", async () => {
    const ok = await go(
      "export default async () => (await sql`SELECT email FROM customers`)[0].email",
      ["public.customers.email"],
    );
    expect(ok.exit).toBe(EXIT.ok);
    expect(ok.envelope.result).toMatch(TOKEN);
    const refused = await go(
      "export default async () => (await sql`SELECT count(*) AS n FROM customers`)[0].n",
      ["public.customers.email"],
    );
    expect(refused.exit).toBe(EXIT.refused);
    expect(refused.envelope.error).toMatchObject({
      code: "RESTRICTED",
      ref: "q1",
    });
  });

  it("fails to connect with BAD_CONFIG when the card does not state columnOrigin, or the column is not in the catalog", async () => {
    const noOrigin = await go(
      "export default async () => 1",
      ["public.customers.email"],
      { features: { ...card.features, columnOrigin: false } },
    );
    expect(noOrigin.exit).toBe(EXIT.usage);
    expect(noOrigin.envelope.error).toMatchObject({
      code: "BAD_CONFIG",
      message: expect.stringContaining("columnOrigin"),
    });
    const missing = await go("export default async () => 1", [
      "public.customers.mail",
    ]);
    expect(missing.envelope.error).toMatchObject({
      code: "BAD_CONFIG",
      message: expect.stringContaining(
        "public.customers.mail is not in the catalog",
      ),
    });
  });

  it("leaves a source with no restricted columns as it was, with no key file", async () => {
    const file = join(tmp, "none", "token.key");
    const out = await run({
      script:
        META +
        "export default async () => (await sql`SELECT count(*) AS n FROM customers`)[0].n",
      sources: { shop: { connect: async () => source() } },
      runsDir: null,
      tokenKeyFile: file,
    });
    expect(out.exit).toBe(EXIT.ok);
    expect(() => readFileSync(file)).toThrow();
  });
});
