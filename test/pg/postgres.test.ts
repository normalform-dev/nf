// The PostgreSQL adapter and the whole runtime against a real server: the compose container
// (npm run db:up). Each file reseeds the shop, so the numbers are the oracle's numbers.
//   NF_PGHOST, NF_PGPORT    default 127.0.0.1:54329
//   NF_ADMIN_URL            the admin connection the seed uses
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error: a plain JavaScript module without types
import { seed } from "../../examples/seed.mjs";
import {
  connectPostgres,
  type PostgresConfig,
} from "../../src/adapters/postgres/index.js";
import { loadConfig, resolveSource } from "../../src/cli/config.js";
import { EXIT } from "../../src/runtime/errors.js";
import { NF_GITIGNORE } from "../../src/runtime/nf-dir.js";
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
const tmp = mkdtempSync(join(tmpdir(), "nf-pg-"));
const admin = new pg.Client({ connectionString: adminUrl });

const script = (name: string) =>
  readFileSync(join(root, "examples", "scripts", name), "utf8");
const META = `export const meta = { name: "pg-test", description: "an integration test" };\n`;

async function go(
  text: string,
  extra: Partial<RunOptions> = {},
  cfg: PostgresConfig = shop,
) {
  const out = await run({
    script: /export const meta\b/.test(text) ? text : META + text,
    sources: { shop: { connect: () => connectPostgres(cfg) } },
    runsDir: null,
    progress: () => {},
    ...extra,
  });
  expect(validate(out.envelope), JSON.stringify(validate.errors)).toBe(true);
  return out;
}

const skuTotals = async () =>
  (
    await admin.query(
      "SELECT COUNT(*)::int AS n, SUM(quantity)::int AS q FROM order_lines WHERE sku = 'SKU-0042'",
    )
  ).rows[0];
const allTotals = async () =>
  (
    await admin.query(
      "SELECT COUNT(*)::int AS n, SUM(quantity)::int AS q FROM order_lines",
    )
  ).rows[0];

beforeAll(async () => {
  await seed(adminUrl);
  await admin.connect();
}, 60_000);
afterAll(async () => {
  await admin.end();
  rmSync(tmp, { recursive: true, force: true });
});

describe("reading", () => {
  it("returns the oracle's revenue numbers", async () => {
    const { exit, envelope } = await go(script("revenue.ts"), {
      args: { year: 2025 },
    });
    expect(exit).toBe(EXIT.ok);
    const r = envelope.result as {
      byRegion: Record<string, string>;
      byMonth: {
        region: string;
        month: string;
        orders: number;
        revenue: string;
      }[];
      top5: unknown[];
    };
    expect(r.byRegion).toEqual({
      Central: "1463915.10",
      East: "1619740.69",
      North: "1300494.52",
      South: "1530335.57",
      West: "1587669.66",
    });
    expect(r.byMonth).toHaveLength(60);
    expect(r.byMonth[0]).toEqual({
      region: "Central",
      month: "2025-01",
      orders: 148,
      revenue: "111447.48",
    });
    expect(r.top5).toHaveLength(5);
    expect(envelope.sources[0]).toMatchObject({
      engine: "postgresql",
      level: 3,
      identity: { user: "nf_reader", can_write: false },
    });
  });

  it("catches a misspelled column at describe, with the real names", async () => {
    const { exit, envelope } = await go(script("checks.ts"), {
      args: { case: "typo" },
    });
    expect(exit).toBe(EXIT.query);
    expect(envelope.error).toMatchObject({
      code: "UNKNOWN_COLUMN",
      sqlstate: "42703",
    });
    expect(envelope.error?.candidates).toContain("orders.order_date");
  });

  it("describes a statement without running it", async () => {
    const { envelope } = await go(script("checks.ts"), {
      args: { case: "describe" },
    });
    expect(envelope.result).toEqual([
      expect.objectContaining({ name: "id", type: "integer" }),
      expect.objectContaining({ name: "order_date", type: "date" }),
      expect.objectContaining({ name: "total", type: "decimal" }),
      expect.objectContaining({ name: "line_count", type: "integer" }),
    ]);
  });

  it("gives portable values: wide integers, decimals, dates and timestamps", async () => {
    const { envelope } = await go(`export default async () => (await sql\`
      SELECT 9007199254740993::int8 AS big, 42::int8 AS small, 1.50::numeric(10,2) AS d, 0.1::float8 AS f,
             DATE '2025-01-02' AS day, TIMESTAMP '2025-01-02 03:04:05.5' AS ts, TIMESTAMPTZ '2025-01-02 03:04:05+02' AS tstz,
             true AS b, '{"a":1}'::jsonb AS j, '\\\\x0102'::bytea AS raw, NULL::int AS nothing\`)[0]`);
    expect(envelope.result).toEqual({
      big: "9007199254740993",
      small: 42,
      d: "1.50",
      f: 0.1,
      day: "2025-01-02",
      // A timestamp without a time zone has no Z. Both keep the engine's own fractional digits.
      ts: "2025-01-02T03:04:05.5",
      tstz: "2025-01-02T01:04:05Z",
      b: true,
      j: { a: 1 },
      raw: "AQI=",
      nothing: null,
    });
  });

  it("fetches one row past the limit to know that a result was cut", async () => {
    const { envelope } = await go(
      `export default async () => { const r = await sql\`SELECT id FROM order_lines ORDER BY id\`.opts({ limit: 10 }); return [r.length, r.truncated, r[9].id]; }`,
    );
    expect(envelope.result).toEqual([10, true, 10]);
  });

  it("reads the catalog", async () => {
    const { envelope } = await go(script("checks.ts"), {
      args: { case: "catalog" },
    });
    const c = envelope.result as {
      tables: { name: string }[];
      columns: { name: string; primaryKey: boolean }[];
      keys: { kind: string; columns: string[] }[];
    };
    expect(c.tables.map((t) => t.name).sort()).toEqual([
      "customers",
      "order_lines",
      "orders",
      "regions",
    ]);
    expect(c.columns.find((x) => x.name === "id")?.primaryKey).toBe(true);
    expect(c.keys).toContainEqual(
      expect.objectContaining({ kind: "primary", columns: ["id"] }),
    );
    expect(c.keys).toContainEqual(
      expect.objectContaining({ kind: "foreign", columns: ["customer_id"] }),
    );
  });
});

