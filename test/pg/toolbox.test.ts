// The phase 4 gate for MCP Toolbox import, against the compose database: test/fixtures/toolbox/tools.yaml loads
// unchanged, each of its tools runs from a script as tools.<name>(...), the claim-filled parameter takes the
// token's value, a missing or bad token ends the run with AUTH_REQUIRED, and a script cannot pass that parameter.
// A local HTTP server plays the authorization server: it publishes a discovery document and a key set, and the
// test signs its tokens with the matching private key, so no outside service is involved.
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error: a plain JavaScript module without types
import { seed } from "../../examples/seed.mjs";
import { loadConfig } from "../../src/cli/config.js";
import { EXIT } from "../../src/runtime/errors.js";
import { type RunOptions, run } from "../../src/runtime/run.js";
import {
  invokeTool,
  listTools,
  loadToolbox,
  type Toolbox,
  toolboxSources,
} from "../../src/toolbox/index.js";

const root = new URL("../../", import.meta.url).pathname;
const fixture = join(root, "test", "fixtures", "toolbox", "tools.yaml");
const cli = join(root, "dist", "src", "cli", "main.js");
const adminUrl =
  process.env.NF_ADMIN_URL ??
  `postgres://postgres:nf-admin-dev@${process.env.NF_PGHOST ?? "127.0.0.1"}:${process.env.NF_PGPORT ?? "54329"}/${process.env.NF_PGDATABASE ?? "shop"}`;
const validate = new Ajv2020({ strict: false }).compile(
  JSON.parse(readFileSync(join(root, "spec", "envelope.schema.json"), "utf8")),
);
const admin = new pg.Client({ connectionString: adminUrl });
const tmp = mkdtempSync(join(tmpdir(), "nf-toolbox-"));
const CUSTOMER = 42;

let server: Server;
let base: string;
let tb: Toolbox;
let sign: (
  claims: Record<string, unknown>,
  opts?: { audience?: string; expires?: string | number | null; key?: "other" },
) => Promise<string>;
let token: string;

beforeAll(async () => {
  await seed(adminUrl);
  await admin.connect();
  const { publicKey, privateKey } = await generateKeyPair("RS256", {
    extractable: true,
  });
  const other = await generateKeyPair("RS256");
  const jwk = {
    ...(await exportJWK(publicKey)),
    kid: "k1",
    alg: "RS256",
    use: "sig",
  };
  server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/.well-known/openid-configuration")
      res.end(JSON.stringify({ issuer: base, jwks_uri: `${base}/jwks` }));
    else if (req.url === "/jwks") res.end(JSON.stringify({ keys: [jwk] }));
    else res.writeHead(404).end("{}");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  process.env.NF_TEST_AUTH_SERVER = base;
  sign = (claims, opts = {}) => {
    const jwt = new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(base)
      .setSubject("user-42")
      .setAudience(opts.audience ?? "nf-shop")
      .setIssuedAt();
    if (opts.expires !== null) jwt.setExpirationTime(opts.expires ?? "5m");
    return jwt.sign(opts.key === "other" ? other.privateKey : privateKey);
  };
  token = await sign({ customer_id: CUSTOMER });
  tb = loadToolbox([fixture]);
}, 60_000);
afterAll(async () => {
  await admin.end();
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(tmp, { recursive: true, force: true });
});

const META = `export const meta = { name: "toolbox-test", description: "a toolbox test" };\n`;
async function go(body: string, extra: Partial<RunOptions> = {}) {
  const out = await run({
    script: META + body,
    sources: toolboxSources(tb),
    toolbox: tb,
    runsDir: null,
    progress: () => {},
    ...extra,
  });
  expect(validate(out.envelope), JSON.stringify(validate.errors)).toBe(true);
  return out;
}

describe("the fixture tools.yaml", () => {
  it("loads unchanged, with its source, two tools, a toolset and an auth service", () => {
    expect(Object.keys(tb.sources)).toEqual(["shop-pg"]);
    expect(Object.keys(tb.tools).sort()).toEqual([
      "my_orders",
      "revenue-by-region",
    ]);
    expect(tb.toolsets).toEqual({ customer: ["my_orders"] });
    expect(tb.authServices["shop-auth"]).toMatchObject({
      type: "generic",
      audience: "nf-shop",
      authorizationServer: base,
    });
    expect(tb.warnings).toEqual([]);
  });

  it("lists its tools for an MCP server, without the parameter the identity fills", () => {
    const [orders] = listTools(tb, { toolset: "customer" });
    expect(orders).toMatchObject({
      name: "my_orders",
      source: "shop-pg",
      toolsets: ["customer"],
      authRequired: ["shop-auth"],
    });
    expect(Object.keys(orders!.parameters.properties)).toEqual(["status"]);
    expect(orders!.parameters.required).toEqual([]);
    const revenue = listTools(tb).find((t) => t.name === "revenue-by-region")!;
    expect(revenue.parameters).toMatchObject({
      required: ["region", "year"],
      properties: { year: { type: "integer", minimum: 2000, maximum: 2100 } },
    });
  });
});

