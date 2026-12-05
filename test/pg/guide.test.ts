// nf guide on examples/nf.yaml against the real PostgreSQL: the caps of the default and of --all, what it says
// about the shop source, and the same text from the MCP guide tool of the built nf mcp.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it } from "vitest";
import { GUIDE_ALL_BYTES, GUIDE_BYTES } from "../../src/cli/guide.js";

const root = new URL("../../", import.meta.url).pathname;
const cli = join(root, "dist", "src", "cli", "main.js");
const config = join(root, "examples", "nf.yaml");
const dbEnv = Object.fromEntries(["NF_PGHOST", "NF_PGPORT", "NF_PGDATABASE", "NF_READER_PASSWORD", "NF_WRITER_PASSWORD"].filter((k) => process.env[k]).map((k) => [k, process.env[k]!]));

const guide = (...args: string[]) => spawnSync(process.execPath, [cli, "guide", "--config", config, ...args], { cwd: root, encoding: "utf8" });

describe("nf guide on examples/nf.yaml", () => {
  it("describes the shop source, under 12,000 bytes", () => {
    const r = guide();
    expect(r.status, r.stderr).toBe(0);
    expect(Buffer.byteLength(r.stdout)).toBeLessThanOrEqual(GUIDE_BYTES);
    expect(r.stdout).toContain("### shop (the default source)");
    expect(r.stdout).toMatch(/- Engine: postgresql, level 3: reads, describe and explain, propose/);
    expect(r.stdout).toContain("an unquoted name folds to lower case");
    expect(r.stdout).toMatch(/`` sql\.bucket\("month", sql\.id\("order_date"\)\) `` → `to_char\("order_date", 'YYYY-MM'\)`/);
    expect(r.stdout).toContain("## Script globals");
    // The globals' lines keep a summary: they are cut shorter before the summaries are dropped.
    expect(r.stdout).toMatch(/- `sql\.id\(\.\.\.names: string\[\]\): Fragment`: A name/);
  });

  it("prints script.d.ts and every other topic that fits with --all, under 40,000 bytes, naming any it leaves out", () => {
    const r = guide("--all");
    expect(r.status, r.stderr).toBe(0);
    expect(Buffer.byteLength(r.stdout)).toBeLessThanOrEqual(GUIDE_ALL_BYTES);
    expect(r.stdout).toContain("\n## script.d.ts\n");
    const left = /Left out to stay under 40000 bytes: (.*)\.\n$/.exec(r.stdout)?.[1] ?? "";
    for (const [topic, heading] of [["meta", "## Script meta"], ["envelope", "## The envelope"], ["errors", "## Error codes"], ["examples", "## Examples"], ["commands", "## Commands"]])
      expect(r.stdout.includes(`\n${heading}\n`) !== left.includes(`nf guide ${topic}`), topic).toBe(true);
  });
});

describe("the guide tool of nf mcp", () => {
  it("lists four fixed tools and returns the guide for the shop", async () => {
    const transport = new StdioClientTransport({ command: process.execPath, args: [cli, "mcp", "--config", config, "--quiet"], env: dbEnv, cwd: root, stderr: "pipe" });
    const client = new Client({ name: "nf-guide", version: "0" });
    await client.connect(transport);
    try {
      expect((await client.listTools()).tools.map((t) => t.name).slice(0, 4)).toEqual(["search", "describe", "run", "guide"]);
      expect(client.getInstructions()).toMatch(/Call guide first/);
      const r = (await client.callTool({ name: "guide", arguments: {} })) as { isError?: boolean; content: { text: string }[] };
      expect(r.isError).toBeUndefined();
      const md = r.content[0]!.text;
      expect(Buffer.byteLength(md)).toBeLessThanOrEqual(GUIDE_BYTES);
      expect(md).toMatch(/- Engine: postgresql, level 3/);
      expect(md).toContain("This server never applies a change");
    } finally {
      await client.close();
    }
  }, 60_000);
});
