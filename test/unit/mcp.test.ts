// nf mcp without a database: an SDK client talks to the server over the SDK's in-memory transport, and the source
// is the fake adapter over the seeded shop in SQLite. These tests check the tools the server lists, how it checks
// each tool's arguments before a run starts, and that each call that passes is one run with its own run folder.
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { readScriptApi } from "../../scripts/gen-surface.js";
import { GUIDE_BYTES } from "../../src/cli/guide.js";
import { listRuns, showRun } from "../../src/cli/runs.js";
import {
  createMcpServer,
  identityAtStart,
  type McpOptions,
  SEARCH_LIMIT,
} from "../../src/mcp/index.js";
import { acceptNote } from "../../src/notes/index.js";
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
  for (const [name, text] of Object.entries(scripts))
    writeFileSync(join(dir, "scripts", `${name}.ts`), text);
  return join(dir, "nf.yaml");
}

let runsDir: string;
beforeEach(() => {
  runsDir = join(tmp, `runs${++n}`);
  mkdirSync(runsDir);
});

/** The options of a server; its saved scripts are in the scripts folder beside configPath, as project() writes them. */
const base = (extra: Partial<McpOptions> = {}): McpOptions => {
  const configPath = extra.configPath ?? project();
  return {
    sources: {
      shop: { connect: async () => fakeAdapter("shop", [], { shop }) },
    },
    configPath,
    scriptsDir: join(dirname(configPath), "scripts"),
    runsDir,
    ...extra,
  };
};

async function connect(o: McpOptions): Promise<Client> {
  const server = await createMcpServer(o);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(b);
  return client;
}