describe("named tools from a script", () => {
  it("runs a tool with bound parameters and gives the oracle's revenue", async () => {
    const { exit, envelope } = await go(`export default async () => {
      const rows = await tools["revenue-by-region"]({ region: "Central", year: 2025 });
      return { region: rows[0].region, revenue: rows[0].revenue, ref: rows.ref };
    }`);
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    expect(envelope.result).toEqual({
      region: "Central",
      revenue: "1463915.10",
      ref: "q1",
    });
    expect(envelope.evidence[0]).toMatchObject({
      kind: "tool",
      tool: "revenue-by-region",
      label: "tools.revenue-by-region",
      source: "shop-pg",
      params: ["Central", 2025],
      rows: 1,
    });
    // The statement as sent: the file's statement without its trailing semicolon.
    expect(envelope.evidence[0]!.statement).toMatch(
      /^SELECT r\.name AS region[\s\S]*GROUP BY r\.name$/,
    );
  });

  it("fills the claim parameter from the token, and only the bound value reaches the evidence", async () => {
    const expected = (
      await admin.query(
        "SELECT id FROM orders WHERE customer_id = $1 AND status = 'shipped' ORDER BY order_date DESC, id",
        [CUSTOMER],
      )
    ).rows.map((r) => r.id);
    const { exit, envelope } = await go(
      `export default async () => (await tools.my_orders()).map((o) => o.id)`,
      { identity: { "shop-auth": token } },
    );
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    expect(expected.length).toBeGreaterThan(0);
    expect(envelope.result).toEqual(expected);
    expect(envelope.evidence[0]).toMatchObject({
      kind: "tool",
      tool: "my_orders",
      params: [CUSTOMER, "shipped"],
    });
    // Nothing else of the token, such as its subject, is in the envelope.
    expect(JSON.stringify(envelope)).not.toContain("user-42");
    expect(JSON.stringify(envelope)).not.toContain(token);
    // The authorization server is plain HTTP, which the envelope reports, as Toolbox logs it.
    expect(envelope.warnings.some((w) => /plain HTTP/.test(w))).toBe(true);
  });

  it("takes a value for an ordinary parameter beside the claim", async () => {
    const { exit, envelope } = await go(
      `export default async () => (await tools.my_orders({ status: "returned" })).length`,
      { identity: { "shop-auth": token } },
    );
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    expect(envelope.evidence[0]!.params).toEqual([CUSTOMER, "returned"]);
  });

  it("refuses a value for the claim parameter from the script with BAD_ARGS", async () => {
    const { exit, envelope } = await go(
      `export default async () => {
      try { return await tools.my_orders({ customer_id: 7 }); } catch (e) { return "caught"; }
    }`,
      { identity: { "shop-auth": token } },
    );
    expect(exit).toBe(EXIT.usage);
    expect(envelope.error).toMatchObject({ code: "BAD_ARGS", ref: "q1" });
    expect(envelope.error!.message).toMatch(
      /customer_id is filled from the run's identity/,
    );
    expect(envelope.evidence[0]!.rows).toBeUndefined();
  });

  it("refuses a call without a token with AUTH_REQUIRED, even inside parallel", async () => {
    const { exit, envelope } = await go(
      `export default async () => parallel([() => tools.my_orders()])`,
    );
    expect(exit).toBe(EXIT.signOn);
    expect(envelope.error).toMatchObject({ code: "AUTH_REQUIRED", ref: "q1" });
  });

  for (const [what, make] of [
    [
      "signed with another key",
      () => sign({ customer_id: CUSTOMER }, { key: "other" }),
    ],
    [
      "for another audience",
      () => sign({ customer_id: CUSTOMER }, { audience: "someone-else" }),
    ],
    [
      "that has expired",
      () =>
        sign(
          { customer_id: CUSTOMER },
          { expires: Math.floor(Date.now() / 1000) - 60 },
        ),
    ],
    ["that is not a JWT", async () => "not-a-token"],
    [
      "that never expires",
      () => sign({ customer_id: CUSTOMER }, { expires: null }),
    ],
  ] as const) {
    it(`ends the run before the script starts on a token ${what}`, async () => {
      const { exit, envelope } = await go(
        `export default async () => tools.my_orders()`,
        { identity: { "shop-auth": await make() } },
      );
      expect(exit).toBe(EXIT.signOn);
      expect(envelope.error!.code).toBe("AUTH_REQUIRED");
      expect(envelope.evidence).toEqual([]);
      expect(envelope.sources).toEqual([]);
    });
  }

  it("refuses a token without the claim the parameter needs", async () => {
    const { exit, envelope } = await go(
      `export default async () => tools.my_orders()`,
      { identity: { "shop-auth": await sign({}) } },
    );
    expect(exit).toBe(EXIT.signOn);
    expect(envelope.error!.message).toMatch(/has no claim customer_id/);
  });

  it("checks parameter types and declared limits before sending", async () => {
    for (const [args, pattern] of [
      [`{ region: "Central" }`, /year is required/],
      [`{ region: "Central", year: "2025" }`, /year must be of type integer/],
      [`{ region: "Central", year: 1999 }`, /year must be at least 2000/],
      [`{ region: "Central", year: 2025, extra: 1 }`, /no parameter extra/],
    ] as const) {
      const { exit, envelope } = await go(
        `export default async () => tools["revenue-by-region"](${args})`,
      );
      expect(exit, args).toBe(EXIT.usage);
      expect(envelope.error).toMatchObject({ code: "BAD_ARGS" });
      expect(envelope.error!.message).toMatch(pattern);
    }
    const bad = await go(
      `export default async () => tools.my_orders({ status: "lost" })`,
      { identity: { "shop-auth": token } },
    );
    expect(bad.envelope.error!.message).toMatch(/not among its allowed values/);
  });

  it("offers only the toolset's tools with a toolset", async () => {
    const { exit, envelope } = await go(
      `export default async () => tools["revenue-by-region"]({ region: "Central", year: 2025 })`,
      { toolset: "customer" },
    );
    expect(exit).toBe(EXIT.script);
    expect(envelope.error!.message).toMatch(
      /no tool revenue-by-region in this run. Tools: my_orders/,
    );
  });

  it("replays a tool call from the journal only under the same identity", async () => {
    const runsDir = join(tmp, "runs");
    const body = `export default async () => (await tools.my_orders()).length`;
    const first = await go(body, { identity: { "shop-auth": token }, runsDir });
    expect(first.exit).toBe(EXIT.ok);
    const replayed = await go(body, {
      identity: { "shop-auth": token },
      runsDir,
      replay: first.envelope.run.id,
      sources: {
        "shop-pg": {
          connect: () =>
            Promise.reject(new Error("a replay connects to nothing")),
        },
      },
    });
    expect(replayed.exit, JSON.stringify(replayed.envelope.error)).toBe(
      EXIT.ok,
    );
    expect(replayed.envelope.result).toBe(first.envelope.result);
    // Another customer's token makes another call: the journal does not have it.
    const other = await sign({ customer_id: CUSTOMER + 1 });
    const miss = await go(body, {
      identity: { "shop-auth": other },
      runsDir,
      replay: first.envelope.run.id,
    });
    expect(miss.envelope.error!.code).toBe("REPLAY_MISS");
  });

  it("answers a resumed tool call from the journal only for the same claim values", async () => {
    const runsDir = join(tmp, "runs-resume");
    const body = `export default async () => (await tools.my_orders()).length`;
    const first = await go(body, { identity: { "shop-auth": token }, runsDir });
    const same = await go(body, {
      identity: { "shop-auth": token },
      runsDir,
      resume: first.envelope.run.id,
    });
    expect(same.envelope.evidence[0]!.cached).toBe(true);
    const other = await go(body, {
      identity: { "shop-auth": await sign({ customer_id: CUSTOMER + 1 }) },
      runsDir,
      resume: first.envelope.run.id,
    });
    expect(other.exit, JSON.stringify(other.envelope.error)).toBe(EXIT.ok);
    expect(other.envelope.evidence[0]).toMatchObject({
      cached: false,
      params: [CUSTOMER + 1, "shipped"],
    });
  });

  it("refuses to invoke a tool the toolbox does not have, before connecting", async () => {
    await expect(invokeTool(tb, "nope", {}, { sources: {} })).rejects.toThrow(
      /there is no tool nope/,
    );
  });

  it("invokes one tool by name for the MCP server", async () => {
    const { exit, envelope } = await invokeTool(
      tb,
      "my_orders",
      {},
      { identity: { "shop-auth": token } },
    );
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    expect((envelope.result as unknown[]).length).toBeGreaterThan(0);
    expect(envelope.evidence.map((e) => e.kind)).toEqual(["tool"]);
  });
});

