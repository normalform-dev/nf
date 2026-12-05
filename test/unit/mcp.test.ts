// nf mcp without a database: an SDK client talks to the server over the SDK's in-memory transport, and the source
// is the fake adapter over the seeded shop in SQLite. These tests check the tools the server lists, how it checks
// each tool's arguments before a run starts, and that each call that passes is one run with its own run folder.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { listRuns } from "../../src/cli/runs.js";
import { createMcpServer, identityAtStart, type McpOptions, searchTerms } from "../../src/mcp/index.js";
import { loadToolbox } from "../../src/toolbox/index.js";
import { fakeAdapter, shopDatabase } from "./fake.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const fixture = join(root, "test", "fixtures", "toolbox", "tools.yaml");
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "nf-mcp-")));
const shop = shopDatabase();
afterAll(() => {
  shop.close();
  rmSync(tmp, { recursive: true, force: true });
});

let n = 0;
/** A fresh project folder: an nf.yaml path (never read) and, when given, saved scripts beside it. */
function project(scripts: Record<string, string> = {}): string {
  const dir = join(tmp, `p${++n}`);
  mkdirSync(join(dir, "scripts"), { recursive: true });
  for (const [name, text] of Object.entries(scripts)) writeFileSync(join(dir, "scripts", `${name}.ts`), text);
  return join(dir, "nf.yaml");
}

let runsDir: string;
beforeEach(() => {
  runsDir = join(tmp, `runs${++n}`);
  mkdirSync(runsDir);
});

const base = (extra: Partial<McpOptions> = {}): McpOptions => ({
  sources: { shop: { connect: async () => fakeAdapter("shop", [], { shop }) } },
  configPath: project(),
  runsDir,
  ...extra,
});

async function connect(o: McpOptions): Promise<Client> {
  const server = await createMcpServer(o);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(b);
  return client;
}

type Result = { isError?: boolean; content: { type: string; text: string }[] };
const call = async (c: Client, name: string, args: Record<string, unknown>) => (await c.callTool({ name, arguments: args })) as Result;
const json = (r: Result) => JSON.parse(r.content[0]!.text);

const SAVED = `/**
 * Customers of one region
 * @param region string The region's name
 */
export const meta = { name: "region-customers", description: "Customers of a region" };
export default async function () {
  return (await sql\`SELECT c.id FROM customers c JOIN regions r ON r.id = c.region_id WHERE r.name = \${args.region}\`).length;
}
`;

describe("the tools of nf mcp", () => {
  it("lists exactly search, describe and run without named tools or saved scripts", async () => {
    const c = await connect(base());
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name)).toEqual(["search", "describe", "run"]);
    const run = tools.find((t) => t.name === "run")!;
    expect(run.inputSchema.required).toEqual(["script"]);
    expect(Object.keys(run.inputSchema.properties!)).toEqual(["script", "args", "mode", "source"]);
    expect(run.description).toMatch(/nf run --mode apply --approve <token>/);
    expect(tools.find((t) => t.name === "search")!.inputSchema.required).toEqual(["text"]);
    expect(tools.find((t) => t.name === "describe")!.inputSchema.required ?? []).toEqual([]);
  });

  it("lists a saved script as a tool of its own, with its @param lines as the input schema", async () => {
    const c = await connect(base({ configPath: project({ "region-customers": SAVED }) }));
    const tool = (await c.listTools()).tools.find((t) => t.name === "region-customers")!;
    expect(tool.description).toMatch(/^Customers of one region/);
    expect(tool.inputSchema).toMatchObject({ type: "object", properties: { region: { type: "string", description: "The region's name" } }, required: ["region"], additionalProperties: false });
  });

  it("lists each named tool with the schema listTools gives, without the parameter a token claim fills", async () => {
    const tb = loadToolbox([fixture], { NF_PGHOST: "127.0.0.1" });
    const c = await connect(base({ toolbox: tb }));
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name)).toEqual(["search", "describe", "run", "revenue-by-region", "my_orders"]);
    expect(tools.find((t) => t.name === "revenue-by-region")!.inputSchema).toMatchObject({
      properties: { region: { type: "string" }, year: { type: "integer", minimum: 2000, maximum: 2100 } }, required: ["region", "year"], additionalProperties: false,
    });
    const orders = tools.find((t) => t.name === "my_orders")!;
    expect(Object.keys(orders.inputSchema.properties!)).toEqual(["status"]);
    expect(orders.description).toMatch(/token of shop-auth/);
    // --toolset limits the named tools.
    const limited = await connect(base({ toolbox: tb, toolset: "customer" }));
    expect((await limited.listTools()).tools.map((t) => t.name)).toEqual(["search", "describe", "run", "my_orders"]);
  });

  it("refuses at start a named tool or saved script whose name is taken, naming both", async () => {
    await expect(createMcpServer(base({ configPath: project({ run: SAVED }) }))).rejects.toMatchObject({ code: "BAD_CONFIG", message: expect.stringMatching(/the saved script run has the MCP tool name of a fixed tool/) });
    const tb = loadToolbox([fixture], {});
    await expect(createMcpServer(base({ toolbox: tb, configPath: project({ my_orders: SAVED }) }))).rejects.toMatchObject({ message: expect.stringMatching(/saved script my_orders has the MCP tool name of the named tool my_orders/) });
  });

  it("leaves out a saved script that cannot be read, with a warning", async () => {
    const lines: string[] = [];
    const c = await connect(base({ configPath: project({ broken: "/**\n * Broken\n * @param x nosuchtype\n */\nexport default 1;\n" }), progress: (l) => lines.push(l) }));
    expect((await c.listTools()).tools.map((t) => t.name)).toEqual(["search", "describe", "run"]);
    expect(lines.join("\n")).toMatch(/the saved script broken is left out/);
  });
});