describe("read-only", () => {
  it("refuses hidden writes, and the data does not change", async () => {
    const before = await allTotals();
    for (const c of ["hidden-write-1", "hidden-write-2"]) {
      const { exit, envelope } = await go(script("checks.ts"), {
        args: { case: c },
      });
      expect(exit, c).toBe(EXIT.refused);
      expect(envelope.error?.code, c).toBe("READ_ONLY");
    }
    const tries = [
      "COMMIT; DELETE FROM order_lines",
      "SELECT 1 FROM order_lines FOR UPDATE",
      "SELECT set_config('transaction_read_only', 'off', false)",
    ];
    for (const t of tries) {
      const { exit } = await go(`export default async () => sql\`${t}\``);
      expect(exit, t).not.toBe(EXIT.ok);
    }
    // A session setting made by one statement is rolled back with it, so the next statement is still read-only.
    const { exit, envelope } = await go(`export default async () => {
      await sql\`SELECT set_config('default_transaction_read_only', 'off', false)\`;
      return sql\`WITH gone AS (DELETE FROM order_lines WHERE id = 1 RETURNING id) SELECT COUNT(*) AS n FROM gone\`;
    }`);
    expect(exit).toBe(EXIT.refused);
    expect(envelope.error?.code).toBe("READ_ONLY");
    expect(await allTotals()).toEqual(before);
  });

  it("denies COPY TO PROGRAM to the reading identity", async () => {
    const { exit, envelope } = await go(
      "export default async () => sql`COPY (SELECT 1) TO PROGRAM 'touch /tmp/nf-pwned'`",
    );
    expect(exit).toBe(EXIT.refused);
    expect(envelope.error?.code).toMatch(/DENIED|READ_ONLY/);
  });

  it("refuses a superuser as the reading identity", async () => {
    const { exit, envelope } = await go(
      "export default async () => 1",
      {},
      { ...reader, user: "postgres", password: "nf-admin-dev" },
    );
    expect(exit).toBe(EXIT.signOn);
    expect(envelope.error?.code).toBe("IDENTITY_UNSAFE");
  });

  it("refuses a reading identity that may write, unless the source allows it", async () => {
    const writerAsReader = {
      ...reader,
      user: "nf_writer",
      password: "nf-writer-dev",
    };
    const refused = await go(
      "export default async () => 1",
      {},
      writerAsReader,
    );
    expect(refused.exit).toBe(EXIT.signOn);
    expect(refused.envelope.error?.code).toBe("IDENTITY_MAY_WRITE");
    const before = await skuTotals();
    const allowed = await run({
      script:
        META +
        "export default async () => sql`UPDATE order_lines SET quantity = 0 WHERE sku = 'SKU-0042'`",
      sources: {
        shop: {
          connect: () => connectPostgres(writerAsReader),
          allowWritableReader: true,
        },
      },
      runsDir: null,
      progress: () => {},
    });
    expect(allowed.envelope.sources[0]!.identity.can_write).toBe(true);
    expect(allowed.exit).toBe(EXIT.refused);
    expect(await skuTotals()).toEqual(before);
  });
});

