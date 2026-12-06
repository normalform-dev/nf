// The examples suite against a real server: every script in examples/scripts runs through the built nf as
// examples/scripts/manifest.json says and returns the manifest's oracle values with the evidence it claims, and
// every recovery pair in examples/recover ends with its folder's code and that code's advice and, fixed, returns ok.
// The oracle values in the manifest were computed with independent SQL against the rows that examples/seed.mjs
// generates. Last, nf types and the MCP describe tool give the archive the same row types, whose comments carry its
// keys, an accepted field note and its restricted column.
//
// The runs use a temporary nf.yaml with three sources, which this file writes: shop (the database of
// NF_PGDATABASE, with its writer), archive (a copy of the shop made with scripts/test-db.mjs that lacks the orders
// placed after 2025-12-24, with customers.name restricted and a statement timeout of 2 s) and shop-tools (the source
// of examples/tools.yaml). examples/nf.yaml stays as it is.
//   NF_PGHOST, NF_PGPORT, NF_PGDATABASE   default 127.0.0.1:54329 and shop
import { execFile, execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error: a plain JavaScript module without types
import { seed } from "../../examples/seed.mjs";
import { CODES } from "../../src/runtime/errors.js";
import {
  impliedKinds,
  type Manifest,
  type RecoveryRun,
  readHeader,
  type Step,
} from "../unit/examples-lib.js";

const root = new URL("../../", import.meta.url).pathname;
const cli = join(root, "dist", "src", "cli", "main.js");
const scriptsDir = join(root, "examples", "scripts");
const recoverDir = join(root, "examples", "recover");
const host = process.env.NF_PGHOST ?? "127.0.0.1";
const port = process.env.NF_PGPORT ?? "54329";
const db = process.env.NF_PGDATABASE ?? "shop";
const archiveDb = `${db}_archive`;
const adminUrl = (name: string) =>
  `postgres://postgres:nf-admin-dev@${host}:${port}/${name}`;
const manifest = JSON.parse(
  readFileSync(join(scriptsDir, "manifest.json"), "utf8"),
) as Manifest;
const tmp = mkdtempSync(join(tmpdir(), "nf-examples-"));
const config = join(tmp, "nf.yaml");
/** A folder without nf.yaml, for the runs that take examples/tools.yaml as their whole configuration. */
const toolboxDir = join(tmp, "toolbox-only");
const run = promisify(execFile);

const source = (database: string, extra: string) => `
    type: postgres
    host: ${host}
    port: ${port}
    database: ${database}
    user: nf_reader
    password: \${NF_READER_PASSWORD:-nf-reader-dev}${extra}`;

beforeAll(async () => {
  mkdirSync(toolboxDir);
  await seed(adminUrl(db));
  execFileSync(
    process.execPath,
    [join(root, "scripts", "test-db.mjs"), archiveDb],
    { stdio: "ignore" },
  );
  const archive = new pg.Client({ connectionString: adminUrl(archiveDb) });
  await archive.connect();
  await archive.query(
    "DELETE FROM order_lines WHERE order_id IN (SELECT id FROM orders WHERE order_date >= '2025-12-25')",
  );
  await archive.query("DELETE FROM orders WHERE order_date >= '2025-12-25'");
  await archive.query("ANALYZE");
  await archive.end();
  writeFileSync(
    config,
    `sources:
  shop:${source(
    db,
    `
    writer:
      user: nf_writer
      password: \${NF_WRITER_PASSWORD:-nf-writer-dev}`,
  )}
  archive:${source(
    archiveDb,
    `
    restricted: [public.customers.name]
    statementTimeoutMs: 2000`,
  )}
toolbox:
  - ${join(root, "examples", "tools.yaml")}
runsDir: runs
`,
  );
}, 120_000);

afterAll(async () => {
  // propose-change commits a change in its apply step, so the shop is seeded again for the files that run after.
  await seed(adminUrl(db));
  rmSync(tmp, { recursive: true, force: true });
}, 60_000);

/**
 * Run nf with these arguments in the temporary project, and parse the one JSON document it prints. With
 * toolboxOnly, nf runs in a folder without nf.yaml and takes examples/tools.yaml as its whole configuration.
 */
async function nf(
  args: string[],
  toolboxOnly = false,
): Promise<{ exit: number; doc: Record<string, unknown> }> {
  const { NF_CONFIG: _, ...inherited } = process.env;
  const env = { ...inherited, NF_PGDATABASE: db };
  const where = toolboxOnly
    ? {
        args: [
          ...args,
          "--tools-file",
          join(root, "examples", "tools.yaml"),
          "--runs-dir",
          join(tmp, "runs"),
        ],
        cwd: toolboxDir,
      }
    : { args: [...args, "--config", config], cwd: tmp };
  try {
    const { stdout } = await run(process.execPath, [cli, ...where.args], {
      cwd: where.cwd,
      env,
      maxBuffer: 64 * 1024 * 1024,
    });
    return { exit: 0, doc: JSON.parse(stdout) };
  } catch (e) {
    const x = e as { code?: number; stdout?: string; stderr?: string };
    if (typeof x.code !== "number" || !x.stdout)
      throw new Error(`nf ${args.join(" ")}: ${x.stderr ?? String(e)}`);
    return { exit: x.code, doc: JSON.parse(x.stdout) };
  }
}

/** The value at a dotted path, such as result.byRegion.Central or evidence.0.kind. */
function at(doc: unknown, path: string): unknown {
  let v: unknown = doc;
  for (const k of path.split("."))
    v = v == null ? undefined : (v as Record<string, unknown>)[k];
  return v;
}

/** A string "$2.result.token" is that path of step 2's output; anything else is itself. */
function resolveRef(v: unknown, outputs: Record<string, unknown>[]): unknown {
  if (typeof v === "string" && /^\$\d+\./.test(v)) {
    const [, n, path] = /^\$(\d+)\.(.*)$/.exec(v)!;
    return at(outputs[Number(n) - 1], path!);
  }
  if (Array.isArray(v)) return v.map((x) => resolveRef(x, outputs));
  if (v && typeof v === "object")
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [k, resolveRef(x, outputs)]),
    );
  return v;
}

