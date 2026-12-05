// Saved scripts: the header's description and @param lines, the global args, the JSON Schema an MCP client sees,
// saving a run's script, and running a saved script with its args checked against the @param lines.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { run } from "../../src/runtime/run.js";
import {
  listSavedScripts,
  paramsSchema,
  parseHeader,
  readSavedScript,
  runSavedScript,
  saveScriptFromRun,
} from "../../src/scripts/index.js";
import { fakeAdapter, opts } from "./fake.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const cli = join(root, "dist", "src", "cli", "main.js");
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "nf-scripts-")));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const config = join(tmp, "nf.yaml");
writeFileSync(
  config,
  "sources:\n  db:\n    type: postgres\n    host: 127.0.0.1\n    port: 1\n    database: x\n    user: x\n    password: x\n",
);
const scripts = join(tmp, "scripts");
mkdirSync(scripts);

const SAVED = `/**
 * Orders of one region since a date
 *
 * @param region string The region's name
 * @param since? string The first day, as YYYY-MM-DD
 * @param limit integer
 */
export const meta = { name: "orders-of-region", description: "Orders of a region" };
export default async function () {
  return { region: args.region, since: args.since ?? null, limit: args.limit };
}
`;
writeFileSync(join(scripts, "orders.ts"), SAVED);

describe("the header of a saved script", () => {
  it("gives a description and typed parameters, and a JSON Schema that refuses names it does not list", () => {
    const h = parseHeader(SAVED);
    expect(h).toEqual({
      description: "Orders of one region since a date",
      params: [
        {
          name: "region",
          type: "string",
          description: "The region's name",
          required: true,
        },
        {
          name: "since",
          type: "string",
          description: "The first day, as YYYY-MM-DD",
          required: false,
        },
        { name: "limit", type: "integer", description: "", required: true },
      ],
    });
    expect(paramsSchema(h.params)).toEqual({
      type: "object",
      properties: {
        region: { type: "string", description: "The region's name" },
        since: { type: "string", description: "The first day, as YYYY-MM-DD" },
        limit: { type: "integer" },
      },
      required: ["region", "limit"],
      additionalProperties: false,
    });
    expect(
      paramsSchema(
        parseHeader(
          "/** x\n * @param n float\n * @param b boolean\n * @param a array\n * @param o object */",
        ).params,
      ).properties,
    ).toEqual({
      n: { type: "number" },
      b: { type: "boolean" },
      a: { type: "array" },
      o: { type: "object" },
    });
    expect(parseHeader("export const meta = {};")).toEqual({
      description: "",
      params: [],
    });
  });

  it("refuses a type it does not know, a malformed @param line and a name given twice", () => {
    expect(() => parseHeader("/** x\n * @param n number */")).toThrow(
      expect.objectContaining({
        code: "BAD_SCRIPT",
        message: expect.stringMatching(/type number/),
      }),
    );
    expect(() => parseHeader("/** x\n * @param */")).toThrow(
      expect.objectContaining({ code: "BAD_SCRIPT" }),
    );
    expect(() =>
      parseHeader("/** x\n * @param n string\n * @param n integer */"),
    ).toThrow(
      expect.objectContaining({
        code: "BAD_SCRIPT",
        message: expect.stringMatching(/twice/),
      }),
    );
  });
});

describe("the global args", () => {
  it("holds the run's arguments, the same value the default function receives", async () => {
    const out = await run(
      opts(
        "export default async function (a) { return { same: JSON.stringify(a) === JSON.stringify(args), region: args.region }; }",
        fakeAdapter("db", []),
        { args: { region: "East", n: [1, 2] } },
      ),
    );
    expect(out.envelope.result).toEqual({ same: true, region: "East" });
  });

  it("is an empty object when the run has no arguments, and exists while meta is read", async () => {
    const out = await run(
      opts(
        "const top = Object.keys(args).length;\nexport default async function () { return top; }",
        fakeAdapter("db", []),
      ),
    );
    expect(out.envelope).toMatchObject({ ok: true, result: 0 });
  });

  it("is empty while the meta the args are checked against is read, so meta.args cannot depend on them", async () => {
    const script = `export const meta = {
  name: "m", description: "d",
  args: args.skip ? undefined : { type: "object", properties: { year: { type: "integer" } }, required: ["year"], additionalProperties: false },
};
export default async function () { return args.year; }`;
    const out = await run(
      opts(script, fakeAdapter("db", []), {
        args: { skip: true, year: "not a number" },
      }),
    );
    expect(out.envelope).toMatchObject({
      ok: false,
      error: { code: "BAD_ARGS" },
    });
    expect(
      (await run(opts(script, fakeAdapter("db", []), { args: { year: 2025 } })))
        .envelope,
    ).toMatchObject({ ok: true, result: 2025 });
  });

  it("holds the args when the module loads to run, where a throw is still BAD_SCRIPT", async () => {
    const out = await run(
      opts(
        "if (args.x) throw new Error('boom');\nexport default async function () { return 1; }",
        fakeAdapter("db", []),
        { args: { x: 1 } },
      ),
    );
    expect(out.exit).toBe(2);
    expect(out.envelope).toMatchObject({
      ok: false,
      error: { code: "BAD_SCRIPT", message: expect.stringMatching(/boom/) },
    });
  });
});

