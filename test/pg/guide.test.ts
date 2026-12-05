// nf guide on examples/nf.yaml against the real PostgreSQL: the skeleton it prints first runs on the shop, the caps
// of the default and of --all, what it says about the shop source, and the same text from the MCP guide tool of
// the built nf mcp.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it } from "vitest";
import { GUIDE_ALL_BYTES, GUIDE_BYTES, SKELETON } from "../../src/cli/guide.js";
import { surface } from "../../src/cli/surface.js";

const root = new URL("../../", import.meta.url).pathname;
const cli = join(root, "dist", "src", "cli", "main.js");
const config = join(root, "examples", "nf.yaml");
const dbEnv = Object.fromEntries(
  [
    "NF_PGHOST",
    "NF_PGPORT",
    "NF_PGDATABASE",
    "NF_READER_PASSWORD",
    "NF_WRITER_PASSWORD",
  ]
    .filter((k) => process.env[k])
    .map((k) => [k, process.env[k]!]),
);

const guide = (...args: string[]) =>
  spawnSync(process.execPath, [cli, "guide", "--config", config, ...args], {
    cwd: root,
    encoding: "utf8",
  });

describe("the skeleton that the guide and the run tool's description print first", () => {
  it("runs on the example shop as printed, with exit 0 and a revenue for every month", () => {
    // The first line is the shell command and the last closes the heredoc; the lines between are the script.
    const [command, ...rest] = SKELETON.split("\n");
    const script = rest.slice(0, -1).join("\n");
    const args = /--args '([^']*)'/.exec(command!)![1]!;
    const r = spawnSync(
      process.execPath,
      [
        cli,
        "run",
        "-",
        "--args",
        args,
        "--config",
        config,
        "--no-journal",
        "--quiet",
      ],
      { cwd: root, encoding: "utf8", input: script },
    );
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const env = JSON.parse(r.stdout) as {
      ok: boolean;
      result: { month: string; revenue: string }[];
    };
    expect(env.ok).toBe(true);
    expect(env.result.map((m) => m.month)).toEqual(
      Array.from(
        { length: 12 },
        (_, i) => `2025-${String(i + 1).padStart(2, "0")}`,
      ),
    );
    for (const m of env.result) expect(m.revenue).toMatch(/^\d+\.\d{2}$/);
  });
});

describe("nf guide on examples/nf.yaml", () => {
  it("describes the shop source, under 12,000 bytes", () => {
    const r = guide();
    expect(r.status, r.stderr).toBe(0);
    expect(Buffer.byteLength(r.stdout)).toBeLessThanOrEqual(GUIDE_BYTES);
    expect(r.stdout).toContain("### shop (the default source)");
    expect(r.stdout).toMatch(
      /- Engine: postgresql \d[^,]*, level 3: reads, describe and explain, propose/,
    );
    expect(r.stdout).toContain("an unquoted name folds to lower case");
    expect(r.stdout).toMatch(
      /`` sql\.bucket\("month", sql\.id\("order_date"\)\) `` → `to_char\("order_date", 'YYYY-MM'\)`/,
    );
    expect(r.stdout).toContain("## Script globals");
    // Every global and member is in the index. Whether the lines keep a summary depends on what else fits, such as
    // the 28 saved scripts of examples/scripts, which the default lists by name only when the whole list does not fit.
    for (const g of surface().globals)
      for (const m of [g, ...g.members])
        expect(r.stdout, m.name).toContain(`- \`${m.name}`);
  });

  it("prints script.d.ts and every other topic that fits with --all, under 40,000 bytes, naming any it leaves out", () => {
    const r = guide("--all");
    expect(r.status, r.stderr).toBe(0);
    expect(Buffer.byteLength(r.stdout)).toBeLessThanOrEqual(GUIDE_ALL_BYTES);
    expect(r.stdout).toContain("\n## script.d.ts\n");
    const left =
      /Left out to stay under 40000 bytes: (.*)\.\n$/.exec(r.stdout)?.[1] ?? "";
    for (const [topic, heading] of [
      ["meta", "## Script meta"],
      ["envelope", "## The envelope"],
      ["errors", "## Error codes"],
      ["examples", "## Examples"],
      ["commands", "## Commands"],
    ])
      expect(
        r.stdout.includes(`\n${heading}\n`) !==
          left.includes(`nf guide ${topic}`),
        topic,
      ).toBe(true);
  });
});

describe("the guide tool of nf mcp", () => {
  it("lists four fixed tools and returns the guide for the shop", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cli, "mcp", "--config", config, "--quiet"],
      env: dbEnv,
      cwd: root,
      stderr: "pipe",
    });
    const client = new Client({ name: "nf-guide", version: "0" });
    await client.connect(transport);
    try {
      expect(
        (await client.listTools()).tools.map((t) => t.name).slice(0, 4),
      ).toEqual(["search", "describe", "run", "guide"]);
      expect(client.getInstructions()).toMatch(/Call guide first/);
      const r = (await client.callTool({ name: "guide", arguments: {} })) as {
        isError?: boolean;
        content: { text: string }[];
      };
      expect(r.isError).toBeUndefined();
      const md = r.content[0]!.text;
      expect(Buffer.byteLength(md)).toBeLessThanOrEqual(GUIDE_BYTES);
      expect(md).toMatch(/- Engine: postgresql \d[^,]*, level 3/);
      // The server was started without --mode, so it allows observe only, and the writer line says propose is refused.
      expect(md).toContain(
        "but this server allows observe only, so `propose` is refused",
      );
      expect(md).toContain("This server never applies a change");
    } finally {
      await client.close();
    }
  }, 60_000);
});
