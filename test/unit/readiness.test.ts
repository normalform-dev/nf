// The CLI readiness audit's findings (docs/V1-LOG.md, "The CLI readiness audit"): each behaviour it fixed, checked
// without a database. The command line runs from dist, which test/unit/build.ts built; the runtime runs over the fake
// adapter; nf mcp runs over the SDK's in-memory transport, or as a process for what happens when stdin closes.
import { spawnSync } from "node:child_process";
import {
  existsSync,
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
import { afterAll, describe, expect, it } from "vitest";
import { guideText } from "../../src/cli/guide.js";
import { commandHelp } from "../../src/cli/options.js";
import { surface } from "../../src/cli/surface.js";
import { createMcpServer, type McpOptions } from "../../src/mcp/index.js";
import {
  CODES,
  DATA_CODES,
  EXIT,
  endsRunOf,
  reasonOf,
  STOP_EXIT,
} from "../../src/runtime/errors.js";
import { CODE_DOCS } from "../../src/runtime/hints.js";
import { run } from "../../src/runtime/run.js";
import { verifyToken } from "../../src/toolbox/auth.js";
import type { AuthService } from "../../src/toolbox/load.js";
import { fakeAdapter, opts, shopDatabase } from "./fake.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const cli = join(root, "dist", "src", "cli", "main.js");
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "nf-readiness-")));
const shop = shopDatabase();
afterAll(() => {
  shop.close();
  rmSync(tmp, { recursive: true, force: true });
});

let n = 0;
/** A new folder with the files given, such as nf.yaml. */
function folder(files: Record<string, string> = {}): string {
  const dir = join(tmp, `f${++n}`);
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

/** A source that nothing listens for, so that sign-on is refused at once. */
const PORT_1 = (host: string) =>
  `sources:\n  shop:\n    type: postgres\n    host: ${host}\n    port: 1\n    database: x\n    user: u\n    password: p\n`;
const SCRIPT =
  'export const meta = { name: "q", description: "q" };\nexport default async function () { return 1; }\n';

function nf(cwd: string, args: string[], input?: string) {
  const r = spawnSync(process.execPath, [cli, ...args, "--compact"], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, HOME: tmp, NF_CONFIG: "" },
    ...(input !== undefined ? { input } : {}),
  });
  return {
    exit: r.status,
    stdout: r.stdout,
    stderr: r.stderr,
    doc: r.stdout.trim() ? JSON.parse(r.stdout.trim().split("\n")[0]!) : null,
  };
}