describe("saved scripts", () => {
  const sources = { db: { connect: async () => fakeAdapter("db", []) } };

  it("are listed with their description, params and input schema, and one that cannot be read carries its error", async () => {
    writeFileSync(
      join(scripts, "broken.ts"),
      '/** Broken\n * @param x date */\nexport const meta = { name: "b", description: "b" };\nexport default async function () {}\n',
    );
    writeFileSync(
      join(scripts, "plain.ts"),
      'export const meta = { name: "plain", description: "No header", args: { type: "object", properties: { n: { type: "integer" } } } };\nexport default async function () { return 1; }\n',
    );
    writeFileSync(join(scripts, "not a name.ts"), "");
    const list = await listSavedScripts(scripts);
    expect(list.map((s) => s.name)).toEqual(["broken", "orders", "plain"]);
    expect(list[0]).toMatchObject({
      name: "broken",
      error: { code: "BAD_SCRIPT" },
    });
    expect(list[1]).toMatchObject({
      name: "orders",
      path: join(scripts, "orders.ts"),
      description: "Orders of one region since a date",
      inputSchema: { required: ["region", "limit"] },
    });
    // Without a header, the description and the input schema come from meta.
    expect(list[2]).toMatchObject({
      name: "plain",
      description: "No header",
      params: [],
      inputSchema: { properties: { n: { type: "integer" } } },
    });
    rmSync(join(scripts, "broken.ts"));
    rmSync(join(scripts, "plain.ts"));
    rmSync(join(scripts, "not a name.ts"));
  });

  it("are listed, when one cannot be read, with an error that carries next and see and a code from the reference", async () => {
    writeFileSync(
      join(scripts, "syntax.ts"),
      "export const meta = { name: 'b', description: 'b' ;\n",
    );
    // Code at the top of the module that fails, or never ends, while meta is read keeps nf's own code.
    writeFileSync(
      join(scripts, "throws.ts"),
      "const x = args.a.b;\nexport const meta = { name: 't', description: 't' };\nexport default async function () { return x; }\n",
    );
    writeFileSync(
      join(scripts, "loops.ts"),
      "while (true) {}\nexport const meta = { name: 'l', description: 'l' };\nexport default async function () {}\n",
    );
    // A folder named like a script cannot be read, as an unreadable file cannot, and fails with Node's EISDIR.
    mkdirSync(join(scripts, "folder.ts"));
    const list = await listSavedScripts(scripts);
    for (const f of ["syntax.ts", "throws.ts", "loops.ts"])
      rmSync(join(scripts, f));
    rmSync(join(scripts, "folder.ts"), { recursive: true });
    const syntax = list.find((s) => s.name === "syntax");
    expect(syntax).toMatchObject({
      error: {
        code: "SCRIPT_SYNTAX",
        message: expect.any(String),
        next: expect.any(String),
        see: "nf guide SCRIPT_SYNTAX",
      },
    });
    for (const name of ["throws", "loops"]) {
      const entry = list.find((s) => s.name === name);
      expect(entry && "error" in entry && entry.error.code, name).toMatch(
        /^(BAD_SCRIPT|SCRIPT_\w+)$/,
      );
      expect(entry && "error" in entry && entry.error.see, name).toMatch(
        /^nf guide (BAD_SCRIPT|SCRIPT_\w+)$/,
      );
    }
    const folder = list.find((s) => s.name === "folder");
    expect(folder).toMatchObject({
      error: {
        code: "INTERNAL",
        message: expect.stringMatching(/EISDIR/),
        see: "nf guide INTERNAL",
      },
    });
    expect(folder && "error" in folder && folder.error.next).toMatch(
      /its path and the message/,
    );
    expect(folder && "error" in folder && folder.error.next).not.toMatch(
      /run id/,
    );
  });

  it("run with their args checked against the @param lines, which end the run with BAD_ARGS in its envelope", async () => {
    const good = await runSavedScript(scripts, "orders", {
      sources,
      runsDir: null,
      args: { region: "East", limit: 5 },
    });
    expect(good.envelope).toMatchObject({
      ok: true,
      result: { region: "East", since: null, limit: 5 },
      script: { name: "orders-of-region" },
    });
    for (const args of [
      { region: "East" },
      { region: "East", limit: "5" },
      { region: "East", limit: 5, extra: true },
    ]) {
      const bad = await runSavedScript(scripts, "orders", {
        sources,
        runsDir: null,
        args,
      });
      expect(bad.exit, JSON.stringify(args)).toBe(2);
      expect(bad.envelope.error, JSON.stringify(args)).toMatchObject({
        code: "BAD_ARGS",
        message: expect.stringMatching(/@param/),
      });
    }
    await expect(
      runSavedScript(scripts, "missing", { sources, runsDir: null }),
    ).rejects.toMatchObject({ code: "USAGE" });
    await expect(
      runSavedScript(scripts, "../orders", { sources, runsDir: null }),
    ).rejects.toMatchObject({ code: "USAGE" });
  });

  it("are saved from a run, with a header written from meta, and never replace a file", async () => {
    const runsDir = join(tmp, "runs");
    const script = `export const meta = {
  name: "by-year", description: "Revenue of one year",
  args: { type: "object", required: ["year"], properties: { year: { type: "integer", description: "The year" }, region: { type: "string" } } },
};
export default async function () { return [args.year, args.region ?? null]; }
`;
    const first = await run({
      ...opts(script, fakeAdapter("db", []), { runsDir }),
      args: { year: 2025 },
    });
    const id = first.envelope.run.id;
    const saved = await saveScriptFromRun(scripts, runsDir, "by-year", id);
    expect(saved).toEqual({
      name: "by-year",
      path: join(scripts, "by-year.ts"),
    });
    const text = readFileSync(saved.path, "utf8");
    expect(text).toBe(
      `/**\n * Revenue of one year\n * @param year integer The year\n * @param region? string\n */\n${script}`,
    );
    expect((await readSavedScript(scripts, "by-year")).params).toEqual([
      {
        name: "year",
        type: "integer",
        description: "The year",
        required: true,
      },
      { name: "region", type: "string", description: "", required: false },
    ]);
    expect(
      (
        await runSavedScript(scripts, "by-year", {
          sources,
          runsDir: null,
          args: { year: 2024, region: "East" },
        })
      ).envelope.result,
    ).toEqual([2024, "East"]);
    await expect(
      saveScriptFromRun(scripts, runsDir, "by-year", id),
    ).rejects.toMatchObject({
      code: "USAGE",
      message: expect.stringMatching(/already exists/),
    });
    await expect(
      saveScriptFromRun(scripts, runsDir, "other", "run_ffffffffffff"),
    ).rejects.toMatchObject({ code: "NO_SUCH_RUN" });
    await expect(
      saveScriptFromRun(scripts, runsDir, "other", "x"),
    ).rejects.toMatchObject({ code: "BAD_RUN_ID" });
    await expect(
      saveScriptFromRun(scripts, runsDir, "a/b", id),
    ).rejects.toMatchObject({ code: "USAGE" });
    expect(existsSync(join(scripts, "other.ts"))).toBe(false);
  });

  it("keep their header when a run of one is saved again", async () => {
    const runsDir = join(tmp, "runs-resave");
    const first = await runSavedScript(scripts, "orders", {
      sources,
      runsDir,
      args: { region: "East", limit: 5 },
    });
    expect(first.envelope.ok, JSON.stringify(first.envelope.error)).toBe(true);
    const saved = await saveScriptFromRun(
      scripts,
      runsDir,
      "orders-again",
      first.envelope.run.id,
    );
    expect(readFileSync(saved.path, "utf8")).toBe(SAVED);
    const again = await readSavedScript(scripts, "orders-again");
    expect(again.params).toEqual(
      (await readSavedScript(scripts, "orders")).params,
    );
    expect(again.inputSchema).toMatchObject({ required: ["region", "limit"] });
    expect(
      (
        await runSavedScript(scripts, "orders-again", {
          sources,
          runsDir: null,
        })
      ).envelope.error,
    ).toMatchObject({ code: "BAD_ARGS" });
    rmSync(saved.path);
  });

  it("are listed, saved and run from the command line", () => {
    const nf = (args: string[]) => {
      const env = { ...process.env };
      delete env.NF_CONFIG;
      const r = spawnSync(process.execPath, [cli, ...args, "--compact"], {
        cwd: tmp,
        encoding: "utf8",
        env,
      });
      return {
        status: r.status,
        doc: JSON.parse(r.stdout) as Record<string, unknown>,
      };
    };
    const list = nf(["scripts"]);
    expect(list.status).toBe(0);
    expect(list.doc).toMatchObject({
      dir: scripts,
      scripts: [{ name: "by-year" }, { name: "orders" }],
    });
    // The args are checked before the run signs on, so a refusal needs no database.
    expect(
      nf([
        "run",
        "--script",
        "orders",
        "--args",
        '{"region":"East"}',
        "--no-journal",
      ]),
    ).toMatchObject({
      status: 2,
      doc: { ok: false, error: { code: "BAD_ARGS" } },
    });
    expect(nf(["run", "x.ts", "--script", "orders"])).toMatchObject({
      status: 2,
      doc: {
        error: { code: "USAGE", message: expect.stringMatching(/not both/) },
      },
    });
    expect(nf(["run", "--script", "nope"])).toMatchObject({
      status: 2,
      doc: { error: { code: "USAGE" } },
    });
    expect(nf(["scripts", "save", "x"])).toMatchObject({
      status: 2,
      doc: { error: { code: "USAGE" } },
    });
    const runsDir = join(tmp, "runs");
    const id = readdirSync(runsDir).find((f) => f.startsWith("run_"))!;
    expect(
      nf(["scripts", "save", "copy", "--from-run", id, "--runs-dir", runsDir]),
    ).toMatchObject({
      status: 0,
      doc: { ok: true, name: "copy", path: join(scripts, "copy.ts") },
    });
  });
});
