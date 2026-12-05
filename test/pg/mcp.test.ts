// The third item of the phase 4 gate: an MCP client from the SDK starts the built `nf mcp` as a child process,
// connects over stdio and, with only the server's three tools, runs the revenue question and gets the oracle's
// figures. A second server, started on the fixture tools.yaml with a token in NF_AUTH_SHOP_AUTH, offers each named
// tool as an MCP tool, and the claim-filled parameter takes the token's value. A local HTTP server plays the
// authorization server, as in toolbox.test.ts, so no outside service is involved.
import { spawn, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listRuns } from "../../src/cli/runs.js";
import { REVENUE_2025 } from "../../src/conformance/oracle.js";
// @ts-expect-error: a plain JavaScript module without types
import { seed } from "../../examples/seed.mjs";

const root = new URL("../../", import.meta.url).pathname;
const cli = join(root, "dist", "src", "cli", "main.js");
const fixture = join(root, "test", "fixtures", "toolbox", "tools.yaml");
const revenue = readFileSync(
  join(root, "examples", "scripts", "revenue.ts"),
  "utf8",
);
const adminUrl =
  process.env.NF_ADMIN_URL ??
  `postgres://postgres:nf-admin-dev@${process.env.NF_PGHOST ?? "127.0.0.1"}:${process.env.NF_PGPORT ?? "54329"}/${process.env.NF_PGDATABASE ?? "shop"}`;
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "nf-mcp-pg-")));
const CUSTOMER = 42;

// The SDK's client gives the child only a few variables of its own environment (PATH, HOME and the like), so the
// database's coordinates are passed explicitly, as an MCP client's configuration would pass them.
const dbEnv = Object.fromEntries(
  ["NF_PGHOST", "NF_PGPORT", "NF_PGDATABASE", "NF_READER_PASSWORD"]
    .filter((k) => process.env[k])
    .map((k) => [k, process.env[k]!]),
);

let server: Server;
let base: string;
let token: string;
const clients: Client[] = [];

beforeAll(async () => {
  await seed(adminUrl);
  const { publicKey, privateKey } = await generateKeyPair("RS256", {
    extractable: true,
  });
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
  token = await new SignJWT({ customer_id: CUSTOMER })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(base)
    .setSubject("user-42")
    .setAudience("nf-shop")
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
}, 60_000);
afterAll(async () => {
  for (const c of clients) await c.close();
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(tmp, { recursive: true, force: true });
});

/** Start nf mcp with these arguments and connect an SDK client to it. Its stderr is kept for the test to read. */
async function start(
  args: string[],
  env: Record<string, string>,
  cwd: string,
): Promise<{ client: Client; stderr: () => string }> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, "mcp", ...args],
    env: { ...dbEnv, ...env },
    cwd,
    stderr: "pipe",
  });
  let err = "";
  transport.stderr!.on("data", (d) => (err += String(d)));
  const client = new Client({ name: "nf-gate", version: "0" });
  await client.connect(transport);
  clients.push(client);
  return { client, stderr: () => err };
}

type Result = { isError?: boolean; content: { type: string; text: string }[] };
const call = async (c: Client, name: string, args: Record<string, unknown>) =>
  (await c.callTool({ name, arguments: args })) as Result;
const json = (r: Result) => JSON.parse(r.content[0]!.text);

