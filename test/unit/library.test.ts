// The library surface: nf, packed and unpacked into a project of its own, is imported by its package name.
// Its main entry gives run, the adapters' connect functions, runConformance and loadConfig, a program runs a script
// with it, and TypeScript finds the types of the entry and of spec/adapter.d.ts through the package's exports.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { installNf, root } from "./packed.js";

// Inside the repository, so that nf's dependencies resolve from its node_modules (see installNf).
const tmp = mkdtempSync(join(root, ".nf-library-"));
const project = join(tmp, "project");
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

// Each test starts node or tsc, which can take more than the default 5 s on a busy CI runner.
describe("nf as a library", { timeout: 120_000 }, () => {
  beforeAll(() => installNf(project, join(tmp, "packs")), 300_000);

  it("exports run, the connect functions, runConformance and loadConfig from its package name", () => {
    const program = `
import * as nf from "normalform";
console.log(JSON.stringify(Object.keys(nf).sort()));
`;
    writeFileSync(join(project, "keys.mjs"), program);
    const keys = JSON.parse(
      execFileSync(process.execPath, ["keys.mjs"], {
        cwd: project,
        encoding: "utf8",
      }),
    );
    expect(keys).toEqual(
      expect.arrayContaining([
        "connectMapepire",
        "connectPostgres",
        "loadConfig",
        "run",
        "runConformance",
      ]),
    );
  });

  it("runs a script with an adapter the program defines, and reads nf.yaml", () => {
    writeFileSync(
      join(project, "nf.yaml"),
      "sources:\n  shop:\n    type: postgres\n    host: db.example\n",
    );
    const program = `
import { loadConfig, run } from "normalform";
const card = {
  contract: "1.0", engine: "memory", version: "1", level: 2, parameters: { style: "numbered" },
  identifiers: { quote: '"', unquotedFold: "lower" }, limit: "limit", catalog: "none",
  features: { describe: false, describeExpressionTypes: false, exactDecimal: true, rowEstimate: false, returning: false, readOnly: "transaction", concurrentStatements: true },
  guard: { sideEffectRoutines: [], sessionStatements: [] }, notes: [],
};
const adapter = {
  name: "memory", card, identity: { user: "reader", safe: true, canWrite: false, reasons: [] },
  fragments: { bucket: (u, e) => e, decimal: (e) => e },
  describe: async () => [], explain: async () => ({ estimatedRows: null, plan: "" }),
  execute: async (text) => ({ rows: [{ n: 42, text }], columns: [{ name: "n", type: "integer", nativeType: null }, { name: "text", type: "text", nativeType: null }], truncated: false }),
  catalog: { schemas: async () => [], tables: async () => [], columns: async () => [], keys: async () => [] },
  cancel: async () => {}, close: async () => {},
};
const script = 'export const meta = { name: "lib", description: "from a library" };\\nexport default async function () { const [r] = await sql\`SELECT \${args.n}\`; return r.n; }';
const { exit, envelope } = await run({ script, args: { n: 1 }, sources: { memory: { connect: async () => adapter } }, runsDir: null });
const cfg = loadConfig("nf.yaml");
console.log(JSON.stringify({ exit, ok: envelope.ok, result: envelope.result, statement: envelope.evidence[0].statement, source: cfg.sources.shop.host }));
`;
    writeFileSync(join(project, "run.mjs"), program);
    const out = JSON.parse(
      execFileSync(process.execPath, ["run.mjs"], {
        cwd: project,
        encoding: "utf8",
      }),
    );
    expect(out).toEqual({
      exit: 0,
      ok: true,
      result: 42,
      statement: "SELECT $1",
      source: "db.example",
    });
  });

  it("gives TypeScript the entry's types and the adapter contract's", () => {
    writeFileSync(
      join(project, "typed.ts"),
      `
import { run, type Adapter, type DialectCard, type Envelope, type RunOptions } from "normalform";
const level: DialectCard["level"] = 3;
const options: Pick<RunOptions, "runsDir"> = { runsDir: null };
export async function go(adapter: Adapter): Promise<Envelope> {
  return (await run({ script: "", sources: { a: { connect: async () => adapter } }, ...options })).envelope;
}
export { level };
`,
    );
    writeFileSync(
      join(project, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          module: "NodeNext",
          moduleResolution: "NodeNext",
          target: "ES2023",
          strict: true,
          noEmit: true,
          skipLibCheck: false,
          types: ["node"],
          typeRoots: [join(root, "node_modules", "@types")],
        },
        files: ["typed.ts"],
      }),
    );
    expect(() =>
      execFileSync(
        join(root, "node_modules", ".bin", "tsc"),
        ["-p", "tsconfig.json"],
        { cwd: project, encoding: "utf8" },
      ),
    ).not.toThrow();
  });
});
