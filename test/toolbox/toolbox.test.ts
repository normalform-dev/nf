// A type: toolbox source end to end: nf.yaml, the sidecar's start and its failures, the tools a Toolbox file attaches
// to the source, and the checks nf makes before a call reaches the sidecar. It needs the sidecar built
// (npm run build:toolbox) and the seeded shop that NF_PGDATABASE names.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { connectToolbox } from "../../src/adapters/toolbox/index.js";
import { loadConfig, resolveSource } from "../../src/cli/config.js";
import { connectSource } from "../../src/cli/connector.js";
import { inputOfConfig } from "../../src/cli/guide.js";
import { EXIT } from "../../src/runtime/errors.js";
import { run, type SourceSpec } from "../../src/runtime/run.js";

const root = new URL("../../", import.meta.url).pathname;
const shop = resolveSource(
  loadConfig(join(root, "examples", "nf.yaml")),
  "shop",
);
const dir = mkdtempSync(join(tmpdir(), "nf-toolbox-"));

const SOURCE = (password = String(shop.password)) => `kind: source
name: shop-pg
type: postgres
host: ${shop.host}
port: ${shop.port}
database: ${shop.database}
user: ${shop.user}
password: ${JSON.stringify(password)}
`;
const TOOL = `---
kind: tool
name: region-revenue
type: postgres-sql
source: shop-pg
description: Revenue of one region.
parameters:
  - name: region
    type: string
    description: The region's name.
statement: |
  SELECT r.name AS region, SUM(l.amount) AS revenue
  FROM order_lines l JOIN orders o ON o.id = l.order_id JOIN customers c ON c.id = o.customer_id
  JOIN regions r ON r.id = c.region_id WHERE r.name = $1 GROUP BY r.name
`;
const tools = join(dir, "tools.yaml");
writeFileSync(tools, SOURCE() + TOOL);

/** An nf.yaml in its own folder, beside a copy of the Toolbox file, and the config it loads. */
function config(source: string, toolsText = SOURCE() + TOOL) {
  const d = mkdtempSync(join(dir, "cfg-"));
  writeFileSync(join(d, "tools.yaml"), toolsText);
  writeFileSync(
    join(d, "nf.yaml"),
    `sources:\n  shop:\n${source.replace(/^/gm, "    ")}\n`,
  );
  return loadConfig(join(d, "nf.yaml"));
}

const META = `export const meta = { name: "toolbox-test", description: "a run on a Toolbox source" };\n`;
const go = (body: string, spec: Partial<SourceSpec> = {}) =>
  run({
    script: META + body,
    sources: {
      shop: {
        connect: () =>
          connectToolbox({ name: "shop", file: tools, source: "shop-pg" }),
        tools: ["region-revenue"],
        ...spec,
      },
    },
    runsDir: null,
    progress: () => {},
  });

describe("a toolbox source in nf.yaml", () => {
  it("names the Toolbox file relative to nf.yaml and connects through the sidecar", async () => {
    const cfg = config("type: toolbox\nfile: tools.yaml\nsource: shop-pg");
    const s = resolveSource(cfg, "shop");
    expect(s).toMatchObject({
      type: "toolbox",
      file: join(cfg.path, "..", "tools.yaml"),
      source: "shop-pg",
    });
    const a = await connectSource(s, cfg.path);
    try {
      expect(a.card).toMatchObject({ engine: "postgresql", level: 2 });
      expect(a.identity).toMatchObject({ user: shop.user, canWrite: false });
      const r = await a.execute("SELECT count(*)::int AS n FROM regions", [], {
        maxRows: 10,
        timeoutMs: 10_000,
      });
      expect(r.rows).toEqual([{ n: 5 }]);
      expect(r.columns[0]).toMatchObject({ name: "n", type: "integer" });
    } finally {
      await a.close();
    }
  });

  it("lists the file's tools in nf guide, and takes allowWritableReader", async () => {
    const cfg = config(
      "type: toolbox\nfile: tools.yaml\nallowWritableReader: true",
    );
    expect(resolveSource(cfg, "shop").allowWritableReader).toBe(true);
    const input = await inputOfConfig(cfg, undefined, { offline: true });
    expect(input.tools).toContainEqual(
      expect.objectContaining({
        name: "region-revenue",
        source: "shop",
        parameters: {
          properties: { region: { type: "string" } },
          required: ["region"],
        },
      }),
    );
  });

  it("refuses a field that a toolbox source does not take, and a missing file", () => {
    expect(() => config("type: toolbox\nfile: tools.yaml\nhost: x")).toThrow(
      /host is not a field of a toolbox source/,
    );
    expect(() => config("type: toolbox")).toThrow(/sources.shop.file/);
  });
});

describe("the sidecar's start", () => {
  it("reports a sign-on the source refuses as SIGN_ON_FAILED", async () => {
    const f = join(dir, "bad-password.yaml");
    writeFileSync(f, SOURCE("not-the-password"));
    await expect(
      connectToolbox({ name: "shop", file: f }),
    ).rejects.toMatchObject({
      code: "SIGN_ON_FAILED",
      message: expect.stringMatching(/could not sign on/),
    });
  });

  it("reports a source the file does not have as BAD_CONFIG", async () => {
    await expect(
      connectToolbox({ name: "shop", file: tools, source: "nope" }),
    ).rejects.toMatchObject({
      code: "BAD_CONFIG",
    });
  });

  it("says how to build the sidecar when it is not built", async () => {
    const before = process.env.NF_TOOLBOX_DIR;
    process.env.NF_TOOLBOX_DIR = join(dir, "no-such-folder");
    try {
      await expect(
        connectToolbox({ name: "shop", file: tools }),
      ).rejects.toMatchObject({
        code: "BAD_CONFIG",
        next: expect.stringMatching(/npm run build:toolbox/),
      });
    } finally {
      if (before === undefined) delete process.env.NF_TOOLBOX_DIR;
      else process.env.NF_TOOLBOX_DIR = before;
    }
  });

  it("fails a call with the sidecar's exit when the sidecar dies", async () => {
    const f = join(dir, "dies.yaml");
    writeFileSync(f, SOURCE());
    const a = await connectToolbox({ name: "shop", file: f });
    execFileSync("pkill", ["-f", f]);
    await expect(
      a.execute("SELECT 1 AS one", [], { maxRows: 1, timeoutMs: 5000 }),
    ).rejects.toMatchObject({
      code: "OTHER",
      message: expect.stringMatching(/sidecar exited/),
    });
    await a.close();
  });
});