/**
 * Check one expected value. {$match: regex}, {$gte: n} and {$lte: n} are predicates; any other object or array is
 * compared key by key, so that a predicate may sit inside it; anything else must be equal.
 */
function check(actual: unknown, expected: unknown, path: string): void {
  if (Array.isArray(expected)) {
    expect(Array.isArray(actual), `${path} is an array`).toBe(true);
    expect((actual as unknown[]).length, `${path}.length`).toBe(
      expected.length,
    );
    for (const [i, e] of expected.entries())
      check((actual as unknown[])[i], e, `${path}.${i}`);
    return;
  }
  if (expected && typeof expected === "object") {
    const e = expected as Record<string, unknown>;
    if ("$match" in e)
      return void expect(String(actual), path).toMatch(
        new RegExp(String(e.$match)),
      );
    if ("$gte" in e || "$lte" in e) {
      expect(typeof actual, path).toBe("number");
      if ("$gte" in e)
        expect(actual as number, path).toBeGreaterThanOrEqual(e.$gte as number);
      if ("$lte" in e)
        expect(actual as number, path).toBeLessThanOrEqual(e.$lte as number);
      return;
    }
    expect(
      actual !== null && typeof actual === "object" && !Array.isArray(actual),
      `${path} is an object`,
    ).toBe(true);
    expect(Object.keys(actual as object).sort(), `${path}: its keys`).toEqual(
      Object.keys(e).sort(),
    );
    for (const [k, v] of Object.entries(e))
      check((actual as Record<string, unknown>)[k], v, `${path}.${k}`);
    return;
  }
  expect(actual, path).toEqual(expected);
}

