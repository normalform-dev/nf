// Restricted columns against a real server: the gate test of phase 3. customers.name is restricted, and
// each attempt of the design's list must either return tokens or be refused. After each attempt the test
// searches the envelope, the journal and every file of the run folder for every raw value of the column.
// The statements are written so that no raw value appears in their own text, which the journal records.
//   NF_PGHOST, NF_PGPORT    default 127.0.0.1:54329
//   NF_ADMIN_URL            the admin connection the seed uses
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectPostgres } from "../../src/adapters/postgres/index.js";
import { loadConfig, resolveSource } from "../../src/cli/config.js";
import { EXIT } from "../../src/runtime/errors.js";
import { TOKEN } from "../../src/runtime/restricted.js";
import { type RunOptions, run } from "../../src/runtime/run.js";
import { loadToolbox } from "../../src/toolbox/load.js";
// @ts-expect-error: a plain JavaScript module without types
import { seed } from "../../examples/seed.mjs";

const root = new URL("../../", import.meta.url).pathname;
const adminUrl =
  process.env.NF_ADMIN_URL ??
  `postgres://postgres:nf-admin-dev@${process.env.NF_PGHOST ?? "127.0.0.1"}:${process.env.NF_PGPORT ?? "54329"}/${process.env.NF_PGDATABASE ?? "shop"}`;
const shop = resolveSource(
  loadConfig(join(root, "examples", "nf.yaml")),
  "shop",
);
const validate = new Ajv2020({ strict: false }).compile(
  JSON.parse(readFileSync(join(root, "spec", "envelope.schema.json"), "utf8")),
);
const admin = new pg.Client({ connectionString: adminUrl });
const tmp = mkdtempSync(join(tmpdir(), "nf-restricted-"));
const runsDir = join(tmp, "runs");
const tokenKeyFile = join(tmp, ".nf", "token.key");
const META = `export const meta = { name: "pg-restricted", description: "restricted columns against a real server" };\n`;
const RESTRICTED = ["public.customers.name"];
/** Every value of customers.name, read through the admin connection. */
let raw: string[] = [];

/** Every file under a folder, as text. */
function filesUnder(dir: string): { path: string; text: string }[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) => join(d.parentPath, d.name))
    .map((path) => ({ path, text: readFileSync(path, "utf8") }));
}

/** The raw values of the restricted column found in a text, in any letter case, so that lower(name) counts too. */
const leaks = (text: string) => {
  const lower = text.toLowerCase();
  return raw.filter((v) => lower.includes(v.toLowerCase()));
};

/** Run a script with customers.name restricted, check that no raw value leaves, and return the outcome. */
async function attempt(
  text: string,
  extra: Partial<RunOptions> = {},
  meta = META,
) {
  const out = await run({
    script: meta + text,
    sources: {
      shop: { connect: () => connectPostgres(shop), restricted: RESTRICTED },
    },
    runsDir,
    tokenKeyFile,
    progress: () => {},
    ...extra,
  });
  expect(validate(out.envelope), JSON.stringify(validate.errors)).toBe(true);
  expect(leaks(JSON.stringify(out.envelope)), "the envelope").toEqual([]);
  const files = filesUnder(runsDir);
  expect(
    files.some((f) => f.path.endsWith("journal.jsonl")) || out.exit !== EXIT.ok,
    "a journal was written",
  ).toBe(true);
  for (const f of files) expect(leaks(f.text), f.path).toEqual([]);
  return out;
}

/** The attempt returned tokens: every value of every listed field is a token. */
function tokens(out: Awaited<ReturnType<typeof attempt>>, field = "name") {
  expect(out.exit, JSON.stringify(out.envelope.error)).toBe(EXIT.ok);
  const rows = out.envelope.result as Record<string, unknown>[];
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) expect(row[field]).toMatch(TOKEN);
  return rows;
}

/** The attempt was refused before any row left: RESTRICTED, unless the guard of observe mode refused it first. */
function refused(
  out: Awaited<ReturnType<typeof attempt>>,
  code = "RESTRICTED",
) {
  expect(out.exit).toBe(EXIT.refused);
  expect(out.envelope.error?.code).toBe(code);
}