describe("limits", () => {
  it("refuses a statement whose estimate is over the limit, before it runs", async () => {
    const { exit, envelope } = await go(
      "export default async () => sql`SELECT id, order_id, amount FROM order_lines WHERE quantity >= ${1}`",
      { budget: { estimatedRows: 1000 } },
    );
    expect(exit).toBe(EXIT.budget);
    expect(envelope.error?.code).toBe("ESTIMATE_EXCEEDED");
    expect(
      envelope.evidence.some((e) => e.kind === "sql" && e.rows !== undefined),
    ).toBe(false);
  });

  it("times a statement out at the source's deadline", async () => {
    const { exit, envelope } = await go(
      "export default async () => sql`SELECT pg_sleep(5)`",
      {},
      { ...shop, statementTimeoutMs: 300 },
    );
    expect(exit).toBe(EXIT.query);
    expect(envelope.error).toMatchObject({
      code: "TIMEOUT",
      sqlstate: "57014",
    });
  });

  it("cancels the statement on the server when the time budget is spent", async () => {
    const t = performance.now();
    const { exit, envelope } = await go(
      "export default async () => sql`SELECT pg_sleep(30)`",
      { budget: { seconds: 1 } },
    );
    expect(exit).toBe(EXIT.budget);
    expect(envelope.error?.code).toBe("TIME_EXCEEDED");
    expect(performance.now() - t).toBeLessThan(10_000);
    const left = await admin.query(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE query LIKE '%pg_sleep(30)%' AND pid <> pg_backend_pid()",
    );
    expect(left.rows[0].n).toBe(0);
  }, 20_000);
});

describe("changes", () => {
  const change = (mode: "propose" | "apply", approve?: string[]) =>
    go(script("checks.ts"), {
      mode,
      args: { case: "change", apply: mode === "apply" },
      ...(approve ? { approve } : {}),
    });

  it("proposes without changing anything, applies only with approval, and only once", async () => {
    const base = await skuTotals();
    expect(base).toEqual({ n: 149, q: 762 });
    const observe = await go(script("checks.ts"), { args: { case: "change" } });
    expect(observe.exit).toBe(EXIT.refused);

    const proposed = await change("propose");
    expect(proposed.exit).toBe(EXIT.ok);
    const c = (
      proposed.envelope.result as {
        proposed: {
          token: string;
          affected: number;
          sample: {
            before: { quantity: number }[];
            after: { quantity: number }[];
          };
        };
      }
    ).proposed;
    expect(c.affected).toBe(149);
    expect(c.sample.after[0]!.quantity).toBe(c.sample.before[0]!.quantity + 1);
    expect(await skuTotals()).toEqual(base);

    const unapproved = await change("apply");
    expect(unapproved.exit).toBe(EXIT.approval);
    expect(await skuTotals()).toEqual(base);

    const applied = await change("apply", [c.token]);
    expect(applied.exit).toBe(EXIT.ok);
    expect(await skuTotals()).toEqual({ n: 149, q: 911 });

    const again = await change("apply", [c.token]);
    expect(again.exit).toBe(EXIT.approval);
    expect(await skuTotals()).toEqual({ n: 149, q: 911 });
  });

  it("rolls back a change whose rows moved between propose and apply", async () => {
    const update =
      'sql`UPDATE order_lines SET quantity = quantity + ${1} WHERE sku = ${"SKU-0042"}`';
    const first = await go(`export default async () => propose(${update})`, {
      mode: "propose",
    });
    const token = (first.envelope.result as { token: string }).token;
    // The run proposes, waits on the database, then applies. Someone else changes a row while it waits.
    const running = go(
      `export default async () => { const c = await propose(${update}); await sql\`SELECT pg_sleep(1.5)\`; return apply(c); }`,
      { mode: "apply", approve: [token] },
    );
    await new Promise((r) => setTimeout(r, 700));
    await admin.query(
      "UPDATE order_lines SET quantity = quantity + 5 WHERE id = (SELECT min(id) FROM order_lines WHERE sku = 'SKU-0042')",
    );
    const moved = await skuTotals();
    const { exit, envelope } = await running;
    expect(exit).toBe(EXIT.approval);
    expect(envelope.error?.code).toBe("CHANGE_DRIFTED");
    expect(await skuTotals()).toEqual(moved);
  });
});