describe("the command line", () => {
  it("is built", () => expect(existsSync(cli)).toBe(true));

  it("names the cause and the address of a refused sign-on, also for localhost's two addresses", () => {
    // Node reports localhost's ::1 and 127.0.0.1 as one AggregateError whose own message is empty.
    const both = new AggregateError(
      [
        Object.assign(new Error("connect ECONNREFUSED ::1:1"), {
          code: "ECONNREFUSED",
        }),
        Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), {
          code: "ECONNREFUSED",
        }),
      ],
      "",
    );
    expect(reasonOf(both)).toBe(
      "connect ECONNREFUSED ::1:1, connect ECONNREFUSED 127.0.0.1:1",
    );
    expect(reasonOf(Object.assign(new Error(""), { code: "ECONNRESET" }))).toBe(
      "ECONNRESET",
    );
    expect(reasonOf("text")).toBe("text");
    for (const host of ["localhost", "127.0.0.1"]) {
      const r = nf(folder({ "nf.yaml": PORT_1(host) }), ["sources", "--check"]);
      expect(r.exit).toBe(EXIT.signOn);
      const message = r.doc.sources[0].check.error.message as string;
      expect(message).toMatch(/^source shop: sign-on failed: .*ECONNREFUSED/);
      expect(message).toContain(":1");
    }
  });

  it("refuses a field that nf.yaml does not take, at the top level, in a source or in its writer", () => {
    const base = PORT_1("127.0.0.1");
    for (const [extra, field, what] of [
      ["budgets:\n  statements: 1\n", "budgets", "nf.yaml"],
      ["runDir: elsewhere\n", "runDir", "nf.yaml"],
      ["    pasword: typo\n", "sources.shop.pasword", "a postgres source"],
      [
        "    writer:\n      user: w\n      pasword: typo\n",
        "sources.shop.writer.pasword",
        "a writer",
      ],
    ] as const) {
      const yaml = extra.startsWith(" ") ? base + extra : `${base}${extra}`;
      const r = nf(folder({ "nf.yaml": yaml }), ["sources"]);
      expect(r.exit, field).toBe(EXIT.usage);
      expect(r.doc.error.code).toBe("BAD_CONFIG");
      expect(r.doc.error.message).toContain(
        `${field} is not a field of ${what}, which takes`,
      );
    }
    // A mapepire source takes its own fields, and a module source passes any field to its connector.
    const mapepire =
      "sources:\n  m:\n    type: mapepire\n    engine: postgresql\n    host: h\n    port: 1\n    database: d\n    jar: x.jar\n    poolSize: 2\n";
    expect(
      nf(folder({ "nf.yaml": mapepire }), ["sources"]).doc.error.message,
    ).toContain("sources.m.poolSize is not a field of a mapepire source");
    const module =
      "sources:\n  c:\n    type: module\n    module: ./c.js\n    anything: goes\n";
    expect(nf(folder({ "nf.yaml": module }), ["sources"]).exit).toBe(EXIT.ok);
  });

  it("refuses an argument that a command does not take, as it refuses an option", () => {
    const dir = folder({ "nf.yaml": PORT_1("127.0.0.1"), "a.ts": SCRIPT });
    for (const [args, message] of [
      [
        ["run", "a.ts", "b.ts"],
        "nf run takes one script file, and was given 2",
      ],
      [["check", "a.ts", "b.ts"], "nf check takes one script file"],
      [["catalog", "orders", "customers"], "nf catalog takes one table"],
      [["types", "orders"], "nf types takes no argument"],
    ] as const) {
      const r = nf(dir, [...args]);
      expect(r.exit, args.join(" ")).toBe(EXIT.usage);
      expect(r.doc.error.code).toBe("USAGE");
      expect(r.doc.error.message).toContain(message);
    }
    // The run of a.ts never started, so it left no run folder.
    expect(existsSync(join(dir, ".nf", "runs"))).toBe(false);
  });

  it("points a usage error at the help that lists the commands, and a missing note at nf notes list", () => {
    const dir = folder({ "nf.yaml": PORT_1("127.0.0.1") });
    const usage = nf(dir, ["bogus"]);
    expect(usage.doc.error.next).toBe(
      "Fix the command; nf <command> --help and nf guide commands list the commands and their options.",
    );
    const note = nf(dir, [
      "notes",
      "accept",
      "note_0123456789abcdef",
      "--by",
      "ann",
    ]);
    expect(note.doc.error.code).toBe("USAGE");
    expect(note.doc.error.next).toContain("nf notes list");
  });

  it("tells a run without an envelope from a run that is not there", () => {
    const runs = join(folder(), "runs");
    mkdirSync(join(runs, "run_0123456789ab"), { recursive: true });
    const going = nf(tmp, [
      "runs",
      "show",
      "run_0123456789ab",
      "--runs-dir",
      runs,
    ]);
    expect(going.doc.error.code).toBe("NO_SUCH_RUN");
    expect(going.doc.error.next).toMatch(/^Wait until the run finishes/);
    writeFileSync(join(runs, "run_0123456789ab", "result.json"), "{");
    const damaged = nf(tmp, [
      "runs",
      "show",
      "run_0123456789ab",
      "--runs-dir",
      runs,
    ]);
    expect(damaged.doc.error.next).toMatch(/^The run folder is damaged/);
    const missing = nf(tmp, [
      "runs",
      "show",
      "run_ba9876543210",
      "--runs-dir",
      runs,
    ]);
    expect(missing.doc.error.next).toMatch(/^Give a run id that nf runs lists/);
  });

  it("states each command's own default source in its help", () => {
    const line = (cmd: string) =>
      commandHelp(cmd)
        .split("\n")
        .find((l) => l.trim().startsWith("-s, --source"))!;
    expect(line("guide")).toContain("Every source of the configuration");
    expect(line("catalog")).toContain("The one source whose catalog");
    expect(line("run")).toContain("The first source in the file");
  });

  it("keeps the build's nf executable, so that a symbolic link to it runs", () => {
    expect(readFileSync(join(root, "package.json"), "utf8")).toContain(
      '"prepack": "npm run build"',
    );
    // test/unit/build.ts ran npm run build, which sets the mode.
    const mode = spawnSync("stat", ["-f", "%Lp", cli], { encoding: "utf8" });
    const linuxMode = spawnSync("stat", ["-c", "%a", cli], {
      encoding: "utf8",
    });
    expect([mode.stdout.trim(), linuxMode.stdout.trim()]).toContain("755");
  });
});