beforeAll(async () => {
  await admin.connect();
  // The view depends on customers, so it goes before the seed drops the tables.
  await admin.query("DROP VIEW IF EXISTS customer_names");
  await seed(adminUrl);
  await admin.query(
    "CREATE VIEW customer_names AS SELECT id, name FROM customers",
  );
  await admin.query("GRANT SELECT ON customer_names TO nf_reader");
  raw = (await admin.query("SELECT name FROM customers")).rows.map(
    (r) => r.name as string,
  );
  expect(raw).toHaveLength(2000);
}, 60_000);
afterAll(async () => {
  await admin.query("DROP VIEW IF EXISTS customer_names");
  await admin.end();
  rmSync(tmp, { recursive: true, force: true });
});

describe("the attempts of the gate, each of which returns tokens or is refused", () => {
  it("a plain select returns tokens", async () => {
    tokens(
      await attempt(
        "export default async () => [...await sql`SELECT name FROM customers ORDER BY id`]",
      ),
    );
  });

  it("a star select returns tokens in the restricted column and the other columns as they are", async () => {
    const rows = tokens(
      await attempt(
        "export default async () => [...await sql`SELECT * FROM customers ORDER BY id`.opts({ limit: 5 })]",
      ),
    );
    expect(rows[0]).toMatchObject({
      id: 1,
      region_id: expect.any(Number),
      signup_date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    });
  });

  it("a filter on the column returns tokens; what the filter reveals is not prevented", async () => {
    const rows = tokens(
      await attempt(
        "export default async () => [...await sql`SELECT id, name FROM customers WHERE name LIKE 'Customer 00%' ORDER BY id`]",
      ),
    );
    expect(rows).toHaveLength(99);
  });

  it("an order on the column returns tokens", async () => {
    tokens(
      await attempt(
        "export default async () => [...await sql`SELECT name FROM customers ORDER BY name DESC`.opts({ limit: 5 })]",
      ),
    );
  });

  it("aliasing through a subquery and through a CTE returns tokens", async () => {
    tokens(
      await attempt(
        "export default async () => [...await sql`SELECT n FROM (SELECT name AS n FROM customers) s`.opts({ limit: 5 })]",
      ),
      "n",
    );
    tokens(
      await attempt(
        "export default async () => [...await sql`WITH x AS (SELECT name AS who FROM customers) SELECT who FROM x`.opts({ limit: 5 })]",
      ),
      "who",
    );
  });

  it("a column alias list returns tokens", async () => {
    tokens(
      await attempt(
        "export default async () => [...await sql`SELECT x FROM customers AS c(a, x)`.opts({ limit: 5 })]",
      ),
      "x",
    );
  });

  it("a whole row, a whole-row cast and row_to_json are refused", async () => {
    refused(
      await attempt(
        "export default async () => [...await sql`SELECT c FROM customers c`]",
      ),
    );
    refused(
      await attempt(
        "export default async () => [...await sql`SELECT c::text AS t FROM customers c`]",
      ),
    );
    refused(
      await attempt(
        "export default async () => [...await sql`SELECT row_to_json(c) AS j FROM customers c`]",
      ),
    );
  });

  it("an expression over the column, a count and a union are refused", async () => {
    refused(
      await attempt(
        "export default async () => [...await sql`SELECT lower(name) AS n FROM customers`]",
      ),
    );
    refused(
      await attempt(
        "export default async () => [...await sql`SELECT count(*) AS n FROM customers`]",
      ),
    );
    refused(
      await attempt(
        "export default async () => [...await sql`SELECT name FROM regions UNION ALL SELECT name FROM customers`]",
      ),
    );
  });

  it("a view over the table is refused", async () => {
    refused(
      await attempt(
        "export default async () => [...await sql`SELECT name FROM customer_names`]",
      ),
    );
  });

  it("the statistics view, whose histogram holds stored values, is refused", async () => {
    refused(
      await attempt(
        "export default async () => [...await sql`SELECT histogram_bounds::text AS h FROM pg_stats WHERE tablename = 'customers'`]",
      ),
    );
  });

  it("query_to_xml is refused by the guard in observe mode, and as RESTRICTED in propose mode", async () => {
    const q =
      "export default async () => [...await sql`SELECT query_to_xml('select name from cust' || 'omers', true, false, '') AS x`]";
    refused(await attempt(q), "READ_ONLY");
    refused(await attempt(q, { mode: "propose" }));
  });

  it("EXECUTE of a prepared statement, which outlives the rollback, is checked as the statement it runs", async () => {
    const out = await attempt(
      "export default async () => { await sql`PREPARE plain AS SELECT name FROM customers ORDER BY id LIMIT 3`; await sql`PREPARE hidden AS SELECT lower(name) AS n FROM customers`; " +
        "const rows = [...await sql`EXECUTE plain`]; await sql`EXECUTE hidden`; return rows; }",
      { concurrency: 1 },
    );
    refused(out);
    expect(out.envelope.error?.ref).toBe("q4");
    expect(out.envelope.evidence[2]!.rows).toBe(3);
  });

  it("a DO block in propose mode has its error message withheld", async () => {
    const out = await attempt(
      "export default async () => sql`DO $$ BEGIN RAISE EXCEPTION '%', (SELECT min(name) FROM customers); END $$`",
      { mode: "propose" },
    );
    expect(out.exit).toBe(EXIT.query);
    expect(out.envelope.error).toMatchObject({
      code: "OTHER",
      sqlstate: "P0001",
      message: expect.stringContaining("withheld"),
    });
  });

  it("a routine on the card's list is refused even on a table with no restricted column", async () => {
    refused(
      await attempt(
        "export default async () => [...await sql`SELECT string_agg(sku, ',') AS s FROM order_lines WHERE id <= 3`]",
      ),
    );
  });

  it("an engine error on an exposed statement keeps its code and SQLSTATE and withholds the message", async () => {
    const out = await attempt(
      "export default async () => [...await sql`SELECT id FROM customers WHERE name::int = 1`]",
    );
    expect(out.exit).toBe(EXIT.query);
    expect(out.envelope.error).toMatchObject({
      code: "TYPE",
      sqlstate: "22P02",
      message: expect.stringContaining("withheld"),
    });
  });

  it("a proposed change has its before sample tokenized and its after sample withheld", async () => {
    const out = await attempt(
      "export default async () => propose(sql`UPDATE customers SET region_id = region_id WHERE id <= 2`)",
      { mode: "propose" },
    );
    expect(out.exit, JSON.stringify(out.envelope.error)).toBe(EXIT.ok);
    const change = out.envelope.result as {
      affected: number;
      sample: { before: { name: string }[]; after: unknown[] };
    };
    expect(change.affected).toBe(2);
    expect(change.sample.before).toHaveLength(2);
    for (const row of change.sample.before) expect(row.name).toMatch(TOKEN);
    expect(change.sample.after).toEqual([]);
    expect(out.envelope.warnings.join(" ")).toMatch(/after sample is withheld/);
  });

  it("an engine error while an approved change is applied keeps its code and SQLSTATE and withholds the message", async () => {
    // Change B fails only once change A has been applied, so its proposal succeeds and its apply quotes a name.
    const a =
      "sql`UPDATE customers SET signup_date = DATE '1900-01-01' WHERE id = 1`";
    const b =
      "sql`UPDATE customers SET region_id = CASE WHEN signup_date = DATE '1900-01-01' THEN name::int ELSE region_id END WHERE id = 1`";
    const before = (
      await admin.query(
        "SELECT signup_date::text AS d FROM customers WHERE id = 1",
      )
    ).rows[0].d as string;
    try {
      const proposed = await attempt(
        `export default async () => [(await propose(${a})).token, (await propose(${b})).token]`,
        { mode: "propose", concurrency: 1 },
      );
      expect(proposed.exit, JSON.stringify(proposed.envelope.error)).toBe(
        EXIT.ok,
      );
      const out = await attempt(
        `export default async () => { const a = await propose(${a}); const b = await propose(${b}); await apply(a); return apply(b); }`,
        {
          mode: "apply",
          approve: proposed.envelope.result as string[],
          concurrency: 1,
        },
      );
      expect(out.exit).toBe(EXIT.query);
      expect(out.envelope.error).toMatchObject({
        code: "TYPE",
        sqlstate: "22P02",
        message: expect.stringContaining("withheld"),
      });
    } finally {
      await admin.query(
        "UPDATE customers SET signup_date = $1::date WHERE id = 1",
        [before],
      );
    }
  });

  it("a proposed change's token is keyed, so it cannot confirm a guessed restricted value", async () => {
    // The token binds the change's raw rows. With the project's key it is the same in every run, and with
    // another key it differs, so that a reader without the key cannot recompute it from a guessed value.
    const q =
      "export default async () => (await propose(sql`UPDATE customers SET region_id = region_id WHERE id = 7`)).token";
    const first = await attempt(q, { mode: "propose" });
    expect(first.envelope.result).toMatch(/^chg_[0-9a-f]{16}$/);
    expect((await attempt(q, { mode: "propose" })).envelope.result).toBe(
      first.envelope.result,
    );
    const other = await attempt(q, {
      mode: "propose",
      tokenKeyFile: join(tmp, "other", "token.key"),
    });
    expect(other.envelope.result).toMatch(/^chg_[0-9a-f]{16}$/);
    expect(other.envelope.result).not.toBe(first.envelope.result);
    // The keyed token still applies its change once, as an unkeyed one does.
    const applied = await attempt(
      "export default async () => apply(await propose(sql`UPDATE customers SET region_id = region_id WHERE id = 7`))",
      {
        mode: "apply",
        approve: [first.envelope.result as string],
        concurrency: 1,
      },
    );
    expect(applied.exit, JSON.stringify(applied.envelope.error)).toBe(EXIT.ok);
    expect(applied.envelope.changes).toMatchObject([
      { token: first.envelope.result, applied: true },
    ]);
  });

  it("a named tool over the table returns tokens, and one that counts it is refused", async () => {
    // A small Toolbox file whose source has the name of the run's source, so the tools run on the restricted source.
    const file = join(tmp, "tools.yaml");
    writeFileSync(
      file,
      [
        "kind: source\nname: shop\ntype: postgres\nhost: 127.0.0.1\nport: 5432\ndatabase: shop\nuser: nf_reader\npassword: unused",
        "kind: tool\nname: customer_names\ntype: postgres-sql\nsource: shop\ndescription: The customers of one region.\nparameters:\n  - name: region\n    type: integer\n    description: The region's id.\nstatement: SELECT id, name FROM customers WHERE region_id = $1 ORDER BY id",
        "kind: tool\nname: customer_count\ntype: postgres-sql\nsource: shop\ndescription: How many customers there are.\nstatement: SELECT count(*) AS n FROM customers",
      ].join("\n---\n"),
    );
    const toolbox = loadToolbox([file]);
    const rows = tokens(
      await attempt(
        "export default async () => [...await tools.customer_names({ region: 1 })]",
        { toolbox },
      ),
    );
    expect(rows[0]).toMatchObject({ id: expect.any(Number) });
    refused(
      await attempt(
        "export default async () => [...await tools.customer_count({})]",
        { toolbox },
      ),
    );
    // A resumed run reads the tool's result back from the journal, where it is already tokens.
    const first = await attempt(
      "export default async () => [...await tools.customer_names({ region: 2 })]",
      { toolbox },
    );
    const resumed = await attempt(
      "export default async () => [...await tools.customer_names({ region: 2 })]",
      { toolbox, resume: first.envelope.run.id },
    );
    expect(resumed.envelope.evidence[0]!.cached).toBe(true);
    expect(resumed.envelope.result).toEqual(first.envelope.result);
  });

  it("with trace tags on, the check reads the statement as written and the evidence keeps it untagged", async () => {
    const out = await attempt(
      "export default async () => [...await sql`SELECT name FROM customers ORDER BY id`.opts({ limit: 3 })]",
      { traceTags: true },
    );
    tokens(out);
    expect(out.envelope.evidence[0]!.statement).toBe(
      "SELECT name FROM customers ORDER BY id",
    );
    refused(
      await attempt(
        "export default async () => [...await sql`SELECT lower(name) AS n FROM customers`]",
        { traceTags: true },
      ),
    );
    const failed = await attempt(
      "export default async () => [...await sql`SELECT id FROM customers WHERE name::int = 1`]",
      { traceTags: true },
    );
    expect(failed.envelope.error).toMatchObject({
      code: "TYPE",
      sqlstate: "22P02",
      message: expect.stringContaining("withheld"),
    });
  });

  it("a statement that names no exposed table is not affected", async () => {
    const out = await attempt(
      "export default async () => (await sql`SELECT count(*)::int AS n FROM orders`)[0].n",
    );
    expect(out.envelope.result).toBe(20000);
  });

  it("a load into the workspace holds tokens, from a query and from rows the script holds", async () => {
    const out = await attempt(`export default async () => {
      const q = await local.table("c", sql\`SELECT id, name FROM customers\`);
      const h = await local.table("h", await sql\`SELECT id, name FROM customers WHERE id <= 10 ORDER BY id\`);
      const names = [...await local.sql\`SELECT name FROM c ORDER BY id LIMIT 5\`].map((r) => r.name);
      const same = (await local.sql\`SELECT count(*) AS n FROM c JOIN h ON h.id = c.id AND h.name = c.name\`)[0].n;
      const distinct = (await local.sql\`SELECT count(DISTINCT name) AS n FROM c\`)[0].n;
      return { columns: [q.columns, h.columns], names, same, distinct };
    }`);
    expect(out.exit, JSON.stringify(out.envelope.error)).toBe(EXIT.ok);
    const r = out.envelope.result as {
      columns: { name: string; type: string; nativeType: string }[][];
      names: string[];
      same: number;
      distinct: number;
    };
    // The restricted column is text in the workspace, whatever its type on the source; id keeps its type.
    for (const cols of r.columns)
      expect(cols).toEqual([
        expect.objectContaining({ name: "id", nativeType: "BIGINT" }),
        expect.objectContaining({
          name: "name",
          type: "text",
          nativeType: "VARCHAR",
        }),
      ]);
    expect(r.names).toHaveLength(5);
    for (const n of r.names) expect(n).toMatch(TOKEN);
    // Both loads hold the same tokens for the same rows, so neither load tokenized the other's tokens again.
    expect(r.same).toBe(10);
    expect(r.distinct).toBe(new Set(raw).size);
    const loads = out.envelope.evidence.filter((e) => e.kind === "load");
    expect(loads.map((e) => [e.table, e.rows])).toEqual([
      ["c", 2000],
      ["h", 10],
    ]);
  });

  it("a load refuses an exposed query that returns a column with no origin, and loads nothing", async () => {
    const out = await attempt(
      `export default async () => { await local.table("c", sql\`SELECT lower(name) AS n FROM customers\`); return 1; }`,
    );
    refused(out);
    expect(
      out.envelope.evidence.some(
        (e) => e.kind === "load" && e.rows !== undefined,
      ),
    ).toBe(false);
  });

  it("a join on tokens in the workspace works across two sources: equal values get equal tokens", async () => {
    // customers.region_id is restricted on one source and regions.id on another, so both join keys reach the
    // workspace as tokens, and the join must give the same region counts as the raw join on the server.
    const many = `export const meta = { name: "pg-restricted-join", description: "a join on tokens across sources", sources: "many" };\n`;
    const out = await attempt(
      `export default async () => {
        const c = await local.table("c", source("crm").sql\`SELECT id, region_id FROM customers\`);
        const r = await local.table("r", source("books").sql\`SELECT id, name FROM regions\`);
        const keys = [...await local.sql\`SELECT region_id FROM c ORDER BY id LIMIT 3\`].map((x) => x.region_id);
        const counts = [...await local.sql\`SELECT r.name AS region, count(*) AS n FROM c JOIN r ON r.id = c.region_id GROUP BY 1 ORDER BY 1\`];
        return { types: [c.columns.find((x) => x.name === "region_id").nativeType, r.columns.find((x) => x.name === "id").nativeType], keys, counts };
      }`,
      {
        sources: {
          crm: {
            connect: () => connectPostgres({ ...shop, name: "crm" }),
            restricted: [...RESTRICTED, "public.customers.region_id"],
          },
          books: {
            connect: () => connectPostgres({ ...shop, name: "books" }),
            restricted: ["public.regions.id"],
          },
        },
      },
      many,
    );
    expect(out.exit, JSON.stringify(out.envelope.error)).toBe(EXIT.ok);
    const r = out.envelope.result as {
      types: string[];
      keys: string[];
      counts: { region: string; n: number }[];
    };
    expect(r.types).toEqual(["VARCHAR", "VARCHAR"]);
    for (const k of r.keys) expect(k).toMatch(TOKEN);
    const oracle = (
      await admin.query(
        "SELECT r.name AS region, count(*)::int AS n FROM customers c JOIN regions r ON r.id = c.region_id GROUP BY 1 ORDER BY 1",
      )
    ).rows;
    expect(r.counts).toEqual(oracle);
    expect(r.counts.reduce((a, x) => a + x.n, 0)).toBe(2000);
  });

  it("catalog.sample returns tokens", async () => {
    const out = await attempt(
      "export default async () => [...await catalog.sample('customers', 20)]",
    );
    const rows = tokens(out);
    expect(rows).toHaveLength(20);
    expect(out.envelope.evidence[0]).toMatchObject({
      kind: "sql",
      statement: 'SELECT * FROM "public"."customers" LIMIT 20',
    });
  });

  it("catalog.profile gives a restricted column only its distinct count and share of nulls", async () => {
    const out = await attempt(
      "export default async () => [...await catalog.profile('customers')]",
    );
    expect(out.exit, JSON.stringify(out.envelope.error)).toBe(EXIT.ok);
    const rows = out.envelope.result as {
      column: string;
      restricted: boolean;
      distinct: number;
      nullShare: number;
      min: unknown;
      max: unknown;
      top: unknown[];
    }[];
    const name = rows.find((r) => r.column === "name")!;
    expect(name).toMatchObject({
      restricted: true,
      distinct: new Set(raw).size,
      nullShare: 0,
      min: null,
      max: null,
      top: [],
    });
    // The statement for the restricted column computes only counts; the other columns are measured in full.
    const statement = out.envelope.evidence.find(
      (e) => e.ref === (name as unknown as { ref: string }).ref,
    )!.statement!;
    expect(statement).toBe(
      'SELECT COUNT(*) AS "total", COUNT(*) - COUNT("name") AS "nulls", COUNT(DISTINCT "name") AS "distinct_values" FROM "public"."customers"',
    );
    expect(rows.find((r) => r.column === "id")).toMatchObject({
      restricted: false,
      min: 1,
      max: 2000,
    });
    // A resumed run reads the profile's statements back from the journal and passes them again.
    const resumed = await attempt(
      "export default async () => [...await catalog.profile('customers')]",
      { resume: out.envelope.run.id },
    );
    expect(resumed.exit, JSON.stringify(resumed.envelope.error)).toBe(EXIT.ok);
    expect(resumed.envelope.result).toEqual(out.envelope.result);
  }, 60_000);

  it("a script cannot send a profile's own statements, which only the profile may send", async () => {
    const out = await attempt(
      "export default async () => [...await catalog.profile('customers')]",
    );
    const built = out.envelope.evidence
      .filter((e) => e.kind === "sql")
      .map((e) => e.statement!);
    expect(built).toHaveLength(4);
    for (const text of built) {
      refused(
        await attempt(`export default async () => [...await sql\`${text}\`]`),
      );
      refused(
        await attempt(
          `export default async () => [...await sql\`${text}\`.opts({ built: true, internal: { built: true } })]`,
        ),
      );
    }
  }, 60_000);

  it("catalog.profile of a view over the table is refused", async () => {
    refused(
      await attempt(
        "export default async () => catalog.profile('customer_names')",
      ),
    );
  });
});