describe("the tools a Toolbox file attaches to the source", () => {
  it("runs one from a script as Toolbox runs it, and keeps its arguments in the evidence", async () => {
    const { exit, envelope } = await go(
      `export default async () => { const rows = await tools["region-revenue"]({ region: "Central" }); return rows[0]; }`,
    );
    expect(exit).toBe(EXIT.ok);
    expect(envelope.result).toEqual({ region: "Central", revenue: 2912040.92 });
    expect(envelope.evidence[0]).toMatchObject({
      kind: "tool",
      tool: "region-revenue",
      params: [{ region: "Central" }],
      rows: 1,
    });
  });

  it("refuses the tools of a source with restricted columns, whose results the restricted check cannot read", async () => {
    const { envelope } = await go(`export default async () => 1`, {
      restricted: ["public.customers.name"],
    });
    expect(envelope.error).toMatchObject({
      code: "BAD_CONFIG",
      message: expect.stringMatching(/restricts columns/),
    });
  });

  it("cuts a tool's rows at the call's limit", async () => {
    const { envelope } = await go(
      `export default async () => (await tools["region-revenue"]({ region: "Central" }).opts({ limit: 0 })).length`,
    );
    expect(envelope.result).toBe(0);
    expect(envelope.evidence[0]).toMatchObject({ rows: 0, truncated: true });
  });
});

describe("the checks nf makes before a statement reaches the sidecar", () => {
  it("refuses a routine on the source's block list", async () => {
    const { envelope } = await go(
      "export default async () => sql`SELECT pg_sleep(0)`",
      {
        block: { statements: [], routines: ["pg_sleep"] },
      },
    );
    expect(envelope.error).toMatchObject({
      code: "READ_ONLY",
      message: expect.stringMatching(/pg_sleep/),
    });
  });

  it("cancels a statement past the run's time budget", async () => {
    const t = performance.now();
    const { envelope } = await run({
      script: `${META}export default async () => sql\`SELECT pg_sleep(30)\``,
      sources: {
        shop: { connect: () => connectToolbox({ name: "shop", file: tools }) },
      },
      runsDir: null,
      budget: { seconds: 1 },
      progress: () => {},
    });
    expect(envelope.error?.code).toBe("TIME_EXCEEDED");
    expect(performance.now() - t).toBeLessThan(10_000);
  });
});

describe("nf run on a type: toolbox source", () => {
  const validate = new Ajv2020({ strict: false }).compile(
    JSON.parse(
      readFileSync(join(root, "spec", "envelope.schema.json"), "utf8"),
    ),
  );
  const AUTH_TOOL = `---
kind: tool
name: secret-revenue
type: postgres-sql
source: shop-pg
description: Revenue, for signed-in callers only.
authRequired: [my-auth]
statement: SELECT 1 AS one
`;
  const nf = (...args: string[]) => {
    const r = spawnSync(
      process.execPath,
      [join(root, "dist", "src", "cli", "main.js"), ...args],
      {
        encoding: "utf8",
      },
    );
    return { exit: r.status, envelope: JSON.parse(r.stdout) };
  };

  it("offers the attached tools, warns about one the sidecar left out, and replays a tool call", () => {
    const cfg = config(
      "type: toolbox\nfile: tools.yaml",
      SOURCE() + TOOL + AUTH_TOOL,
    );
    const d = join(cfg.path, "..");
    writeFileSync(
      join(d, "nf.yaml"),
      `${readFileSync(cfg.path, "utf8")}runsDir: runs\n`,
    );
    writeFileSync(
      join(d, "q.ts"),
      `${META}export default async () => (await tools["region-revenue"]({ region: "Central" }))[0];`,
    );
    const first = nf(
      "run",
      join(d, "q.ts"),
      "--config",
      join(d, "nf.yaml"),
      "--quiet",
    );
    expect(first.exit, JSON.stringify(first.envelope.error)).toBe(EXIT.ok);
    expect(validate(first.envelope), JSON.stringify(validate.errors)).toBe(
      true,
    );
    expect(first.envelope.result).toEqual({
      region: "Central",
      revenue: 2912040.92,
    });
    expect(first.envelope.warnings).toContainEqual(
      expect.stringMatching(/tool secret-revenue is left out/),
    );
    const again = nf(
      "run",
      join(d, "q.ts"),
      "--config",
      join(d, "nf.yaml"),
      "--quiet",
      "--replay",
      first.envelope.run.id,
    );
    expect(again.exit, JSON.stringify(again.envelope.error)).toBe(EXIT.ok);
    expect(validate(again.envelope), JSON.stringify(validate.errors)).toBe(
      true,
    );
    expect(again.envelope.result).toEqual(first.envelope.result);
    expect(again.envelope.evidence[0]).toMatchObject({
      kind: "tool",
      cached: true,
    });
  });
});
