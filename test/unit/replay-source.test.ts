// nf run --replay of a run made on a source other than the first in nf.yaml. Needs the build (npm run build).
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it } from "vitest";
import { listRuns, showRun } from "../../src/cli/runs.js";
import { run } from "../../src/runtime/run.js";
import { fakeAdapter, opts } from "./fake.js";

const cli = join(
  fileURLToPath(new URL("../..", import.meta.url)),
  "dist",
  "src",
  "cli",
  "main.js",
);
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "nf-replay-source-")));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const env = { ...process.env };
delete env.NF_CONFIG;
delete env.NF_RUNS_DIR;
const nf = (...args: string[]) => {
  const r = spawnSync(
    process.execPath,
    [cli, ...args, "--quiet", "--compact"],
    { cwd: tmp, encoding: "utf8", env },
  );
  return { status: r.status, doc: JSON.parse(r.stdout) };
};

// nf.yaml lists a first, then b. A replay connects to nothing, so the sources need not be reachable.
const src = (db: string) =>
  `    type: postgres\n    host: 127.0.0.1\n    port: 1\n    database: ${db}\n    user: u\n    password: p\n`;
writeFileSync(
  join(tmp, "nf.yaml"),
  `sources:\n  a:\n${src("x")}  b:\n${src("y")}runsDir: ./runs\n`,
);
const runsDir = join(tmp, "runs");

it("replays a run made with --source b without asking for --source again", async () => {
  const script =
    "export default async function () { return (await sql`SELECT 1 AS n`)[0].n; }";
  // The original run: source b only, as `nf run q.ts --source b` makes it.
  const b = fakeAdapter("b", [{ match: /^SELECT 1/, rows: [{ n: 1 }] }]);
  const original = await run(opts(script, b, { runsDir }));
  expect(original.envelope).toMatchObject({ ok: true, result: 1 });
  writeFileSync(
    join(tmp, "q.ts"),
    readFileSync(join(runsDir, original.envelope.run.id, "script.ts"), "utf8"),
  );

  const r = nf(
    "run",
    "q.ts",
    "--replay",
    original.envelope.run.id,
    "--no-store-result",
  );
  expect(r.doc.error).toBeUndefined();
  expect(r.doc).toMatchObject({ ok: true, result: 1, run: { replay: true } });
  expect(r.status).toBe(0);
  const { result, ...stored } = r.doc;
  expect(result).toBe(1);
  expect(showRun(runsDir, r.doc.run.id)).toEqual(stored);
  expect(listRuns(runsDir)).toContainEqual(
    expect.objectContaining({ id: r.doc.run.id, exit: 0 }),
  );
});

it("shares identical cards across connections and replays the original version after a change", async () => {
  const runsDir = join(tmp, "versions");
  const script = 'export default () => source("db").card.version;';
  const record = (version: string, job: string) =>
    run(
      opts(
        script,
        Object.assign(fakeAdapter("db", [], { card: { version } }), { job }),
        { runsDir, storeResult: false },
      ),
    );
  const first = await record("v1", "job1");
  const second = await record("v1", "job2");
  const dir = join(runsDir, "sources");
  expect(readdirSync(dir)).toHaveLength(1);
  const snapshot = join(dir, readdirSync(dir)[0]!, "source.json");
  expect(statSync(snapshot).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(snapshot, "utf8"))).toMatchObject({
    name: "db",
    card: { version: "v1" },
  });
  const third = await record("v2", "job3");
  expect(readdirSync(dir)).toHaveLength(2);

  for (const { envelope } of [first, second, third]) {
    expect(envelope.ok).toBe(true);
    const { result, ...stored } = envelope;
    expect(showRun(runsDir, envelope.run.id)).toEqual(stored);
    expect(existsSync(join(runsDir, envelope.run.id, "sources.json"))).toBe(
      false,
    );
    const replay = await run({
      script: readFileSync(join(runsDir, envelope.run.id, "script.ts"), "utf8"),
      sources: {},
      runsDir,
      replay: envelope.run.id,
    });
    expect(replay.envelope).toMatchObject({
      ok: true,
      result,
      sources: envelope.sources,
    });
  }
});

it("replays a legacy inline card with result storage disabled in nf.yaml", () => {
  const legacy = "run_00000000abcd";
  const dir = join(runsDir, legacy);
  mkdirSync(dir, { recursive: true });
  const card = fakeAdapter("a", []).card;
  writeFileSync(
    join(dir, "sources.json"),
    JSON.stringify([{ name: "a", card }]),
  );
  writeFileSync(
    join(tmp, "legacy.ts"),
    'export const meta = { name: "legacy", description: "card" };\nexport default () => source("a").card.engine;',
  );
  const config = join(tmp, "omit.yaml");
  writeFileSync(
    config,
    `storeResult: false\n${readFileSync(join(tmp, "nf.yaml"), "utf8")}`,
  );
  const r = nf("run", "legacy.ts", "--replay", legacy, "--config", config);
  expect(r.doc).toMatchObject({ ok: true, result: card.engine });
  expect(showRun(runsDir, r.doc.run.id)).not.toHaveProperty("result");
});

it("replays a run whose default source is not its first, such as an MCP run of a tool on its source", async () => {
  // sql`...` goes to the default source, b, though a is listed first.
  const script = `export const meta = { name: "two", description: "two sources", sources: "many" };
export default async function () { return (await sql\`SELECT 1 AS n\`)[0].n; }`;
  const a = fakeAdapter("a", []);
  const b = fakeAdapter("b", [{ match: /^SELECT 1/, rows: [{ n: 2 }] }]);
  const original = await run({
    ...opts(script, [a, b], { runsDir }),
    defaultSource: "b",
  });
  expect(original.envelope).toMatchObject({ ok: true, result: 2 });
  writeFileSync(join(tmp, "q2.ts"), script);

  const r = nf("run", "q2.ts", "--replay", original.envelope.run.id);
  expect(r.doc.error).toBeUndefined();
  expect(r.doc).toMatchObject({ ok: true, result: 2, run: { replay: true } });
});