describe("nf mcp with its three tools", () => {
  // A project of its own, so that no saved scripts sit beside its nf.yaml: examples/scripts/ would be listed.
  const dir = join(tmp, "project");
  const runsDir = join(tmp, "runs");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "nf.yaml"),
    readFileSync(join(root, "examples", "nf.yaml"), "utf8").replace(
      /^runsDir:.*$/m,
      "",
    ),
  );

  it("runs the revenue question through search, describe and run, and gets the oracle's figures", async () => {
    const { client, stderr } = await start(
      ["--config", join(dir, "nf.yaml")],
      { NF_RUNS_DIR: runsDir },
      dir,
    );
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual([
      "search",
      "describe",
      "run",
      "guide",
    ]);

    const found = await call(client, "search", { text: "region" });
    expect(found.isError, found.content[0]!.text).toBeUndefined();
    expect(json(found).catalog).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: "shop",
          kind: "table",
          schema: "public",
          table: "regions",
          column: null,
        }),
        expect.objectContaining({
          source: "shop",
          kind: "column",
          table: "customers",
          column: "region_id",
        }),
      ]),
    );

    const types = await call(client, "describe", { source: "shop" });
    expect(types.isError, types.content[0]!.text).toBeUndefined();
    expect(types.content[0]!.text).toMatch(
      /interface RegionsRow \{[\s\S]*name: string;/,
    );
    expect(types.content[0]!.text).toMatch(
      /interface OrderLinesRow \{[\s\S]*amount: string;/,
    );

    const columns = await call(client, "describe", {
      statement:
        "SELECT r.name AS region, SUM(l.amount) AS revenue FROM order_lines l JOIN orders o ON o.id = l.order_id JOIN customers c ON c.id = o.customer_id JOIN regions r ON r.id = c.region_id GROUP BY r.name",
    });
    expect(json(columns).columns.map((c: { name: string }) => c.name)).toEqual([
      "region",
      "revenue",
    ]);

    const r = await call(client, "run", {
      script: revenue,
      args: { year: 2025 },
    });
    expect(r.isError, r.content[0]!.text).toBeUndefined();
    const env = json(r);
    expect(env.ok).toBe(true);
    expect(env.result.byRegion).toEqual(REVENUE_2025);
    expect(env.result.byRegion.Central).toBe("1463915.10");
    expect(env.evidence.length).toBe(2);

    // Each call was one run with its own run folder, which nf runs lists.
    expect(listRuns(runsDir)).toHaveLength(4);
    expect(listRuns(runsDir)[0]!.id).toBe(env.run.id);
    // Nothing but the protocol went to stdout: the client would have failed to parse anything else. Progress went to stderr.
    expect(stderr()).toMatch(/nf mcp: serving shop on stdio/);
  }, 60_000);

  it("refuses apply with a message that says to apply from the CLI", async () => {
    const { client } = await start(
      ["--config", join(dir, "nf.yaml"), "--mode", "propose", "--quiet"],
      { NF_RUNS_DIR: runsDir },
      dir,
    );
    const r = await call(client, "run", {
      script: revenue,
      args: { year: 2025 },
      mode: "apply",
    });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toMatch(/nf run --mode apply --approve <token>/);
  }, 60_000);

  it("gives the run tool and search the budget of --budget, and describe the whole catalog", async () => {
    const { client } = await start(
      ["--config", join(dir, "nf.yaml"), "--budget", "statements=1", "--quiet"],
      { NF_RUNS_DIR: runsDir },
      dir,
    );
    const r = await call(client, "run", {
      script: revenue,
      args: { year: 2025 },
    });
    expect(r.isError).toBe(true);
    expect(json(r)).toMatchObject({
      ok: false,
      error: { code: "BUDGET_EXCEEDED" },
      budget: { statements: { total: 1 } },
    });
    // search is one catalog.search call, which costs one statement however many tables it reads.
    expect(
      (await call(client, "search", { text: "region" })).isError,
    ).toBeUndefined();
    expect((await call(client, "describe", {})).isError).toBeUndefined();
  }, 60_000);

  it("refuses an option it does not use, with exit 2 and nothing on stdout", () => {
    for (const [args, pattern] of [
      [
        ["--auth", "shop-auth=token.txt"],
        /nf mcp: USAGE: nf mcp takes no --auth: it reads each token from the environment variable NF_AUTH_<SERVICE>/,
      ],
      [["--source", "shop"], /nf mcp: USAGE: nf mcp takes no --source/],
      [
        ["--approve", "t"],
        /nf mcp: USAGE: nf mcp takes no --approve\. It takes --config/,
      ],
    ] as const) {
      const r = spawnSync(
        process.execPath,
        [cli, "mcp", "--config", join(dir, "nf.yaml"), ...args],
        {
          cwd: dir,
          encoding: "utf8",
          env: { PATH: process.env.PATH, ...dbEnv },
        },
      );
      expect(r.status, args.join(" ")).toBe(2);
      expect(r.stdout).toBe("");
      expect(r.stderr).toMatch(pattern);
    }
  });
});

