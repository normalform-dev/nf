// nf guide: the default's sections and their order, every topic, an unknown topic, a source that fails to sign on,
// --offline, no nf.yaml, and the size caps. The sources are the fake adapter over the seeded shop in SQLite, so
// nothing here needs a database; test/pg/guide.test.ts measures the caps on examples/nf.yaml.
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { readScriptApi } from "../../scripts/gen-surface.js";
import {
  GUIDE_ALL_BYTES,
  GUIDE_BYTES,
  type GuideInput,
  guideText,
  topicNames,
  topicText,
} from "../../src/cli/guide.js";
import { commandHelp, TOP_COMMANDS } from "../../src/cli/options.js";
import type { SourceEntry } from "../../src/cli/sources.js";
import { CODES } from "../../src/runtime/errors.js";
import { DEFAULT_LIMITS } from "../../src/runtime/meta.js";
import { fakeAdapter, shopDatabase } from "./fake.js";
import { cli } from "./packed.js";

const root = new URL("../..", import.meta.url).pathname;
const shop = shopDatabase();
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "nf-guide-")));
afterAll(() => {
  shop.close();
  rmSync(tmp, { recursive: true, force: true });
});

const entry = (name: string, connect: SourceEntry["connect"]): SourceEntry => ({
  name,
  from: join(tmp, "nf.yaml"),
  type: "postgres",
  engine: null,
  connect,
  allowWritableReader: false,
  allowUnsafeIdentity: false,
});
const input = (extra: Partial<GuideInput> = {}): GuideInput => ({
  configPath: join(tmp, "nf.yaml"),
  sources: [
    {
      entry: entry("shop", async () =>
        fakeAdapter("shop", [], { shop, writer: true }),
      ),
      writer: "nf_writer",
      restricted: ["main.customers.email"],
    },
  ],
  modes: ["observe", "propose", "apply"],
  limits: { ...DEFAULT_LIMITS },
  notesDir: join(tmp, "notes"),
  runsDir: join(tmp, "runs"),
  tools: [],
  scripts: [
    {
      name: "revenue-by-region",
      description: "Revenue by region",
      params: [{ name: "year", type: "integer", required: true }],
    },
  ],
  ...extra,
});
const headings = (md: string) =>
  [...md.matchAll(/^## (.+)$/gm)].map((m) => m[1]!);

describe("the default guide", () => {
  it("holds its sections in order, and stays under the cap", async () => {
    const text = await guideText(input());
    expect(headings(text)).toEqual(
      [
        "How to run a script",
        "Sources",
        "What this run allows",
        "Saved scripts",
        "Script globals",
        "Errors",
        "Topics",
        "The skill",
      ].filter((h) => h !== "The skill" || text.includes("## The skill")),
    );
    expect(text).toContain("nf run - --args '{\"year\": 2025}' <<'EOF'");
    expect(text).toContain(
      "returns the answer: only the columns and rows the question asks for, with no helper or diagnostic columns.",
    );
    expect(text).toMatch(
      /Read `ok` first, then `result`\. When `ok` is false, `error\.next` says what to do\. Always read `warnings`.*`evidence`/,
    );
    expect(text).toMatch(/Exit codes: 0 .*; 7 /);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(GUIDE_BYTES);
  });

  it("describes each source: engine, level in words, writer, folding, restricted columns, notes and rendered fragments", async () => {
    const text = await guideText(input());
    expect(text).toContain("### shop (the default source)");
    expect(text).toContain(
      "- Engine: fake-sqlite 1, level 3: reads, describe and explain, propose",
    );
    expect(text).toContain("- Writer: nf_writer");
    expect(text).toContain("main.customers.email");
    expect(text).toContain("an unquoted name keeps its case");
    // The fragments come from the adapter's own fragments, through render().
    expect(text).toMatch(/`` sql\.id\("order_date"\) `` → `"order_date"`/);
    expect(text).toMatch(/`` sql\.limit\(10\) `` → `LIMIT 10`/);
    expect(text).toMatch(
      /`` sql\.bucket\("month", sql\.id\("order_date"\)\) `` → `.+"order_date".+`/,
    );
    expect(text).toMatch(
      /`` sql\.decimal\(sql`SUM\(amount\)`, 2\) `` → `.*SUM\(amount\).*`/,
    );
  });

  it("says a source without a writer only reads", async () => {
    const text = await guideText(
      input({
        sources: [
          {
            entry: entry("ro", async () =>
              fakeAdapter("ro", [], { writer: false }),
            ),
          },
        ],
      }),
    );
    expect(text).toContain("level 2: reads, describe and explain");
    expect(text).toContain(
      "- Writer: none, so the source only reads and `propose` is refused",
    );
  });

  it("states what the run allows: modes, limits, the notes folder and the runs folder", async () => {
    const text = await guideText(
      input({ limits: { ...DEFAULT_LIMITS, rows: 500 } }),
    );
    const allows = text.slice(
      text.indexOf("## What this run allows"),
      text.indexOf("## Saved scripts"),
    );
    expect(allows).toMatch(/`observe` \(the default\).*`propose`.*`apply`/);
    expect(allows).toContain("rows 500");
    expect(allows).toContain(`${join(tmp, "notes")} does not exist yet`);
    expect(allows).toContain(
      "`--resume <run id>`, `--replay <run id>` and `save()` work",
    );
    const mcp = await guideText(
      input({ modes: ["observe"], runsDir: null, mcp: true }),
    );
    expect(mcp).toContain("This server never applies a change");
    expect(mcp).not.toContain("`propose` runs a write");
    expect(mcp).toContain("`save()` is refused");
    // An observe-only server refuses propose, so the writer line does not say that propose runs.
    expect(mcp).toContain(
      "- Writer: nf_writer, but this server allows observe only, so `propose` is refused",
    );
    expect(mcp).not.toContain("`propose` runs a change");
    const proposing = await guideText(
      input({ modes: ["observe", "propose"], mcp: true }),
    );
    expect(proposing).toContain(
      "- Writer: nf_writer, so `propose` runs a change in a transaction that is rolled back",
    );
  });

  it("says, under two sources or more, how a script reads several and joins them", async () => {
    const two = input({
      sources: [
        ...input().sources,
        {
          entry: entry("archive", async () =>
            fakeAdapter("archive", [], { shop }),
          ),
        },
      ],
    });
    const sources = (text: string) =>
      text.slice(
        text.indexOf("## Sources"),
        text.indexOf("## What this run allows"),
      );
    expect(sources(await guideText(two))).toContain(
      "runs with every source it uses, as in `--source shop,archive`. Join their rows by loading each with `local.table`",
    );
    expect(sources(await guideText({ ...two, mcp: true }))).toContain(
      "and the run tool then gives it every source. Join their rows",
    );
    expect(await guideText(input())).not.toContain(
      "A script that reads several sources",
    );
  });

  it("says that a larger --budget is not the way past a limit", async () => {
    const text = await guideText(input());
    expect(text).toContain(
      "`meta.budget` can only lower them. Never pass a larger `--budget` to get past a limit",
    );
    expect(text).not.toMatch(/--budget` and `meta\.budget` can only lower/);
  });

  it("writes a named tool whose name is not an identifier in the bracket form", async () => {
    const parameters = {
      properties: { region: { type: "string" }, year: { type: "integer" } },
      required: ["region", "year"],
    };
    const text = await guideText(
      input({
        tools: [
          {
            name: "revenue-by-region",
            description: "Revenue of one region.",
            source: "shop-pg",
            parameters,
          },
          {
            name: "my_orders",
            description: "My orders.",
            source: "shop-pg",
            parameters: { properties: {}, required: [] },
          },
        ],
      }),
    );
    expect(text).toContain(
      '- `tools["revenue-by-region"]({ region: string, year: integer })` on shop-pg: Revenue of one region',
    );
    expect(text).toContain("- `tools.my_orders({  })` on shop-pg");
    expect(text).not.toContain("tools.revenue-by-region");
    expect(text).toContain(
      'or as `tools["<name>"]({ ... })` when the name is not a JavaScript identifier',
    );
  });

  it("lists every global and member of script.d.ts under ## Script globals", async () => {
    const text = await guideText(input());
    const section = text.slice(
      text.indexOf("## Script globals\n"),
      text.indexOf("## Errors"),
    );
    const api = readScriptApi(
      readFileSync(join(root, "spec", "script.d.ts"), "utf8"),
    );
    for (const g of api.globals) {
      expect(section, g.name).toMatch(new RegExp(`^- \`${g.name}[:(<]`, "m"));
      for (const m of g.members)
        expect(section, m.name).toContain(`- \`${m.name}`);
    }
  });

  it("indexes every error code with its owner", async () => {
    const text = await guideText(input());
    const section = text.slice(
      text.indexOf("## Errors"),
      text.indexOf("## Topics"),
    );
    for (const c of Object.keys(CODES))
      expect(section, c).toContain(`\`${c}\``);
    expect(section).toMatch(
      /Fixed by changing the script or its arguments:\n\n- `/,
    );
    expect(section).toMatch(
      /Fixed by a person who changes nf\.yaml.*: .*`SIGN_ON_FAILED`/,
    );
  });

  it("lists no tables", async () => {
    // The skeleton in "How to run a script" queries the example shop; nothing after it names a table.
    const text = await guideText(input());
    expect(text.slice(text.indexOf("## Sources"))).not.toMatch(
      /order_lines|regions/,
    );
  });

  it("lists a source that fails to sign on with its code and next step, and still prints the rest", async () => {
    const failing = entry("broken", async () => {
      throw new Error("refused");
    });
    const text = await guideText(
      input({ sources: [input().sources[0]!, { entry: failing }] }),
    );
    expect(text).toMatch(
      /### broken\n\n- It failed to sign on with `INTERNAL`: refused\n- Next: /,
    );
    expect(text).toContain("## Script globals");
  });

  it("signs on to nothing with offline, and takes levels from the conformance report", async () => {
    const never = entry("shop", async () => {
      throw new Error("offline must not connect");
    });
    mkdirSync(join(tmp, ".nf", "conformance"), { recursive: true });
    writeFileSync(
      join(tmp, ".nf", "conformance", "shop.json"),
      JSON.stringify({ engine: "postgresql", declared: 3, reached: 3 }),
    );
    const text = await guideText(
      input({ offline: true, sources: [{ entry: never }] }),
    );
    expect(text).toContain(
      "- Engine: postgresql (signed on to nothing, so the level comes from the conformance report), level 3",
    );
    expect(text).not.toContain("failed to sign on");
  });

  it("prints the static parts and a minimal nf.yaml without one", async () => {
    const text = await guideText(input({ configPath: null, sources: [] }));
    expect(headings(text)).toContain("No nf.yaml");
    expect(text).toContain("password: ${NF_READER_PASSWORD}");
    expect(text).toContain("## Script globals");
    expect(text).not.toContain("## What this run allows");
  });

  it("prints every topic with --all, or names the ones it leaves out to stay under its cap", async () => {
    const text = await guideText(input(), [], true);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(GUIDE_ALL_BYTES);
    expect(text).toContain("\n## script.d.ts\n");
    // The envelope stays, without its fields' detail when the full topic does not fit.
    expect(text).toContain("\n## The envelope\n");
    const left =
      /Left out to stay under 40000 bytes: (.*)\.\n$/.exec(text)?.[1] ?? "";
    for (const [topic, heading] of [
      ["script", "## script.d.ts"],
      ["meta", "## Script meta"],
      ["envelope", "## The envelope"],
      ["errors", "## Error codes"],
      ["examples", "## Examples"],
      ["commands", "## Commands"],
    ])
      expect(
        text.includes(`\n${heading}\n`) !== left.includes(`nf guide ${topic}`),
        topic,
      ).toBe(true);
    // The full script.d.ts and errors topics replace the default's indexes, which stay when their topic is left out.
    expect(text.includes("\n## Script globals\n")).toBe(
      !text.includes("\n## script.d.ts\n"),
    );
    expect(text.includes("\n## Errors\n")).toBe(
      !text.includes("\n## Error codes\n"),
    );
  });

  it("takes the topics a script needs most first when they do not all fit", async () => {
    // Two sources and the full script.d.ts leave too little room for every other topic.
    const many = Array.from({ length: 2 }, (_, i) => ({
      entry: entry(`s${i}`, async () =>
        fakeAdapter(`s${i}`, [], { shop, writer: true }),
      ),
    }));
    const text = await guideText(input({ sources: many }), [], true);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(GUIDE_ALL_BYTES);
    expect(text).toContain("\n## script.d.ts\n");
    expect(text).not.toContain("\n## Script globals\n");
    expect(text).toMatch(
      /Left out to stay under 40000 bytes: .*nf guide commands\.\n$/,
    );
  });

  it("cuts the globals' summaries shorter before it drops them, to stay under 12,000 bytes", async () => {
    const text = await guideText(input());
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(GUIDE_BYTES);
    expect(text).toMatch(
      /- `sql\.id\(\.\.\.names: string\[\]\): Fragment`: A name/,
    );
  });

  it("lists the saved scripts by name only when their descriptions would not fit, and keeps script.d.ts in --all", async () => {
    const description =
      "A saved script whose description is long enough that forty of them cannot all be described in the default guide";
    const scripts = Array.from({ length: 40 }, (_, i) => ({
      name: `saved-${i}`,
      description,
      params: [{ name: "year", type: "integer", required: true }],
    }));
    const text = await guideText(input({ scripts }));
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(GUIDE_BYTES);
    expect(text).toContain(
      "`nf scripts` lists each with its description and parameters.\n\n`saved-0`, `saved-1`, ",
    );
    expect(text).not.toContain(description);
    const all = await guideText(input({ scripts }), [], true);
    expect(Buffer.byteLength(all)).toBeLessThanOrEqual(GUIDE_ALL_BYTES);
    expect(all).toContain("\n## script.d.ts\n");
  });
});

describe("guide topics", () => {
  it("prints script.d.ts in full for script", () => {
    expect(topicText(["script"])).toContain(
      readFileSync(join(root, "spec", "script.d.ts"), "utf8").trimEnd(),
    );
  });

  it("says in the source topic how a run gets several sources, how to join them and how to query one", () => {
    const text = topicText(["source"]);
    expect(text).toContain(
      'A script that reads several sources sets `meta.sources` to `"many"` and runs with every source it uses, as in `--source shop,archive`. Join their rows by loading each with `local.table` and joining them with `local.sql`. Query a source with `source(name).sql`, not `source(name)` itself.',
    );
    expect(topicText(["source"], true)).toContain(
      'sets `meta.sources` to `"many"`, and the run tool then gives it every source.',
    );
  });

  it("prints a global with its members, and a member", () => {
    expect(topicText(["local"])).toMatch(
      /^## local\n\n```ts\nlocal: Workspace\n```[\s\S]*Members:[\s\S]*`local\.table\(/,
    );
    expect(topicText(["catalog.profile"])).toMatch(
      /^## catalog\.profile\n\n```ts\ncatalog\.profile\(table: string\): Query<ProfileRow>\n```\n\nOne row per column/,
    );
  });

  it("prints both the global and the command for a name that is both, the global first", () => {
    const text = topicText(["catalog"]);
    expect(text.indexOf("## catalog\n")).toBe(0);
    expect(text).toContain("## The command nf catalog");
    expect(text).toContain(commandHelp("catalog"));
  });

  it("prints a code's meaning, owner, exit and next", () => {
    expect(topicText(["BUDGET_EXCEEDED"])).toMatch(
      /^## BUDGET_EXCEEDED\n\nExit 6\. Owner: script\. It ends the run even inside `parallel` and `pipeline`\.\n\n.+\n\nNext: /,
    );
  });

  it("prints meta, envelope, errors, examples, an example and commands", () => {
    expect(topicText(["meta"])).toMatch(/- `name: string`[\s\S]*- `budget\?/);
    expect(topicText(["envelope"])).toMatch(/- `ok`: [\s\S]*- `warnings`/);
    // The fields' detail beyond the schema's one-line descriptions reaches the guide, not only the reference.
    expect(topicText(["envelope"])).toContain(
      'A call of a named tool has `kind: "tool"` and names the tool in `tool`',
    );
    expect(topicText(["envelope"])).toContain(
      "an entry of kind `load`, whose `table` names the workspace table and whose `from`",
    );
    expect(topicText(["envelope"])).toContain(
      "`writer` names the writer identity",
    );
    expect(topicText(["envelope"])).toContain(
      '`"proven"` when `nf adapter test` proved',
    );
    expect(topicText(["envelope"])).toContain(
      "`job` is present on a Db2 for i source",
    );
    expect(topicText(["envelope"])).toContain(
      "It has `artifact_bytes` for `save()`, and `estimated_rows` when that limit is set",
    );
    expect(topicText(["envelope"])).toContain(
      "It holds the script's `name`, its `sha256`",
    );
    expect(topicText(["errors"])).toMatch(
      /### A fault in nf\n\n- `INTERNAL` \(exit 1\): /,
    );
    // Only the codes a database call fails with as data are marked: every other code ends the run.
    expect(topicText(["errors"])).toMatch(
      /- `UNKNOWN_TABLE` \(exit 3, null in parallel\): /,
    );
    expect(topicText(["errors"])).toMatch(/- `BUDGET_EXCEEDED` \(exit 6\): /);
    expect(topicText(["examples"])).toContain("- `revenue`");
    expect(topicText(["example", "revenue"])).toContain(
      readFileSync(
        join(root, "examples", "scripts", "revenue.ts"),
        "utf8",
      ).trimEnd(),
    );
    expect(topicText(["commands"])).toMatch(/^Start here: nf guide/);
  });

  it("prints the same text as --help for every command", () => {
    for (const cmd of [...TOP_COMMANDS, "help"])
      expect(topicText([cmd]), cmd).toContain(commandHelp(cmd));
  });

  it("refuses an unknown topic with USAGE, listing the topics", () => {
    expect(() => topicText(["nosuch"])).toThrow(
      expect.objectContaining({
        code: "USAGE",
        message: expect.stringMatching(
          /there is no topic nosuch\. Topics: script, meta, envelope/,
        ),
      }),
    );
    expect(() => topicText(["example", "nosuch"])).toThrow(
      /there is no example nosuch/,
    );
    expect(topicNames()).toEqual(
      expect.arrayContaining([
        "catalog.profile",
        "BUDGET_EXCEEDED",
        "run",
        "example <name>",
      ]),
    );
  });
});

describe("nf guide on the command line", () => {
  const run = (cwd: string, args: string[]) => {
    const env = { ...process.env };
    delete env.NF_CONFIG;
    return spawnSync(process.execPath, [cli, "guide", ...args], {
      cwd,
      encoding: "utf8",
      env,
    });
  };

  it("prints the static parts and a minimal nf.yaml in a folder without one, and exits 0", () => {
    const empty = join(tmp, "empty");
    mkdirSync(empty, { recursive: true });
    const r = run(empty, []);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^# NormalForm guide/);
    expect(r.stdout).toContain("## No nf.yaml");
  });

  it("lists a source that cannot sign on and exits 0", () => {
    const dir = join(tmp, "port1");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "nf.yaml"),
      "sources:\n  db:\n    type: postgres\n    host: 127.0.0.1\n    port: 1\n    database: x\n    user: x\n    password: x\n",
    );
    const r = run(dir, []);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(
      /### db \(the default source\)\n\n- It failed to sign on with `SIGN_ON_FAILED`/,
    );
    const offline = run(dir, ["--offline"]);
    expect(offline.status).toBe(0);
    expect(offline.stdout).toContain(
      "level unknown, because it has no conformance report",
    );
  });

  it("prints a topic without reading nf.yaml, and refuses an unknown one as a USAGE document", () => {
    const r = run(tmp, ["local"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^## local/);
    const bad = run(tmp, ["nosuch"]);
    expect(bad.status).toBe(2);
    expect(JSON.parse(bad.stdout)).toMatchObject({
      ok: false,
      error: {
        code: "USAGE",
        message: expect.stringMatching(/Topics: .*Run nf guide --help\.$/),
        see: "nf guide USAGE",
      },
    });
  });

  it("refuses a source the configuration does not have", () => {
    const r = run(join(tmp, "port1"), ["--source", "nope"]);
    expect(r.status).toBe(2);
    expect(JSON.parse(r.stdout).error.code).toBe("NO_SOURCE");
  });
});