/** The options of nf run for a step. */
function runOptions(s: {
  args?: unknown;
  mode?: string;
  source?: string;
  budget?: Record<string, number>;
  approve?: unknown;
  resume?: unknown;
  replay?: unknown;
  noJournal?: boolean;
}): string[] {
  const out: string[] = ["--quiet"];
  if (s.noJournal) out.push("--no-journal");
  if (s.args !== undefined) out.push("--args", JSON.stringify(s.args));
  if (s.mode) out.push("--mode", s.mode);
  if (s.source) out.push("--source", s.source);
  if (s.budget)
    out.push(
      "--budget",
      Object.entries(s.budget)
        .map(([k, v]) => `${k}=${v}`)
        .join(","),
    );
  if (s.approve) out.push("--approve", String(s.approve));
  if (s.resume) out.push("--resume", String(s.resume));
  if (s.replay) out.push("--replay", String(s.replay));
  return out;
}

describe("the examples suite", () => {
  for (const entry of manifest.examples) {
    const steps: Step[] = entry.steps ?? [entry];
    it(`${entry.script}: ${entry.title ?? readHeader(readFileSync(join(scriptsDir, entry.script), "utf8")).question}`, async () => {
      const outputs: Record<string, unknown>[] = [];
      const kinds = new Set<string>();
      for (const [i, raw] of steps.entries()) {
        const step = resolveRef(raw, outputs) as Step;
        const where = `${entry.script} step ${i + 1}`;
        const { exit, doc } = step.nf
          ? await nf(step.nf)
          : await nf([
              "run",
              join(scriptsDir, step.script ?? entry.script),
              ...runOptions(step),
            ]);
        expect(exit, `${where}: ${JSON.stringify(doc.error)}`).toBe(
          step.exit ?? 0,
        );
        for (const [path, value] of Object.entries(step.expect ?? {}))
          check(at(doc, path), value, `${where}: ${path}`);
        const evidence = (doc.evidence ?? []) as { kind: string }[];
        for (const e of evidence) kinds.add(e.kind);
        for (const k of step.evidence ?? [])
          expect(
            evidence.map((e) => e.kind),
            `${where}: evidence of kind ${k}`,
          ).toContain(k);
        outputs.push(doc);
      }
      // What the Uses line names must show in the envelopes: each call's kind of evidence, a note, a saved file.
      const implied = impliedKinds(
        readHeader(readFileSync(join(scriptsDir, entry.script), "utf8")).uses,
      );
      for (const any of implied.kinds)
        expect(
          any.some((k) => kinds.has(k)),
          `${entry.script} leaves evidence of kind ${any.join(" or ")}`,
        ).toBe(true);
      if (implied.notes)
        expect(
          outputs.some(
            (d) => ((d.notes as unknown[] | undefined) ?? []).length > 0,
          ),
          `${entry.script} proposes a note`,
        ).toBe(true);
      if (implied.artifacts)
        expect(
          outputs.some(
            (d) => ((d.artifacts as unknown[] | undefined) ?? []).length > 0,
          ),
          `${entry.script} saves a file`,
        ).toBe(true);
    }, 120_000);
  }
});

describe("the recovery pairs", () => {
  for (const code of readdirSync(recoverDir).sort()) {
    for (const cause of readdirSync(join(recoverDir, code)).sort()) {
      const dir = join(recoverDir, code, cause);
      if (!existsSync(join(dir, "run.json"))) continue;
      it(`${code}/${cause}: fails.ts ends with ${code}, and fixed.ts returns ok`, async () => {
        const r = JSON.parse(
          readFileSync(join(dir, "run.json"), "utf8"),
        ) as RecoveryRun;
        const fails = await nf(
          ["run", join(dir, "fails.ts"), ...runOptions(r)],
          r.toolboxOnly,
        );
        expect(
          (fails.doc.error as { code?: string } | undefined)?.code,
          JSON.stringify(fails.doc.error),
        ).toBe(code);
        expect(fails.exit).toBe(CODES[code as keyof typeof CODES]);
        // The error says what to do next, and fixed.ts follows that advice. NO_SOURCE stops the command before any run
        // starts, so its advice is in the command's failure document rather than an envelope.
        const error = fails.doc.error as { next?: unknown; see?: unknown };
        expect(error.next, `${code}/${cause}: error.next`).toMatch(
          /^[A-Z].+\.$/,
        );
        expect(error.see).toBe(`nf guide ${code}`);
        const fixed = await nf(
          ["run", join(dir, "fixed.ts"), ...runOptions({ ...r, ...r.fixed })],
          r.toolboxOnly,
        );
        expect(fixed.doc.error, `${code}/${cause}/fixed.ts`).toBeUndefined();
        expect(fixed.exit).toBe(0);
        expect(fixed.doc.ok).toBe(true);
      }, 120_000);
    }
  }
});