describe("more tool shapes", () => {
  const file = join(tmp, "template.yaml");
  let tt: Toolbox;
  beforeAll(() => {
    // The fixture's source, with queryParams that the connection must accept.
    writeFileSync(
      file,
      `${readFileSync(fixture, "utf8").split("\n---\n")[0]}
queryParams:
  sslmode: disable
---
kind: tool
name: orders_by_ids
type: postgres-sql
source: shop-pg
description: Orders by id, optionally with one status.
parameters:
  - name: ids
    type: array
    description: Ids.
    items:
      name: id
      type: integer
      description: An id.
  - name: status
    type: string
    description: A status.
    required: false
statement: SELECT id FROM orders WHERE id = ANY($1) AND ($2::text IS NULL OR status = $2) ORDER BY id
---
kind: authService
name: scoped
type: generic
audience: nf-shop
authorizationServer: \${NF_TEST_AUTH_SERVER}
scopesRequired: [orders:read]
---
kind: tool
name: scoped_count
type: postgres-sql
source: shop-pg
description: Count the orders.
statement: SELECT COUNT(*)::int AS n FROM orders
authRequired: [scoped]
---
kind: tool
name: capped_count
type: postgres-sql
source: shop-pg
description: Count the orders of the customer in the token, for customers 7 and 42 only.
parameters:
  - name: customer_id
    type: integer
    description: From the token.
    maxValue: 100
    allowedValues: ["7", "42", "500"]
    authServices:
      - name: scoped
        field: customer_id
statement: SELECT COUNT(*)::int AS n FROM orders WHERE customer_id = $1
---
kind: tool
name: count_rows
type: postgres-sql
source: shop-pg
description: Count the rows of one table.
templateParameters:
  - name: table
    type: string
    description: The table.
statement: SELECT COUNT(*) AS n FROM {{.table}}
`,
    );
    tt = loadToolbox([file]);
  });
  const call = (table: string) =>
    run({
      script: `${META}export default async () => (await tools.count_rows({ table: ${JSON.stringify(table)} }))[0].n`,
      sources: toolboxSources(tt),
      toolbox: tt,
      runsDir: null,
    });

  it("writes a name the catalog has as a quoted identifier", async () => {
    const { exit, envelope } = await call("regions");
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    expect(envelope.result).toBe(5);
    expect(envelope.evidence[0]!.statement).toBe(
      'SELECT COUNT(*) AS n FROM "regions"',
    );
  });

  const script = (body: string, extra: Partial<RunOptions> = {}) =>
    run({
      script: `${META}export default async () => ${body}`,
      sources: toolboxSources(tt),
      toolbox: tt,
      runsDir: null,
      ...extra,
    });

  it("binds an array, and NULL for an optional parameter left out", async () => {
    const all = await script(
      `(await tools.orders_by_ids({ ids: [3, 1, 2] })).map((r) => r.id)`,
    );
    expect(all.exit, JSON.stringify(all.envelope.error)).toBe(EXIT.ok);
    expect(all.envelope.result).toEqual([1, 2, 3]);
    expect(all.envelope.evidence[0]!.params).toEqual([[3, 1, 2], null]);
    const expected = (
      await admin.query(
        "SELECT id FROM orders WHERE id = ANY($1) AND status = 'shipped' ORDER BY id",
        [[1, 2, 3, 4, 5, 6, 7, 8]],
      )
    ).rows.map((r) => r.id);
    const shipped = await script(
      `(await tools.orders_by_ids({ ids: [1, 2, 3, 4, 5, 6, 7, 8], status: "shipped" })).map((r) => r.id)`,
    );
    expect(shipped.envelope.result).toEqual(expected);
    const bad = await script(`tools.orders_by_ids({ ids: [1, "2"] })`);
    expect(bad.envelope.error).toMatchObject({ code: "BAD_ARGS" });
  });

  it("checks the scopes a generic auth service requires", async () => {
    const ok = await script(`(await tools.scoped_count())[0].n`, {
      identity: { scoped: await sign({ scope: "profile orders:read" }) },
    });
    expect(ok.exit, JSON.stringify(ok.envelope.error)).toBe(EXIT.ok);
    expect(ok.envelope.result).toBe(20000);
    const without = await script(`(await tools.scoped_count())[0].n`, {
      identity: { scoped: await sign({ scope: "profile" }) },
    });
    expect(without.exit).toBe(EXIT.signOn);
    expect(without.envelope.error!.message).toMatch(
      /lacks the scopes orders:read/,
    );
  });

  it("holds a claim's value to the checks its parameter declares, and names the check, not the value", async () => {
    const as = async (customer: number) =>
      script(`(await tools.capped_count())[0].n`, {
        identity: {
          scoped: await sign({ scope: "orders:read", customer_id: customer }),
        },
      });
    const ok = await as(CUSTOMER);
    expect(ok.exit, JSON.stringify(ok.envelope.error)).toBe(EXIT.ok);
    expect(ok.envelope.result).toBe(
      (
        await admin.query(
          "SELECT COUNT(*)::int AS n FROM orders WHERE customer_id = $1",
          [CUSTOMER],
        )
      ).rows[0].n,
    );
    for (const [customer, rule] of [
      [500, "maxValue"],
      [8, "allowedValues"],
    ] as const) {
      const { exit, envelope } = await as(customer);
      expect(exit, String(customer)).toBe(EXIT.signOn);
      expect(envelope.error).toMatchObject({ code: "AUTH_REQUIRED" });
      expect(envelope.error!.message).toContain(
        `fails the ${rule} check of customer_id`,
      );
      expect(envelope.error!.message).not.toContain(String(customer));
      // Nothing was sent.
      expect(envelope.evidence[0]).not.toHaveProperty("rows");
    }
  });

  it("counts the catalog read of a template parameter against the statement budget", async () => {
    const ok = await call("regions");
    expect(ok.envelope.budget.statements.spent).toBe(2);
    const over = await run({
      script: `${META}export default async () => tools.count_rows({ table: "regions" })`,
      sources: toolboxSources(tt),
      toolbox: tt,
      runsDir: null,
      budget: { statements: 1 },
    });
    expect(over.envelope.error).toMatchObject({ code: "BUDGET_EXCEEDED" });
  });

  it("refuses a value that is not a table or a column of the source", async () => {
    for (const v of ["nowhere", "regions; DROP TABLE regions", 'regions" --']) {
      const { exit, envelope } = await call(v);
      expect(exit, v).toBe(EXIT.usage);
      expect(envelope.error!.code).toBe("BAD_ARGS");
    }
  });
});