describe("which codes end a run inside parallel", () => {
  it("returns null only for the codes a database call fails with as data", () => {
    for (const code of Object.keys(CODES)) {
      const ends = endsRunOf(code);
      if ((DATA_CODES as readonly string[]).includes(code))
        expect(ends, code).toBe(false);
      else expect(ends, code).not.toBe(false);
      // A refusal or limit that STOP_EXIT lists always ends the run.
      if (Object.hasOwn(STOP_EXIT, code)) expect(ends, code).toBe(true);
    }
    for (const [code, ends] of [
      ["SCRIPT_BAD_STATEMENT", true],
      ["SCRIPT_ERROR", true],
      ["BAD_ARGS", true],
      ["UNKNOWN_COLUMN", false],
      ["USAGE", null],
      ["IDENTITY_MAY_WRITE", null],
    ] as const)
      expect(surface().codes.find((c) => c.code === code)!.endsRun).toBe(ends);
  });

  it("agrees with the hand-written table of the reference", () => {
    const ref = readFileSync(join(root, "docs", "reference.md"), "utf8");
    const generated = ref.slice(
      ref.indexOf("<!-- nf:gen error-codes -->"),
      ref.indexOf(
        "<!-- /nf:gen -->",
        ref.indexOf("<!-- nf:gen error-codes -->"),
      ),
    );
    const byHand = ref.slice(ref.indexOf("### What causes each code"));
    const last = (row: string) => row.split("|").at(-2)!.trim();
    for (const row of byHand.split("\n").filter((l) => l.startsWith("| `"))) {
      const codes = [...row.split("|")[1]!.matchAll(/`([A-Z_]+)`/g)].map(
        (m) => m[1]!,
      );
      if (!codes.every((c) => c in CODES)) continue;
      const hand = last(row).startsWith("Before") ? "Before" : last(row);
      for (const code of codes) {
        const gen = generated
          .split("\n")
          .find((l) => l.includes(`\`${code}\` |`))!
          .split("|")[4]!
          .trim();
        expect(gen.startsWith("Before") ? "Before" : gen, code).toBe(hand);
      }
    }
  });

  it("says so in nf guide <CODE>", async () => {
    const topic = async (code: string) =>
      guideText(
        {
          configPath: join(tmp, "nf.yaml"),
          sources: [],
          tools: [],
          scripts: [],
          folders: { runs: tmp, notes: tmp, scripts: tmp },
          offline: true,
        } as unknown as Parameters<typeof guideText>[0],
        [code],
      );
    expect(await topic("SCRIPT_BAD_STATEMENT")).toContain(
      "It ends the run even inside `parallel` and `pipeline`.",
    );
    expect(await topic("SYNTAX")).toContain(
      "Inside `parallel` and `pipeline`, the call returns null",
    );
    expect(await topic("BAD_META")).toContain(
      "It is raised before the script starts.",
    );
  });
});

describe("advice the runtime gives", () => {
  it("points a table that catalog.sample does not know at catalog.tables and catalog.search, in a replay too", async () => {
    const runsDir = folder();
    const script = `export default async () => catalog.sample("order")`;
    const first = await run(
      opts(script, fakeAdapter("shop", [], { shop }), { runsDir }),
    );
    expect(first.envelope.error!.code).toBe("BAD_ARGS");
    expect(first.envelope.error!.next).toContain("catalog.tables()");
    const again = await run(
      opts(script, fakeAdapter("shop", [], { shop }), {
        runsDir,
        replay: first.envelope.run.id,
      }),
    );
    expect(again.envelope.error!.code).toBe("BAD_ARGS");
    expect(again.envelope.error!.next).toBe(first.envelope.error!.next);
  });

  it("gives the workspace's own advice for an unknown table, and offers only the tables the script loaded", async () => {
    const loaded = await run(
      opts(
        `export default async () => { await local.table("regions_t", sql\`SELECT id, name FROM regions\`); return await local.sql\`SELECT name FROM region_t\`; }`,
        fakeAdapter("shop", [], { shop }),
      ),
    );
    expect(loaded.envelope.error!.code).toBe("UNKNOWN_TABLE");
    expect(loaded.envelope.error!.candidates).toEqual(["regions_t"]);
    expect(loaded.envelope.error!.next).toMatch(
      /^The workspace holds only the tables this script loaded/,
    );
    const file = await run(
      opts(
        `export default async () => local.sql\`SELECT * FROM 'no-such-file.csv'\``,
        fakeAdapter("shop", [], { shop }),
      ),
    );
    expect(JSON.stringify(file.envelope.error!.candidates ?? [])).not.toMatch(
      /duckdb_/,
    );
  });

  it("says that the auth service, not the token, needs fixing when its keys cannot be read", async () => {
    const service = {
      name: "a",
      type: "generic",
      audience: "x",
      authorizationServer: "http://127.0.0.1:1",
    } as AuthService;
    const e = await verifyToken(service, "t").catch((e) => e);
    expect(e.code).toBe("AUTH_REQUIRED");
    expect(e.next).toContain("authorizationServer");
    // The code's own advice names each command's way to give a token.
    expect(CODE_DOCS.AUTH_REQUIRED.next).toContain("nf run takes with --auth");
    expect(CODE_DOCS.AUTH_REQUIRED.next).toContain(
      "nf mcp from NF_AUTH_<SERVICE>",
    );
  });
});