describe("a script that names a source its run lacks", () => {
  it("gets --source advice from nf run for a source nf.yaml has, and the configured names for one it lacks", async () => {
    const script = (name: string) => {
      const path = join(tmp, `lacks-${name}.ts`);
      writeFileSync(
        path,
        `export const meta = { name: "lacks", description: "lacks" };\nexport default async () => source("${name}").sql\`SELECT 1\`;\n`,
      );
      return path;
    };
    const archive = await nf([
      "run",
      script("archive"),
      "--no-journal",
      "--quiet",
    ]);
    expect(archive.doc.error).toMatchObject({ code: "SCRIPT_ERROR" });
    expect((archive.doc.error as { next: string }).next).toMatch(
      /such as --source shop,archive, and set meta\.sources to "many"\./,
    );
    const typo = await nf(["run", script("archve"), "--no-journal", "--quiet"]);
    expect(typo.doc.error).toMatchObject({
      code: "SCRIPT_ERROR",
      next: "nf.yaml has no source archve. Its sources: shop, archive, shop-tools.",
    });
  }, 60_000);
});

describe("the row types of the archive", () => {
  it("carry its keys, its accepted notes and its restricted column, in nf types and in the MCP describe tool alike", async () => {
    const proposed = await nf([
      "run",
      join(scriptsDir, "archive-note.ts"),
      ...runOptions({ source: "shop,archive" }),
    ]);
    expect(proposed.exit, JSON.stringify(proposed.doc.error)).toBe(0);
    const accepted = await nf([
      "notes",
      "accept",
      at(proposed.doc, "result.id") as string,
      "--by",
      "examples",
    ]);
    expect(accepted.exit, JSON.stringify(accepted.doc)).toBe(0);

    const out = join(tmp, "types");
    const types = await nf(["types", "--source", "archive", "--out", out]);
    expect(types.exit, JSON.stringify(types.doc)).toBe(0);
    const dts = readFileSync(join(out, "tables.d.ts"), "utf8");
    expect(dts).toMatch(
      / \* public\.customers, table, about \d+ rows\n \* Primary key: id\n \* Foreign key: region_id -> public\.regions\.id\n/,
    );
    expect(dts).toMatch(
      /\/\*\* character varying\(\d+\) -> restricted: arrives as a keyed token, not null \*\/\n {2}name: string;/,
    );
    expect(dts).toMatch(
      / \* Note: The archive holds orders from \S+ to 2025-12-24; newer orders are only in the shop\.\n {3}\*\/\n {2}order_date: /,
    );

    // The SDK's client gives the child only the variables it is given, so the database's coordinates are passed to it.
    const env = {
      ...Object.fromEntries(
        ["NF_PGHOST", "NF_PGPORT", "NF_READER_PASSWORD"]
          .filter((k) => process.env[k])
          .map((k) => [k, process.env[k]!]),
      ),
      NF_PGDATABASE: db,
    };
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cli, "mcp", "--config", config, "--quiet"],
      env,
      cwd: tmp,
    });
    const client = new Client({ name: "examples", version: "0" });
    await client.connect(transport);
    try {
      const described = (await client.callTool({
        name: "describe",
        arguments: { source: "archive" },
      })) as { isError?: boolean; content: { text: string }[] };
      expect(described.isError, described.content[0]?.text).toBeUndefined();
      expect(described.content[0]!.text).toBe(dts);
    } finally {
      await client.close();
    }
  }, 120_000);
});