describe("the command line", () => {
  it("runs a tool with --tools-file and --auth and no nf.yaml", async () => {
    const script = join(tmp, "orders.ts");
    const tokenFile = join(tmp, "token");
    writeFileSync(
      script,
      `${META}export default async () => (await tools.my_orders()).length;\n`,
    );
    writeFileSync(tokenFile, token + "\n");
    // Asynchronously, so that this process's authorization server can answer the command.
    const r = await new Promise<{ status: number | null; stdout: string }>(
      (done) => {
        const child = execFile(
          process.execPath,
          [
            cli,
            "run",
            script,
            "--tools-file",
            fixture,
            "--auth",
            `shop-auth=${tokenFile}`,
            "--toolset",
            "customer",
            "--no-journal",
            "--quiet",
          ],
          {
            cwd: tmp,
            encoding: "utf8",
            env: { ...process.env, NF_CONFIG: "" },
          },
          (_e, stdout) => done({ status: child.exitCode, stdout }),
        );
      },
    );
    const doc = JSON.parse(r.stdout);
    expect(r.status, JSON.stringify(doc.error)).toBe(EXIT.ok);
    expect(doc.evidence[0]).toMatchObject({
      kind: "tool",
      tool: "my_orders",
      source: "shop-pg",
    });
  });

  it("reads the Toolbox files that nf.yaml lists under toolbox:", () => {
    const dir = mkdtempSync(join(tmp, "cfg-"));
    writeFileSync(join(dir, "nf.yaml"), `toolbox:\n  - ${fixture}\n`);
    const cfg = loadConfig(join(dir, "nf.yaml"));
    expect(Object.keys(cfg.sources)).toEqual(["shop-pg"]);
    expect(cfg.sources["shop-pg"]).toMatchObject({
      type: "postgres",
      user: "nf_reader",
      toolbox: fixture,
    });
    expect(Object.keys(cfg.toolbox!.tools).sort()).toEqual([
      "my_orders",
      "revenue-by-region",
    ]);
  });
});