describe("run", () => {
  const SCRIPT = `export const meta = { name: "count", description: "Counts regions" };
export default async function (args) { return { n: (await sql\`SELECT id FROM regions\`).length, args }; }`;

  it("runs a script and returns its envelope, as one run with a run folder", async () => {
    const c = await connect(base());
    const r = await call(c, "run", { script: SCRIPT, args: { x: 1 } });
    expect(r.isError).toBeUndefined();
    const env = json(r);
    expect(env).toMatchObject({ ok: true, result: { n: 5, args: { x: 1 } }, run: { mode: "observe" } });
    expect(listRuns(runsDir).map((x) => x.id)).toEqual([env.run.id]);
  });

  it("marks a run that did not exit 0 as an error, with the envelope as its text", async () => {
    const c = await connect(base());
    const r = await call(c, "run", { script: `export const meta = { name: "bad", description: "x" };\nexport default async () => { throw new Error("boom"); }` });
    expect(r.isError).toBe(true);
    expect(json(r)).toMatchObject({ ok: false, error: { message: expect.stringMatching(/boom/) } });
  });

  it("refuses apply and tells the caller to apply from the CLI, before any run", async () => {
    const c = await connect(base({ maxMode: "propose" }));
    const r = await call(c, "run", { script: SCRIPT, mode: "apply" });
    expect(r).toMatchObject({ isError: true });
    expect(r.content[0]!.text).toMatch(/never applies a change\. Apply it from the CLI with nf run --mode apply --approve <token>/);
    expect(listRuns(runsDir)).toEqual([]);
  });

  it("allows propose only when the server was started with --mode propose", async () => {
    const observe = await connect(base());
    const r = await call(observe, "run", { script: SCRIPT, mode: "propose" });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toMatch(/nf mcp --mode propose/);
    const propose = await connect(base({ maxMode: "propose" }));
    expect(json(await call(propose, "run", { script: SCRIPT, mode: "propose" }))).toMatchObject({ ok: true, run: { mode: "propose" } });
  });

  it("checks its arguments before a run starts", async () => {
    const c = await connect(base({ maxMode: "propose" }));
    for (const [args, pattern] of [
      [{ script: SCRIPT, mode: "replay" }, /mode replay: use observe or propose/],
      [{ script: "  " }, /the script is empty/],
      [{ script: SCRIPT, source: "nope" }, /there is no source nope. Sources: shop/],
      [{}, /Input validation error[\s\S]*script/],
      [{ script: 42 }, /Input validation error/],
    ] as const) {
      const r = await call(c, "run", args);
      expect(r.isError, JSON.stringify(args)).toBe(true);
      expect(r.content[0]!.text).toMatch(pattern);
    }
    expect(listRuns(runsDir)).toEqual([]);
  });

  it("configures every source for a script whose meta says sources: many, and only the default one otherwise", async () => {
    const two = base({ sources: { shop: base().sources.shop!, other: { connect: async () => fakeAdapter("other", [], { shop }) } } });
    const c = await connect(two);
    const names = `export default async () => sources.map((s) => s.name)`;
    expect(json(await call(c, "run", { script: `export const meta = { name: "a", description: "x" };\n${names}` })).result).toEqual(["shop"]);
    expect(json(await call(c, "run", { script: `export const meta = { name: "a", description: "x", sources: "many" };\n${names}`, source: "other" })).result).toEqual(["other", "shop"]);
  });
});

