// nf runs, nf runs show and nf sources: the runs folder read newest first, with each run's mode, exit code and first
// line; a run's envelope; and the sources with their conformance level, and with --check, the identity check of a run.
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/cli/config.js";
import { listRuns, showRun } from "../../src/cli/runs.js";
import {
  configSources,
  listSources,
  type SourceEntry,
} from "../../src/cli/sources.js";
import { SignOnError } from "../../src/runtime/errors.js";
import { hintOf } from "../../src/runtime/hints.js";
import { run } from "../../src/runtime/run.js";
import { type Fake, fakeAdapter, opts } from "./fake.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const cli = join(root, "dist", "src", "cli", "main.js");
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "nf-cli-runs-")));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/** Run the built nf in a folder, with NF_CONFIG and NF_RUNS_DIR removed from the environment unless env sets them. */
function nf(cwd: string, args: string[], env: Record<string, string> = {}) {
  const base = { ...process.env };
  delete base.NF_CONFIG;
  delete base.NF_RUNS_DIR;
  const r = spawnSync(process.execPath, [cli, ...args, "--compact"], {
    cwd,
    encoding: "utf8",
    env: { ...base, ...env },
  });
  return {
    status: r.status,
    doc: JSON.parse(r.stdout) as Record<string, unknown>,
  };
}

describe("nf runs", () => {
  const runsDir = join(tmp, "runs");
  const ids: string[] = [];
  const at = (i: number) => new Date(Date.UTC(2026, 0, 1, 12, i));

  it("lists the runs newest first, with id, time, mode, exit code and first line, and skips what is not a run", async () => {
    const fake = fakeAdapter("db", [{ match: /^SELECT 1/, rows: [{ n: 1 }] }]);
    const scripts = [
      "// first\nexport default async function () { return (await sql`SELECT 1`).length; }",
      "export default async function () { throw new Error('no'); }",
    ];
    for (const s of scripts)
      ids.push((await run(opts(s, fake, { runsDir }))).envelope.run.id);
    ids.push(
      (
        await run(
          opts("export default async function () { return 1; }", fake, {
            runsDir,
            mode: "propose",
          }),
        )
      ).envelope.run.id,
    );
    // A run that has not finished has a script and no envelope; the ledger is not a run.
    const unfinished = join(runsDir, "run_00000000aaaa");
    mkdirSync(unfinished);
    writeFileSync(
      join(unfinished, "script.ts"),
      "\n\n  export const meta = {};\n",
    );
    writeFileSync(join(runsDir, "ledger.jsonl"), "");
    for (const [i, id] of [...ids, "run_00000000aaaa"].entries())
      utimesSync(join(runsDir, id, "script.ts"), at(i), at(i));

    const runs = listRuns(runsDir);
    expect(runs.map((r) => r.id)).toEqual([
      "run_00000000aaaa",
      ids[2],
      ids[1],
      ids[0],
    ]);
    expect(runs[0]).toEqual({
      id: "run_00000000aaaa",
      time: at(3).toISOString(),
      mode: null,
      exit: null,
      firstLine: "export const meta = {};",
    });
    expect(runs[1]).toMatchObject({ mode: "propose", exit: 0 });
    expect(runs[2]).toMatchObject({ mode: "observe", exit: 1 });
    expect(runs[3]).toMatchObject({
      mode: "observe",
      exit: 0,
      firstLine:
        'export const meta = { name: "test", description: "a unit test" };',
    });
    expect(listRuns(join(tmp, "none"))).toEqual([]);
  });

  it("shows a run's envelope, and refuses an id that is not a run", () => {
    expect(showRun(runsDir, ids[0])).toMatchObject({
      ok: true,
      run: { id: ids[0] },
      result: 1,
    });
    expect(() => showRun(runsDir, "../x")).toThrow(
      expect.objectContaining({ code: "BAD_RUN_ID" }),
    );
    expect(() => showRun(runsDir, "run_ffffffffffff")).toThrow(
      expect.objectContaining({ code: "NO_SUCH_RUN" }),
    );
    expect(() => showRun(runsDir, "run_00000000aaaa")).toThrow(
      expect.objectContaining({
        code: "NO_SUCH_RUN",
        message: expect.stringMatching(/no envelope/),
      }),
    );
  });

  it("works from the command line without an nf.yaml, and takes the runs folder from nf.yaml when there is one", () => {
    const empty = join(tmp, "empty");
    mkdirSync(empty);
    const listed = nf(empty, ["runs", "--runs-dir", runsDir]);
    expect(listed.status).toBe(0);
    expect((listed.doc.runs as { id: string }[]).map((r) => r.id)).toEqual([
      "run_00000000aaaa",
      ids[2],
      ids[1],
      ids[0],
    ]);
    expect(nf(empty, ["runs"], { NF_RUNS_DIR: runsDir }).doc.runsDir).toBe(
      runsDir,
    );
    const shown = nf(empty, ["runs", "show", ids[1]!, "--runs-dir", runsDir]);
    expect(shown).toMatchObject({
      status: 0,
      doc: { ok: false, error: { code: "SCRIPT_ERROR" } },
    });
    const withConfig = join(tmp, "with-config");
    mkdirSync(withConfig);
    writeFileSync(
      join(withConfig, "nf.yaml"),
      `sources:\n  db:\n    type: postgres\n    password: \${UNSET_PASSWORD}\nrunsDir: ${runsDir}\n`,
    );
    expect(nf(withConfig, ["runs"]).doc.runsDir).toBe(runsDir);
    // NF_CONFIG that names a missing file is still an error, as for every other command.
    expect(
      nf(empty, ["runs"], { NF_CONFIG: join(tmp, "missing.yaml") }),
    ).toMatchObject({ status: 2, doc: { error: { code: "NO_CONFIG" } } });
    expect(nf(empty, ["runs", "list", "--runs-dir", runsDir])).toMatchObject({
      status: 2,
      doc: { error: { code: "USAGE" } },
    });
    expect(nf(empty, ["runs", "show", "--runs-dir", runsDir])).toMatchObject({
      status: 2,
      doc: { error: { code: "USAGE" } },
    });
  });
});