describe("nf types", () => {
  it("writes row types that make tsc reject a misspelled column", () => {
    const dir = join(tmp, "project");
    mkdirSync(join(dir, "scripts"), { recursive: true });
    writeFileSync(
      join(dir, "scripts", "good.ts"),
      META +
        "export default async () => { const r = await sql<OrdersRow>`SELECT * FROM orders`; return r[0]?.order_date; }\n",
    );
    const cli = join(root, "dist", "src", "cli", "main.js");
    execFileSync(
      process.execPath,
      [
        cli,
        "types",
        "--config",
        join(root, "examples", "nf.yaml"),
        "--out",
        join(dir, ".nf", "types"),
        "--scripts",
        join(dir, "scripts"),
      ],
      { cwd: dir },
    );
    const tsc = join(root, "node_modules", "typescript", "bin", "tsc");
    execFileSync(process.execPath, [
      tsc,
      "-p",
      join(dir, ".nf", "types", "tsconfig.json"),
    ]);
    // This .nf is not the one beside nf.yaml, so nf writes no .gitignore into it.
    expect(existsSync(join(dir, ".nf", ".gitignore"))).toBe(false);
    writeFileSync(
      join(dir, "scripts", "bad.ts"),
      META +
        "export default async () => { const r = await sql<OrdersRow>`SELECT * FROM orders`; return r[0]?.order_dat; }\n",
    );
    let out = "";
    try {
      execFileSync(
        process.execPath,
        [tsc, "-p", join(dir, ".nf", "types", "tsconfig.json")],
        { encoding: "utf8" },
      );
    } catch (e) {
      out = String((e as { stdout?: string }).stdout);
    }
    expect(out).toMatch(/bad\.ts.*order_dat/);
  }, 60_000);

  it("(k) writes .nf/types beside nf.yaml from a subfolder, with a tsconfig that checks the scripts/ beside it", () => {
    // A repository whose nf.yaml is at its root, found by walking up from src/deep/ (docs/design/config.md).
    const dir = join(tmp, "repo-k");
    const deep = join(dir, "src", "deep");
    mkdirSync(join(dir, ".git"), { recursive: true });
    mkdirSync(deep, { recursive: true });
    mkdirSync(join(dir, "scripts"));
    writeFileSync(
      join(dir, "nf.yaml"),
      readFileSync(join(root, "examples", "nf.yaml"), "utf8"),
    );
    writeFileSync(
      join(dir, "scripts", "bad.ts"),
      META +
        "export default async () => { const r = await sql<OrdersRow>`SELECT * FROM orders`; return r[0]?.order_dat; }\n",
    );
    const env: Record<string, string | undefined> = {
      ...process.env,
      HOME: join(tmp, "home-k"),
    };
    delete env.NF_CONFIG;
    const cli = join(root, "dist", "src", "cli", "main.js");
    const types = join(realpathSync(dir), ".nf", "types");
    const doc = JSON.parse(
      execFileSync(process.execPath, [cli, "types"], {
        cwd: deep,
        encoding: "utf8",
        env,
      }),
    ) as { ok: boolean; wrote: string[] };
    expect(doc).toEqual({
      ok: true,
      wrote: ["script.d.ts", "tables.d.ts", "tsconfig.json"].map((f) =>
        join(types, f),
      ),
    });
    expect(readdirSync(deep)).toEqual([]);
    expect(
      JSON.parse(readFileSync(join(types, "tsconfig.json"), "utf8")).include,
    ).toContain("../../scripts/**/*.ts");
    expect(readFileSync(join(dir, ".nf", ".gitignore"), "utf8")).toBe(
      NF_GITIGNORE,
    );
    let out = "";
    try {
      execFileSync(
        process.execPath,
        [
          join(root, "node_modules", "typescript", "bin", "tsc"),
          "-p",
          join(types, "tsconfig.json"),
        ],
        { encoding: "utf8" },
      );
    } catch (e) {
      out = String((e as { stdout?: string }).stdout);
    }
    expect(out).toMatch(/bad\.ts.*order_dat/);
    // An --out that names the same .nf through a symbolic link still gets the .gitignore.
    rmSync(join(dir, ".nf", ".gitignore"));
    const link = join(tmp, "repo-k-link");
    symlinkSync(dir, link);
    execFileSync(
      process.execPath,
      [cli, "types", "--out", join(link, ".nf", "types")],
      { cwd: deep, env },
    );
    expect(existsSync(join(dir, ".nf", ".gitignore"))).toBe(true);
    // An explicit --out and --scripts stay relative to the current folder, and a folder outside that .nf gets no .gitignore.
    execFileSync(
      process.execPath,
      [cli, "types", "--out", "out", "--scripts", "mine"],
      { cwd: deep, env },
    );
    expect(readdirSync(join(deep, "out")).sort()).toEqual([
      "script.d.ts",
      "tables.d.ts",
      "tsconfig.json",
    ]);
    expect(
      JSON.parse(readFileSync(join(deep, "out", "tsconfig.json"), "utf8"))
        .include,
    ).toContain("../mine/**/*.ts");
    expect(existsSync(join(deep, "out", ".gitignore"))).toBe(false);
  }, 60_000);
});