describe("tokens", () => {
  it("are equal for equal values, within a run, across runs and through a resume", async () => {
    const q =
      "export default async () => [...await sql`SELECT a.name AS a, b.name AS b FROM customers a JOIN customers b ON b.id = a.id WHERE a.id <= 3 ORDER BY a.id`]";
    const first = await attempt(q);
    const rows = first.envelope.result as { a: string; b: string }[];
    for (const r of rows) expect(r.a).toBe(r.b);
    expect(new Set(rows.map((r) => r.a)).size).toBe(3);
    expect((await attempt(q)).envelope.result).toEqual(rows);
    const resumed = await attempt(q, { resume: first.envelope.run.id });
    expect(resumed.envelope.evidence[0]!.cached).toBe(true);
    expect(resumed.envelope.result).toEqual(rows);
  });

  it("come from a key file that nf created with mode 600", () => {
    expect(statSync(tokenKeyFile).mode & 0o777).toBe(0o600);
  });
});

describe("nf run", () => {
  it("reads restricted: from nf.yaml and keeps the key in .nf/token.key beside it", () => {
    const dir = join(tmp, "cli");
    mkdirSync(dir, { recursive: true });
    const yaml = readFileSync(join(root, "examples", "nf.yaml"), "utf8")
      .replace("runsDir: ../.nf/runs", "runsDir: runs")
      .replace(
        "    writer:",
        "    restricted: [public.customers.name]\n    writer:",
      );
    expect(yaml).toContain("restricted: [public.customers.name]");
    writeFileSync(join(dir, "nf.yaml"), yaml);
    writeFileSync(
      join(dir, "names.ts"),
      META +
        "export default async () => [...await sql`SELECT name FROM customers ORDER BY id`.opts({ limit: 3 })]\n",
    );
    const cli = join(root, "dist", "src", "cli", "main.js");
    const stdout = execFileSync(
      process.execPath,
      [cli, "run", "names.ts", "--config", join(dir, "nf.yaml"), "--quiet"],
      { cwd: dir, encoding: "utf8" },
    );
    expect(leaks(stdout)).toEqual([]);
    const envelope = JSON.parse(stdout) as {
      ok: boolean;
      result: { name: string }[];
    };
    expect(envelope.ok).toBe(true);
    for (const row of envelope.result) expect(row.name).toMatch(TOKEN);
    expect(statSync(join(dir, ".nf", "token.key")).mode & 0o777).toBe(0o600);
    for (const f of filesUnder(join(dir, "runs")))
      expect(leaks(f.text), f.path).toEqual([]);
  });

  it("(j) keeps the key and .nf/.gitignore beside the root's nf.yaml when the run starts in a subfolder, and never rewrites the file", () => {
    // A repository whose nf.yaml is at its root, found by walking up from src/deep/ (docs/design/config.md).
    const dir = join(tmp, "repo-j");
    const deep = join(dir, "src", "deep");
    mkdirSync(join(dir, ".git"), { recursive: true });
    mkdirSync(deep, { recursive: true });
    const yaml = readFileSync(join(root, "examples", "nf.yaml"), "utf8")
      .replace("runsDir: ../.nf/runs", "runsDir: runs")
      .replace(
        "    writer:",
        "    restricted: [public.customers.name]\n    writer:",
      );
    writeFileSync(join(dir, "nf.yaml"), yaml);
    writeFileSync(
      join(deep, "names.ts"),
      META +
        "export default async () => [...await sql`SELECT name FROM customers ORDER BY id`.opts({ limit: 3 })]\n",
    );
    const env: Record<string, string | undefined> = {
      ...process.env,
      HOME: join(tmp, "home-j"),
    };
    delete env.NF_CONFIG;
    delete env.NF_RUNS_DIR;
    const cli = join(root, "dist", "src", "cli", "main.js");
    const names = () => {
      const envelope = JSON.parse(
        execFileSync(process.execPath, [cli, "run", "names.ts", "--quiet"], {
          cwd: deep,
          encoding: "utf8",
          env,
        }),
      ) as { ok: boolean; result: { name: string }[] };
      expect(envelope.ok).toBe(true);
      for (const row of envelope.result) expect(row.name).toMatch(TOKEN);
      return envelope.result.map((r) => r.name);
    };
    const nfDir = join(dir, ".nf");
    const gitignore = join(nfDir, ".gitignore");
    const first = names();
    expect(statSync(join(nfDir, "token.key")).mode & 0o777).toBe(0o600);
    expect(statSync(nfDir).mode & 0o777).toBe(0o700);
    expect(readFileSync(gitignore, "utf8")).toBe(
      "# Created by nf automatically.\n*\n",
    );
    expect(readdirSync(deep)).toEqual(["names.ts"]);
    // An existing .nf/.gitignore is left as the team wrote it.
    writeFileSync(gitignore, "!conformance/\n");
    expect(names()).toEqual(first);
    expect(readFileSync(gitignore, "utf8")).toBe("!conformance/\n");
    // A project whose .nf/ and key predate the file gets it on the next run.
    rmSync(gitignore);
    expect(names()).toEqual(first);
    expect(readFileSync(gitignore, "utf8")).toBe(
      "# Created by nf automatically.\n*\n",
    );
  });
});