describe("nf mcp with the fixture tools.yaml", () => {
  // No nf.yaml in the working folder: the Toolbox file is the whole configuration.
  const cwd = join(tmp, "toolbox");
  const runsDir = join(tmp, "toolbox-runs");
  mkdirSync(cwd, { recursive: true });

  it("offers each named tool as an MCP tool, and fills the claim parameter from NF_AUTH_SHOP_AUTH", async () => {
    const { client, stderr } = await start(
      ["--tools-file", fixture],
      {
        NF_TEST_AUTH_SERVER: base,
        NF_AUTH_SHOP_AUTH: token,
        NF_RUNS_DIR: runsDir,
      },
      cwd,
    );
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([
      "search",
      "describe",
      "run",
      "guide",
      "revenue-by-region",
      "my_orders",
    ]);
    expect(
      Object.keys(
        tools.find((t) => t.name === "my_orders")!.inputSchema.properties!,
      ),
    ).toEqual(["status"]);
    expect(stderr()).toMatch(/verified the tokens of shop-auth/);

    const rev = await call(client, "revenue-by-region", {
      region: "Central",
      year: 2025,
    });
    expect(rev.isError, rev.content[0]!.text).toBeUndefined();
    expect(json(rev)).toMatchObject({
      ok: true,
      result: [{ region: "Central", revenue: "1463915.10" }],
      evidence: [
        { kind: "tool", tool: "revenue-by-region", params: ["Central", 2025] },
      ],
    });

    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    const expected = (
      await admin.query(
        "SELECT id FROM orders WHERE customer_id = $1 AND status = 'shipped' ORDER BY order_date DESC, id",
        [CUSTOMER],
      )
    ).rows.map((x) => x.id);
    await admin.end();
    const mine = await call(client, "my_orders", {});
    expect(mine.isError, mine.content[0]!.text).toBeUndefined();
    const env = json(mine);
    expect(env.evidence[0]).toMatchObject({
      kind: "tool",
      tool: "my_orders",
      params: [CUSTOMER, "shipped"],
    });
    expect(env.result.map((o: { id: number }) => o.id)).toEqual(expected);
    expect(mine.content[0]!.text).not.toContain(token);

    // The client cannot pass the claim parameter: the input schema refuses it before any run.
    const forged = await call(client, "my_orders", { customer_id: 7 });
    expect(forged.isError).toBe(true);
    expect(listRuns(runsDir)).toHaveLength(2);
  }, 60_000);

  it("stops at start with a message on stderr, nothing on stdout and exit 5 when the token cannot be verified", async () => {
    // Started asynchronously, because the authorization server it asks runs in this process.
    const child = spawn(
      process.execPath,
      [cli, "mcp", "--tools-file", fixture],
      {
        cwd,
        env: {
          PATH: process.env.PATH,
          ...dbEnv,
          NF_TEST_AUTH_SERVER: base,
          NF_AUTH_SHOP_AUTH: "not-a-token",
          NF_RUNS_DIR: runsDir,
        },
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += String(d)));
    child.stderr.on("data", (d) => (stderr += String(d)));
    const status = await new Promise<number | null>((r) =>
      child.on("close", r),
    );
    expect(status).toBe(5);
    expect(stdout).toBe("");
    expect(stderr).toMatch(
      /nf mcp: AUTH_REQUIRED: the token for shop-auth was refused/,
    );
    expect(stderr).not.toContain("not-a-token");
  }, 30_000);
});