describe("describe", () => {
  it("returns the row types of the tables asked for, as nf types writes them, from one run", async () => {
    const c = await connect(base());
    const r = await call(c, "describe", { tables: ["regions"] });
    expect(r.isError).toBeUndefined();
    const ts = r.content[0]!.text;
    expect(ts).toMatch(/^\/\/ Generated by nf types from the catalog of source "shop"/);
    expect(ts).toMatch(/interface RegionsRow \{[\s\S]*id: number[\s\S]*name: string;/);
    expect(ts).not.toMatch(/CustomersRow/);
    expect(listRuns(runsDir)).toHaveLength(1);
  });

  it("returns every table without tables", async () => {
    const c = await connect(base());
    const ts = (await call(c, "describe", {})).content[0]!.text;
    for (const name of ["RegionsRow", "CustomersRow", "OrdersRow", "OrderLinesRow"]) expect(ts).toContain(`interface ${name}`);
  });

  it("describes a statement's columns without running it", async () => {
    const c = await connect(base());
    const r = await call(c, "describe", { statement: "SELECT id, name FROM regions" });
    expect(json(r)).toMatchObject({ source: "shop", columns: [{ name: "id" }, { name: "name" }] });
    const env = JSON.parse(readEnvelope(json(r).run));
    expect(env.evidence.map((e: { kind: string }) => e.kind)).toEqual(["describe"]);
  });

  it("checks its arguments", async () => {
    const c = await connect(base());
    for (const [args, pattern] of [
      [{ tables: ["regions"], statement: "SELECT 1" }, /tables or a statement, not both/],
      [{ tables: [] }, /tables is empty/],
      [{ statement: " " }, /the statement is empty/],
      [{ source: "nope" }, /there is no source nope/],
    ] as const) {
      const r = await call(c, "describe", args);
      expect(r.isError, JSON.stringify(args)).toBe(true);
      expect(r.content[0]!.text).toMatch(pattern);
    }
    const missing = await call(c, "describe", { tables: ["nosuch"] });
    expect(missing.isError).toBe(true);
    expect(json(missing).error.message).toMatch(/no table nosuch/);
  });
});

function readEnvelope(id: string): string {
  return readFileSync(join(runsDir, id, "result.json"), "utf8");
}

describe("search", () => {
  it("finds tables and columns by name, and the saved scripts and named tools that match", async () => {
    const tb = loadToolbox([fixture], {});
    const c = await connect(base({ toolbox: tb, configPath: project({ "region-customers": SAVED }) }));
    const r = await call(c, "search", { text: "Region" });
    expect(r.isError).toBeUndefined();
    const doc = json(r);
    expect(doc.catalog).toEqual(expect.arrayContaining([
      { source: "shop", kind: "table", schema: "main", table: "regions", column: null, text: "main.regions" },
      expect.objectContaining({ source: "shop", kind: "column", table: "customers", column: "region_id" }),
    ]));
    expect(doc.tools.map((t: { name: string }) => t.name)).toEqual(["revenue-by-region"]);
    expect(doc.scripts.map((s: { name: string }) => s.name)).toEqual(["region-customers"]);
    expect(listRuns(runsDir).map((x) => x.id)).toEqual([doc.run]);
  });

  it("refuses an empty text", async () => {
    const c = await connect(base());
    const r = await call(c, "search", { text: "   " });
    expect(r).toMatchObject({ isError: true });
    expect(r.content[0]!.text).toMatch(/give the words to look for/);
  });

  it("splits the text into lower-case words", () => {
    expect(searchTerms("  Order  STATUS order ")).toEqual(["order", "status"]);
  });
});

describe("saved scripts as tools", () => {
  it("runs a saved script with the arguments the client gives, and refuses a mistyped one before the run", async () => {
    const c = await connect(base({ configPath: project({ "region-customers": SAVED }) }));
    const r = await call(c, "region-customers", { region: "Central" });
    expect(r.isError, r.content[0]!.text).toBeUndefined();
    expect(json(r)).toMatchObject({ ok: true, run: { mode: "observe" } });
    expect(typeof json(r).result).toBe("number");
    const bad = await call(c, "region-customers", { region: 1 });
    expect(bad.isError).toBe(true);
    expect(bad.content[0]!.text).toMatch(/Input validation error/);
    expect(listRuns(runsDir)).toHaveLength(1);
  });
});

describe("the identity at start", () => {
  it("is empty without a toolbox", async () => {
    expect(await identityAtStart({}, { NF_AUTH_X: "t" })).toEqual({});
  });

  it("refuses a token that cannot be verified with AUTH_REQUIRED, without repeating it", async () => {
    const tb = loadToolbox([fixture], { NF_TEST_AUTH_SERVER: "http://127.0.0.1:9" });
    const e = await identityAtStart({ toolbox: tb }, { NF_AUTH_SHOP_AUTH: "not-a-token" }).catch((x) => x);
    expect(e).toMatchObject({ code: "AUTH_REQUIRED", message: expect.stringMatching(/the token for shop-auth was refused/) });
    expect(e.message).not.toContain("not-a-token");
  });
});