type Result = { isError?: boolean; content: { type: string; text: string }[] };
const call = async (c: Client, name: string, args: Record<string, unknown>) =>
  (await c.callTool({ name, arguments: args })) as Result;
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
  it("lists exactly search, describe, run and guide without named tools or saved scripts", async () => {
    const c = await connect(base());
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name)).toEqual([
      "search",
      "describe",
      "run",
      "guide",
    ]);
    const run = tools.find((t) => t.name === "run")!;
    expect(run.inputSchema.required).toEqual(["script"]);
    expect(Object.keys(run.inputSchema.properties!)).toEqual([
      "script",
      "args",
      "mode",
      "source",
    ]);
    expect(run.description).toMatch(/nf run --mode apply --approve <token>/);
    expect(
      tools.find((t) => t.name === "search")!.inputSchema.required,
    ).toEqual(["text"]);
    expect(
      tools.find((t) => t.name === "describe")!.inputSchema.required ?? [],
    ).toEqual([]);
  });

  it("lists a saved script as a tool of its own, with its @param lines as the input schema", async () => {
    const c = await connect(
      base({ configPath: project({ "region-customers": SAVED }) }),
    );
    const tool = (await c.listTools()).tools.find(
      (t) => t.name === "region-customers",
    )!;
    expect(tool.description).toMatch(/^Customers of one region/);
    expect(tool.inputSchema).toMatchObject({
      type: "object",
      properties: {
        region: { type: "string", description: "The region's name" },
      },
      required: ["region"],
      additionalProperties: false,
    });
  });

  it("lists each named tool with the schema listTools gives, without the parameter a token claim fills", async () => {
    const tb = loadToolbox([fixture], { NF_PGHOST: "127.0.0.1" });
    const c = await connect(base({ toolbox: tb }));
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name)).toEqual([
      "search",
      "describe",
      "run",
      "guide",
      "revenue-by-region",
      "my_orders",
    ]);
    expect(
      tools.find((t) => t.name === "revenue-by-region")!.inputSchema,
    ).toMatchObject({
      properties: {
        region: { type: "string" },
        year: { type: "integer", minimum: 2000, maximum: 2100 },
      },
      required: ["region", "year"],
      additionalProperties: false,
    });
    // A mistyped argument is refused by nf before any run, as JSON with next and see.
    const bad = await call(c, "revenue-by-region", {
      region: "Central",
      year: "2025",
    });
    expect(bad.isError).toBe(true);
    expect(json(bad).error).toMatchObject({
      code: "BAD_ARGS",
      message: expect.stringMatching(/^revenue-by-region: year: /),
      see: "nf guide BAD_ARGS",
    });
    const orders = tools.find((t) => t.name === "my_orders")!;
    expect(Object.keys(orders.inputSchema.properties!)).toEqual(["status"]);
    expect(orders.description).toMatch(/token of shop-auth/);
    // --toolset limits the named tools.
    const limited = await connect(base({ toolbox: tb, toolset: "customer" }));
    expect((await limited.listTools()).tools.map((t) => t.name)).toEqual([
      "search",
      "describe",
      "run",
      "guide",
      "my_orders",
    ]);
  });

  it("refuses at start a named tool or saved script whose name is taken, naming both", async () => {
    await expect(
      createMcpServer(base({ configPath: project({ run: SAVED }) })),
    ).rejects.toMatchObject({
      code: "BAD_CONFIG",
      message: expect.stringMatching(
        /the saved script run has the MCP tool name of a fixed tool/,
      ),
    });
    const tb = loadToolbox([fixture], {});
    await expect(
      createMcpServer(
        base({ toolbox: tb, configPath: project({ my_orders: SAVED }) }),
      ),
    ).rejects.toMatchObject({
      message: expect.stringMatching(
        /saved script my_orders has the MCP tool name of the named tool my_orders/,
      ),
    });
  });

  it("leaves out a saved script that cannot be read, with a warning", async () => {
    const lines: string[] = [];
    const c = await connect(
      base({
        configPath: project({
          broken:
            "/**\n * Broken\n * @param x nosuchtype\n */\nexport default 1;\n",
        }),
        progress: (l) => lines.push(l),
      }),
    );
    expect((await c.listTools()).tools.map((t) => t.name)).toEqual([
      "search",
      "describe",
      "run",
      "guide",
    ]);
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
    expect(env).toMatchObject({
      ok: true,
      result: { n: 5, args: { x: 1 } },
      run: { mode: "observe" },
    });
    expect(listRuns(runsDir).map((x) => x.id)).toEqual([env.run.id]);
  });

  it("marks a run that did not exit 0 as an error, with the envelope as its text", async () => {
    const c = await connect(base());
    const r = await call(c, "run", {
      script: `export const meta = { name: "bad", description: "x" };\nexport default async () => { throw new Error("boom"); }`,
    });
    expect(r.isError).toBe(true);
    expect(json(r)).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/boom/) },
    });
  });

  it("returns results from scripts and named tools while omitting them from stored runs", async () => {
    const c = await connect(
      base({
        storeResult: false,
        toolbox: loadToolbox([fixture], {}),
        sources: {
          "shop-pg": {
            connect: async () =>
              fakeAdapter("shop-pg", [
                { match: /FROM order_lines/, rows: [{ revenue: 42 }] },
              ]),
          },
        },
      }),
    );
    const script = await call(c, "run", {
      script:
        'export const meta = { name: "sum", description: "sum" };\nexport default () => 42;',
    });
    const named = await call(c, "revenue-by-region", {
      region: "Central",
      year: 2025,
    });
    expect(json(script).result).toBe(42);
    expect(json(named).result).toEqual([{ revenue: 42 }]);
    for (const response of [script, named]) {
      const { result: _result, ...stored } = json(response);
      expect(showRun(runsDir, stored.run.id)).toEqual(stored);
    }
  });

  it("refuses apply and says that a person applies the change from the CLI, before any run", async () => {
    const c = await connect(base({ maxMode: "propose" }));
    const r = await call(c, "run", { script: SCRIPT, mode: "apply" });
    expect(r).toMatchObject({ isError: true });
    expect(r.content[0]!.text).toMatch(
      /never applies a change; a person applies it from the CLI with nf run --mode apply --approve <token>/,
    );
    // The refusal is JSON with the code, the next step and the guide topic, as an envelope's error is.
    expect(json(r)).toEqual({
      error: {
        code: "REFUSED",
        message: expect.stringMatching(/never applies a change/),
        next: expect.stringMatching(/^Stop and give the person/),
        see: "nf guide REFUSED",
      },
    });
    expect(listRuns(runsDir)).toEqual([]);
  });

  it("allows propose only when the server was started with --mode propose", async () => {
    const observe = await connect(base());
    const r = await call(observe, "run", { script: SCRIPT, mode: "propose" });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toMatch(/nf mcp --mode propose/);
    const propose = await connect(base({ maxMode: "propose" }));
    expect(
      json(await call(propose, "run", { script: SCRIPT, mode: "propose" })),
    ).toMatchObject({ ok: true, run: { mode: "propose" } });
  });

  it("checks its arguments before a run starts", async () => {
    const c = await connect(base({ maxMode: "propose" }));
    for (const [args, pattern] of [
      [
        { script: SCRIPT, mode: "replay" },
        /mode replay: use observe or propose/,
      ],
      [{ script: "  " }, /the script is empty/],
      [
        { script: SCRIPT, source: "nope" },
        /there is no source nope. Sources: shop/,
      ],
      [{}, /run: script: .*expected string, received undefined/],
      [{ script: 42 }, /run: script: .*expected string, received number/],
    ] as const) {
      const r = await call(c, "run", args);
      expect(r.isError, JSON.stringify(args)).toBe(true);
      expect(r.content[0]!.text).toMatch(pattern);
    }
    // Arguments that fail a tool's input schema are refused by nf, not as the SDK's plain text, with next and see.
    for (const [name, args, path] of [
      ["run", {}, "script"],
      ["run", { script: 42 }, "script"],
      ["search", {}, "text"],
      ["describe", { tables: "orders" }, "tables"],
    ] as const) {
      const error = json(await call(c, name, args)).error;
      expect(error, `${name} ${JSON.stringify(args)}`).toMatchObject({
        code: "BAD_ARGS",
        next: expect.stringContaining(name),
        see: "nf guide BAD_ARGS",
      });
      expect(error.message).toMatch(new RegExp(`^${name}: ${path}: `));
    }
    const unknown = await call(c, "nosuchtool", {});
    expect(unknown.isError).toBe(true);
    expect(json(unknown).error).toMatchObject({
      code: "USAGE",
      message:
        "there is no tool nosuchtool. Tools: search, describe, run, guide",
      next: expect.stringContaining("search, describe, run, guide"),
      see: "nf guide USAGE",
    });
    expect(json(await call(c, "run", { script: "  " })).error).toMatchObject({
      code: "BAD_ARGS",
      next: expect.any(String),
      see: "nf guide BAD_ARGS",
    });
    expect(
      json(await call(c, "run", { script: SCRIPT, source: "nope" })).error,
    ).toMatchObject({
      code: "NO_SOURCE",
      next: "Pick one of these sources: shop.",
      see: "nf guide NO_SOURCE",
    });
    expect(listRuns(runsDir)).toEqual([]);
  });

  it("configures every source for a script whose meta says sources: many, and only the default one otherwise", async () => {
    const two = base({
      sources: {
        shop: base().sources.shop!,
        other: { connect: async () => fakeAdapter("other", [], { shop }) },
      },
    });
    const c = await connect(two);
    const names = `export default async () => sources.map((s) => s.name)`;
    expect(
      json(
        await call(c, "run", {
          script: `export const meta = { name: "a", description: "x" };\n${names}`,
        }),
      ).result,
    ).toEqual(["shop"]);
    expect(
      json(
        await call(c, "run", {
          script: `export const meta = { name: "a", description: "x", sources: "many" };\n${names}`,
          source: "other",
        }),
      ).result,
    ).toEqual(["other", "shop"]);
  });
});