const SAVED = `export const meta = { name: "count", description: "Names the run's sources" };
export default async function () {
  return sources.map((s) => s.name);
}
`;

/** A server over two fake sources, shop with the shop's tables and empty with none, and the saved scripts given. */
async function server(scripts: Record<string, string> = {}) {
  const dir = folder(
    Object.fromEntries(
      Object.entries(scripts).map(([k, v]) => [`scripts/${k}.ts`, v]),
    ),
  );
  mkdirSync(join(dir, "scripts"), { recursive: true });
  const o: McpOptions = {
    sources: {
      shop: { connect: async () => fakeAdapter("shop", [], { shop }) },
      empty: { connect: async () => fakeAdapter("empty", []) },
    },
    configPath: join(dir, "nf.yaml"),
    scriptsDir: join(dir, "scripts"),
    runsDir: null,
  };
  const s = await createMcpServer(o);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await s.connect(a);
  const c = new Client({ name: "test", version: "0" });
  await c.connect(b);
  const call = async (name: string, args: Record<string, unknown>) =>
    (await c.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: { text: string }[];
    };
  return { dir, c, call };
}
const doc = (r: { content: { text: string }[] }) =>
  JSON.parse(r.content[0]!.text);

describe("nf mcp", () => {
  it("refuses describe of an unknown table with UNKNOWN_TABLE, naming the tables there", async () => {
    const { call } = await server();
    const r = await call("describe", { tables: ["ordrs"] });
    expect(r.isError).toBe(true);
    const e = doc(r).error;
    expect(e.code).toBe("UNKNOWN_TABLE");
    expect(e.message).toContain("has no table ordrs");
    expect(e.message).toContain("orders");
    expect(e.next).toMatch(/^Call describe with tables the message lists/);
  });

  it("takes an error's see as the guide topic", async () => {
    const { call } = await server();
    const r = await call("guide", { topic: "nf guide BAD_ARGS" });
    expect(r.isError).toBeFalsy();
    expect(r.content[0]!.text).toMatch(/^## BAD_ARGS/);
  });

  it("gives a saved script a source argument, and asks for a restart when the script was deleted", async () => {
    const { dir, c, call } = await server({ count: SAVED });
    const tool = (await c.listTools()).tools.find((t) => t.name === "count")!;
    expect(Object.keys(tool.inputSchema.properties ?? {})).toContain("source");
    expect(doc(await call("count", {})).result).toEqual(["shop"]);
    expect(doc(await call("count", { source: "empty" })).result).toEqual([
      "empty",
    ]);
    const unknown = await call("count", { source: "nope" });
    expect(doc(unknown).error.code).toBe("NO_SOURCE");
    rmSync(join(dir, "scripts", "count.ts"));
    const gone = await call("count", {});
    expect(gone.isError).toBe(true);
    expect(doc(gone).error.code).toBe("USAGE");
    expect(doc(gone).error.next).toContain("restart nf mcp");
  });

  it("answers every request it received before stdin closed", () => {
    const dir = folder({ "nf.yaml": PORT_1("127.0.0.1") });
    const lines = [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "t", version: "0" },
        },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "run", arguments: { script: SCRIPT } },
      },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "guide", arguments: { topic: "USAGE" } },
      },
    ];
    const r = spawnSync(
      process.execPath,
      [cli, "mcp", "--config", join(dir, "nf.yaml"), "--no-journal"],
      {
        cwd: dir,
        encoding: "utf8",
        input: `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`,
        env: { ...process.env, HOME: tmp },
      },
    );
    expect(r.status).toBe(0);
    const ids = r.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l).id);
    expect(ids.sort()).toEqual([1, 2, 3]);
  });
});