describe("nf sources", () => {
  const dir = join(tmp, "sources");
  mkdirSync(dir);
  const yaml = join(dir, "nf.yaml");
  // The password variable is not set: a listing reads no connection field, so it needs none.
  writeFileSync(
    yaml,
    [
      "sources:",
      "  pg:\n    type: postgres\n    host: 127.0.0.1\n    port: 1\n    database: x\n    user: x\n    password: ${NF_TEST_UNSET_PASSWORD}",
      "  ibmi:\n    type: mapepire\n    engine: db2i\n    host: example\n    jar: ./missing.jar\n    allowWritableReader: true",
      "  conn:\n    type: module\n    module: ./missing.mjs",
      "",
    ].join("\n"),
  );
  mkdirSync(join(dir, ".nf", "conformance"), { recursive: true });
  writeFileSync(
    join(dir, ".nf", "conformance", "pg.json"),
    JSON.stringify({
      source: "pg",
      connector: null,
      engine: "postgresql",
      declared: 3,
      reached: 3,
    }),
  );
  writeFileSync(
    join(dir, ".nf", "conformance", "ibmi.json"),
    JSON.stringify({
      source: "ibmi",
      connector: null,
      engine: "db2i",
      declared: 2,
      reached: 1,
    }),
  );

  it("lists every source with its type, engine and level without connecting or reading a password", () => {
    const r = nf(dir, ["sources"]);
    expect(r.status).toBe(0);
    expect(r.doc.sources).toEqual([
      {
        name: "pg",
        from: yaml,
        type: "postgres",
        engine: "postgresql",
        level: 3,
        conformance: "proven",
      },
      // The kit reached a lower level than the card states, so the level is only declared.
      {
        name: "ibmi",
        from: yaml,
        type: "mapepire",
        engine: "db2i",
        level: 2,
        conformance: "declared",
      },
      // No report, and a connector named by a path: its level is unknown until --check reads its card.
      {
        name: "conn",
        from: yaml,
        type: "module",
        engine: null,
        level: null,
        conformance: "declared",
      },
    ]);
    expect(JSON.stringify(r.doc)).not.toMatch(/password|127\.0\.0\.1/);
  });

  it("with --check, signs on to each source, reports each failure on its own, and exits with the first failure's code", () => {
    const r = nf(dir, ["sources", "--check"], { NF_TEST_UNSET_PASSWORD: "x" });
    const sources = r.doc.sources as {
      name: string;
      check: {
        ok: boolean;
        error?: { code: string; next?: string; see?: string };
      };
    }[];
    expect(
      sources.map((s) => [s.name, s.check.ok, s.check.error?.code]),
    ).toEqual([
      ["pg", false, "SIGN_ON_FAILED"],
      ["ibmi", false, "BAD_CONFIG"],
      ["conn", false, "BAD_CONFIG"],
    ]);
    // Each failure carries what to do next and the guide topic, as every error nf reports does.
    for (const s of sources)
      expect(s.check.error, s.name).toMatchObject({
        next: expect.stringMatching(/\S/),
        see: `nf guide ${s.check.error!.code}`,
      });
    expect(sources[0]!.check.error!.next).toBe(hintOf("SIGN_ON_FAILED").next);
    expect(r.status).toBe(5);
  });

  const entry = (
    name: string,
    adapter: Fake | (() => Promise<never>),
    extra: Partial<SourceEntry> = {},
  ): SourceEntry => ({
    name,
    from: yaml,
    type: "module",
    engine: null,
    connect: typeof adapter === "function" ? adapter : async () => adapter,
    allowWritableReader: false,
    allowUnsafeIdentity: false,
    ...extra,
  });

  it("makes the identity check of a run, and closes every adapter it opened", async () => {
    const ok = fakeAdapter("ok", []);
    const writes = fakeAdapter("writes", [], {
      identity: { canWrite: true, reasons: ["INSERT on t"] },
    });
    const allowed = fakeAdapter("allowed", [], {
      identity: { canWrite: true, reasons: ["INSERT on t"] },
    });
    const unsafe = fakeAdapter("unsafe", [], {
      identity: { safe: false, reasons: ["superuser"] },
    });
    const contract = fakeAdapter("contract", [], { card: { contract: "2.0" } });
    const cfg = loadConfig(yaml);
    const rows = await listSources(cfg, {
      check: true,
      entries: [
        entry("ok", ok),
        entry("writes", writes),
        entry("allowed", allowed, { allowWritableReader: true }),
        entry("unsafe", unsafe),
        entry("contract", contract),
        entry("down", () => Promise.reject(new Error("refused"))),
        entry("own", () =>
          Promise.reject(
            new SignOnError(
              "own",
              "source own: no route",
              "SIGN_ON_FAILED",
              "Open the port first.",
            ),
          ),
        ),
      ],
    });
    expect(
      rows.map((r) => [r.name, r.check?.ok, r.check?.error?.code ?? null]),
    ).toEqual([
      ["ok", true, null],
      ["writes", false, "IDENTITY_MAY_WRITE"],
      ["allowed", true, null],
      ["unsafe", false, "IDENTITY_UNSAFE"],
      ["contract", false, "ADAPTER_CONTRACT"],
      ["down", false, "INTERNAL"],
      ["own", false, "SIGN_ON_FAILED"],
    ]);
    // A failure carries the code's next, or the raise site's own when it gives one, and the guide topic.
    expect(rows[1]!.check!.error).toMatchObject({
      next: hintOf("IDENTITY_MAY_WRITE").next,
      see: "nf guide IDENTITY_MAY_WRITE",
    });
    expect(rows[6]!.check!.error).toMatchObject({
      next: "Open the port first.",
      see: "nf guide SIGN_ON_FAILED",
    });
    expect(rows[0]).toMatchObject({
      engine: "fake",
      level: 2,
      conformance: "declared",
      check: {
        identity: { user: "reader", safe: true, can_write: false, reasons: [] },
        warnings: [],
      },
    });
    expect(rows[2]!.check!.warnings![0]).toMatch(/may write/);
    expect([ok, writes, allowed, unsafe, contract].every((a) => a.closed)).toBe(
      true,
    );
  });

  it("reads nf.yaml's sources with the options a run gives them", () => {
    const entries = configSources(loadConfig(yaml));
    expect(
      entries.map((e) => [
        e.name,
        e.engine,
        e.allowWritableReader,
        e.allowUnsafeIdentity,
      ]),
    ).toEqual([
      ["pg", "postgresql", false, false],
      ["ibmi", "db2i", true, false],
      ["conn", null, false, false],
    ]);
  });
});