describe("describe", () => {
  it("returns the row types of the tables asked for, as nf types writes them, from one run", async () => {
    const c = await connect(base());
    const r = await call(c, "describe", { tables: ["regions"] });
    expect(r.isError).toBeUndefined();
    const ts = r.content[0]!.text;
    expect(ts).toMatch(
      /^\/\/ Generated by nf types from the catalog of source "shop"/,
    );
    expect(ts).toMatch(
      /interface RegionsRow \{[\s\S]*id: number[\s\S]*name: string;/,
    );
    expect(ts).not.toMatch(/CustomersRow/);
    expect(listRuns(runsDir)).toHaveLength(1);
  });

  it("returns every table without tables", async () => {
    const c = await connect(base());
    const ts = (await call(c, "describe", {})).content[0]!.text;
    for (const name of [
      "RegionsRow",
      "CustomersRow",
      "OrdersRow",
      "OrderLinesRow",
    ])
      expect(ts).toContain(`interface ${name}`);
  });

  it("describes a statement's columns without running it", async () => {
    const c = await connect(base());
    const r = await call(c, "describe", {
      statement: "SELECT id, name FROM regions",
    });
    expect(json(r)).toMatchObject({
      source: "shop",
      columns: [{ name: "id" }, { name: "name" }],
    });
    const env = JSON.parse(readEnvelope(json(r).run));
    expect(env.evidence.map((e: { kind: string }) => e.kind)).toEqual([
      "describe",
    ]);
  });

  it("checks its arguments", async () => {
    const c = await connect(base());
    for (const [args, pattern] of [
      [
        { tables: ["regions"], statement: "SELECT 1" },
        /tables or a statement, not both/,
      ],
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

/** The shop with `extra` more tables of 20 columns each in its catalog, as a database of ordinary size has. */
function bigCatalog(extra: number): McpOptions["sources"] {
  return {
    shop: {
      connect: async () => {
        const a = fakeAdapter("shop", [], { shop });
        const tables = a.catalog.tables.bind(a.catalog);
        const columns = a.catalog.columns.bind(a.catalog);
        const names = Array.from(
          { length: extra },
          (_, i) => `extra_${String(i).padStart(3, "0")}`,
        );
        a.catalog = {
          ...a.catalog,
          tables: async (s) => [
            ...(await tables(s)),
            ...names.map((name) => ({
              schema: "main",
              name,
              kind: "table" as const,
              rows: 0,
            })),
          ],
          columns: async (t) => {
            const name = t.replace(/^main\./, "");
            if (!names.includes(name)) return columns(t);
            return Array.from({ length: 20 }, (_, i) => ({
              schema: "main",
              table: name,
              name: `col_${i}`,
              position: i + 1,
              type: "integer" as const,
              nativeType: "INTEGER",
              scale: null,
              nullable: true,
              default: null,
              primaryKey: false,
            }));
          },
        };
        return a;
      },
    },
  };
}

describe("the catalog of a database of ordinary size", () => {
  it("is searched within the budgets, and read whole by describe whatever the statement, row and result size budgets", async () => {
    const c = await connect(
      base({
        sources: bigCatalog(300),
        budget: { statements: 10, rows: 100, resultBytes: 1000 },
      }),
    );
    const found = await call(c, "search", { text: "region" });
    expect(found.isError, found.content[0]!.text.slice(0, 300)).toBeUndefined();
    const all = await call(c, "describe", {});
    expect(all.isError, all.content[0]!.text.slice(0, 300)).toBeUndefined();
    expect(all.content[0]!.text).toContain("interface Extra299Row");
  });

  it("keeps the budget for the run tool", async () => {
    const c = await connect(base({ budget: { statements: 1 } }));
    const r = await call(c, "run", {
      script: `export const meta = { name: "two", description: "x" };\nexport default async () => { await sql\`SELECT 1\`; await sql\`SELECT 2\`; }`,
    });
    expect(json(r)).toMatchObject({
      ok: false,
      error: { code: "BUDGET_EXCEEDED" },
    });
  });
});

describe("a source name the object's prototype holds", () => {
  it("is refused as unknown, before any run", async () => {
    const c = await connect(base());
    for (const name of ["__proto__", "toString", "constructor"]) {
      for (const [tool, args] of [
        ["run", { script: "export default 1", source: name }],
        ["describe", { source: name }],
      ] as const) {
        const r = await call(c, tool, args);
        expect(r.isError, `${tool} ${name}`).toBe(true);
        expect(r.content[0]!.text, `${tool} ${name}`).toMatch(
          new RegExp(
            `there is no source ${name.replace(/_/g, "_")}\\. Sources: shop`,
          ),
        );
      }
    }
    expect(listRuns(runsDir)).toEqual([]);
  });
});

function readEnvelope(id: string): string {
  return readFileSync(join(runsDir, id, "result.json"), "utf8");
}

describe("search", () => {
  it("finds tables and columns by name, and the saved scripts and named tools that match", async () => {
    const tb = loadToolbox([fixture], {});
    const c = await connect(
      base({ toolbox: tb, configPath: project({ "region-customers": SAVED }) }),
    );
    const r = await call(c, "search", { text: "Region" });
    expect(r.isError).toBeUndefined();
    const doc = json(r);
    expect(doc.catalog).toEqual(
      expect.arrayContaining([
        {
          source: "shop",
          kind: "table",
          schema: "main",
          table: "regions",
          column: null,
          text: "regions",
        },
        expect.objectContaining({
          source: "shop",
          kind: "column",
          table: "customers",
          column: "region_id",
        }),
      ]),
    );
    expect(doc.tools.map((t: { name: string }) => t.name)).toEqual([
      "revenue-by-region",
    ]);
    expect(doc.scripts.map((s: { name: string }) => s.name)).toEqual([
      "region-customers",
    ]);
    expect(listRuns(runsDir).map((x) => x.id)).toEqual([doc.run]);
  });

  it("refuses an empty text", async () => {
    const c = await connect(base());
    const r = await call(c, "search", { text: "   " });
    expect(r).toMatchObject({ isError: true });
    expect(r.content[0]!.text).toMatch(/give the text to look for/);
  });

  it("matches the whole text, as catalog.search does, not each word of it", async () => {
    const c = await connect(base());
    expect(
      json(await call(c, "search", { text: " ORDER_date " })).catalog,
    ).toEqual([
      {
        source: "shop",
        kind: "column",
        schema: "main",
        table: "orders",
        column: "order_date",
        text: "order_date",
      },
    ]);
    expect(
      json(await call(c, "search", { text: "order date" })).catalog,
    ).toEqual([]);
  });

  it("returns at most 50 rows, tables first", async () => {
    const c = await connect(base({ sources: bigCatalog(60) }));
    const rows = json(await call(c, "search", { text: "e" })).catalog as {
      kind: string;
    }[];
    expect(rows).toHaveLength(SEARCH_LIMIT);
    expect(rows.every((r) => r.kind === "table")).toBe(true);
    const cols = json(await call(c, "search", { text: "col_1" })).catalog as {
      kind: string;
    }[];
    expect(cols).toHaveLength(SEARCH_LIMIT);
  });

  it("finds the accepted field notes whose text holds the text, and leaves out a proposed one", async () => {
    const configPath = project();
    const notesDir = join(configPath, "..", "notes");
    // Notes wait for a person here, as before notes were accepted automatically.
    const c = await connect(
      base({
        configPath,
        notesDir,
        sources: {
          shop: {
            connect: async () => fakeAdapter("shop", [], { shop }),
            notesAccept: "manual",
          },
        },
      }),
    );
    const propose = (text: string) =>
      call(c, "run", {
        script: `export const meta = { name: "note", description: "x" };
export default async function () {
  const rows = await sql\`SELECT id FROM regions\`;
  return (await notes.propose({ table: "regions", column: "name", text: ${JSON.stringify(text)}, evidence: [rows.ref] })).id;
}`,
      });
    const accepted = json(await propose("The sales territory, one of five"))
      .result as string;
    json(await propose("A territory nobody has accepted yet"));
    await acceptNote(notesDir, accepted, "tester", ["shop"], async () => {
      const a = fakeAdapter("shop", [], { shop });
      return { columns: (t) => a.catalog.columns(t), close: () => a.close() };
    });
    // An accepted note about a table that has since been dropped is left out, and does not fail the search.
    const file = join(notesDir, "shop", `${accepted}.json`);
    const gone = {
      ...JSON.parse(readFileSync(file, "utf8")),
      id: `${accepted}x`,
      subject: { schema: "main", table: "gone" },
    };
    writeFileSync(
      join(notesDir, "shop", `${accepted}x.json`),
      JSON.stringify(gone),
    );
    const rows = json(await call(c, "search", { text: "TERRITORY" })).catalog;
    expect(rows).toEqual([
      {
        source: "shop",
        kind: "note",
        schema: "main",
        table: "regions",
        column: "name",
        text: "The sales territory, one of five",
      },
    ]);
  });

  it("works for a source named like a member of an object's prototype", async () => {
    const configPath = project();
    const c = await connect(
      base({
        configPath,
        notesDir: join(configPath, "..", "notes"),
        sources: {
          toString: {
            connect: async () => fakeAdapter("toString", [], { shop }),
          },
        },
      }),
    );
    const r = await call(c, "search", { text: "regions" });
    expect(r.isError, r.content[0]!.text.slice(0, 300)).toBeUndefined();
    expect(json(r).catalog).toEqual([
      {
        source: "toString",
        kind: "table",
        schema: "main",
        table: "regions",
        column: null,
        text: "regions",
      },
    ]);
  });
});

describe("saved scripts as tools", () => {
  it("runs a saved script with the arguments the client gives, and refuses a mistyped one before the run", async () => {
    const c = await connect(
      base({ configPath: project({ "region-customers": SAVED }) }),
    );
    const r = await call(c, "region-customers", { region: "Central" });
    expect(r.isError, r.content[0]!.text).toBeUndefined();
    expect(json(r)).toMatchObject({ ok: true, run: { mode: "observe" } });
    expect(typeof json(r).result).toBe("number");
    const bad = await call(c, "region-customers", { region: 1 });
    expect(bad.isError).toBe(true);
    expect(json(bad).error).toMatchObject({
      code: "BAD_ARGS",
      message: expect.stringMatching(
        /^region-customers: region: .*expected string/,
      ),
      next: expect.any(String),
      see: "nf guide BAD_ARGS",
    });
    expect(listRuns(runsDir)).toHaveLength(1);
  });

  it("refuses a saved script deleted since the server started as JSON with next and see", async () => {
    const configPath = project({ "region-customers": SAVED });
    const c = await connect(base({ configPath }));
    rmSync(join(configPath, "..", "scripts", "region-customers.ts"));
    const r = await call(c, "region-customers", { region: "Central" });
    expect(r.isError).toBe(true);
    expect(json(r)).toEqual({
      error: {
        code: "USAGE",
        message: expect.stringMatching(/^no saved script region-customers/),
        next: expect.any(String),
        see: "nf guide USAGE",
      },
    });
  });

  it("refuses a call whose handler fails with an error that is not nf's own as INTERNAL, with advice that asks for no run id", async () => {
    const configPath = project({ "region-customers": SAVED });
    const c = await connect(base({ configPath }));
    // The file becomes a folder, so reading it fails with Node's EISDIR before any run starts.
    const file = join(configPath, "..", "scripts", "region-customers.ts");
    rmSync(file);
    mkdirSync(file);
    const r = await call(c, "region-customers", { region: "Central" });
    expect(r.isError).toBe(true);
    expect(json(r)).toEqual({
      error: {
        code: "INTERNAL",
        message: expect.stringMatching(/EISDIR/),
        next: expect.stringMatching(
          /the tool region-customers and the message/,
        ),
        see: "nf guide INTERNAL",
      },
    });
    expect(json(r).error.next).not.toMatch(/run id/);
    expect(listRuns(runsDir)).toEqual([]);
  });
});

describe("the identity at start", () => {
  it("is empty without a toolbox", async () => {
    expect(await identityAtStart({}, { NF_AUTH_X: "t" })).toEqual({});
  });

  it("refuses a token that cannot be verified with AUTH_REQUIRED, without repeating it", async () => {
    const tb = loadToolbox([fixture], {
      NF_TEST_AUTH_SERVER: "http://127.0.0.1:9",
    });
    const e = await identityAtStart(
      { toolbox: tb },
      { NF_AUTH_SHOP_AUTH: "not-a-token" },
    ).catch((x) => x);
    expect(e).toMatchObject({
      code: "AUTH_REQUIRED",
      message: expect.stringMatching(/the token for shop-auth was refused/),
    });
    expect(e.message).not.toContain("not-a-token");
  });
});

describe("guide, the instructions and refusals", () => {
  it("returns the guide for this server's sources, saying it never applies a change", async () => {
    const c = await connect(
      base({ configPath: project({ "region-customers": SAVED }) }),
    );
    const r = await call(c, "guide", {});
    expect(r.isError).toBeUndefined();
    const md = r.content[0]!.text;
    expect(md).toMatch(/^# NormalForm guide/);
    expect(md).toContain("### shop (the default source)");
    expect(md).toContain("## Script globals");
    expect(md).toContain("This server never applies a change");
    expect(md).toContain("`region-customers`(region: string)");
    expect(md).toContain('guide with topic "catalog.profile"');
    expect(Buffer.byteLength(md)).toBeLessThanOrEqual(GUIDE_BYTES);
    expect(listRuns(runsDir)).toEqual([]);
  });

  it("returns one topic in full, and refuses an unknown topic as USAGE JSON", async () => {
    const c = await connect(base());
    expect(
      (await call(c, "guide", { topic: "catalog.profile" })).content[0]!.text,
    ).toMatch(/^## catalog\.profile\n/);
    expect(
      (await call(c, "guide", { topic: "example revenue" })).content[0]!.text,
    ).toMatch(/^## Example revenue/);
    const r = await call(c, "guide", { topic: "nosuch" });
    expect(r.isError).toBe(true);
    expect(json(r)).toEqual({
      error: {
        code: "USAGE",
        message: expect.stringMatching(/^there is no topic nosuch\. Topics: /),
        next: expect.any(String),
        see: "nf guide USAGE",
      },
    });
  });

  it("sends instructions of at most 2,000 characters that say to call guide first", async () => {
    const c = await connect(base());
    const instructions = c.getInstructions() ?? "";
    expect(instructions.length).toBeGreaterThan(0);
    expect(instructions.length).toBeLessThanOrEqual(2000);
    expect(instructions).toMatch(/Call guide first/);
    expect(instructions).toMatch(/Never apply a change/);
    expect(instructions).toContain(
      "The return value is the answer, so it holds only the columns and rows the question asks for, with no helper or diagnostic columns.",
    );
  });

  it("advises meta.sources many when a script reads a source of the server that its run lacks", async () => {
    const c = await connect(
      base({
        sources: {
          shop: { connect: async () => fakeAdapter("shop", [], { shop }) },
          archive: {
            connect: async () => fakeAdapter("archive", [], { shop }),
          },
        },
      }),
    );
    const script = (name: string) =>
      `export const meta = { name: "s", description: "s" };\nexport default async function () { return await source("${name}").sql\`SELECT 1 AS x\`; }`;
    const one = json(await call(c, "run", { script: script("archive") }));
    expect(one.error).toMatchObject({
      code: "SCRIPT_ERROR",
      message:
        "RangeError: source archive is not configured for this run. Configured: shop",
      next: 'Set meta.sources to "many" in the script, so that the run tool gives it every source of this server: shop, archive. The run\'s source argument picks the default.',
    });
    const none = json(await call(c, "run", { script: script("nosuch") }));
    expect(none.error.next).toBe(
      "This server has no source nosuch. Its sources: shop, archive.",
    );
  });

  it("describes run with the skeleton of a script, every global and the guide", async () => {
    const c = await connect(base());
    const run = (await c.listTools()).tools.find((t) => t.name === "run")!;
    for (const g of readScriptApi(
      readFileSync(join(root, "spec", "script.d.ts"), "utf8"),
    ).globals)
      expect(run.description, g.name).toMatch(
        new RegExp(`^- ${g.name}\\b`, "m"),
      );
    expect(run.description).toContain("export default async function (args)");
    expect(run.description).toContain("Call guide first");
  });

  it("refuses at start a saved script named guide", async () => {
    await expect(
      createMcpServer(base({ configPath: project({ guide: SAVED }) })),
    ).rejects.toMatchObject({
      code: "BAD_CONFIG",
      message: expect.stringMatching(
        /the saved script guide has the MCP tool name of a fixed tool/,
      ),
    });
  });

  it("refuses a call before any run as JSON with the code, message, next step and guide topic", async () => {
    const c = await connect(base());
    const r = await call(c, "run", {
      script: "export default async () => 1",
      mode: "apply",
    });
    expect(r.isError).toBe(true);
    expect(json(r)).toEqual({
      error: {
        code: "REFUSED",
        message: expect.stringMatching(/never applies a change/),
        next: expect.any(String),
        see: "nf guide REFUSED",
      },
    });
    const unknown = json(
      await call(c, "run", {
        script: "export default async () => 1",
        source: "nope",
      }),
    );
    expect(unknown.error).toMatchObject({
      code: "NO_SOURCE",
      see: "nf guide NO_SOURCE",
    });
  });
});
