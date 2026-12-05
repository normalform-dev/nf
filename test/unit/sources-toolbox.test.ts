// nf sources lists the sources of an MCP Toolbox file beside those of nf.yaml, each with the file it came from.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/cli/config.js";
import { listSources } from "../../src/cli/sources.js";

describe("nf sources with a Toolbox file", () => {
  it("lists the Toolbox source with its file, and the nf.yaml source with nf.yaml", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nf-sources-tbx-"));
    writeFileSync(
      join(dir, "nf.yaml"),
      "sources:\n  shop:\n    type: postgres\n    url: postgres://nf_reader@127.0.0.1:54329/shop\ntoolbox: tools.yaml\n",
    );
    const tools = resolve("test/fixtures/toolbox/tools.yaml");
    writeFileSync(
      join(dir, "tools.yaml"),
      (await import("node:fs")).readFileSync(tools, "utf8"),
    );
    const cfg = loadConfig(join(dir, "nf.yaml"));
    const listed = await listSources(cfg);
    expect(
      listed.map((s) => [s.name, s.from === cfg.path ? "nf.yaml" : s.from]),
    ).toEqual([
      ["shop", "nf.yaml"],
      ["shop-pg", join(dir, "tools.yaml")],
    ]);
    expect(listed.find((s) => s.name === "shop-pg")!.engine).toBe("postgresql");
  });
});
