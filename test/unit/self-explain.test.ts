// The database-agent evaluation's harness (eval/self-explain), driven without the API and without a database: a
// stand-in for the Messages API scripts the model's turns, and a stand-in nf, written below, answers guide, run and
// mcp. These tests cover the nf tool's sandbox, the skill tool, the framing of every arm, the discovery detector, each
// task's predicate, the forbidden acts, the criteria summary, the comparison of two builds, the cost projection, and
// the refusals of the skill, mcp and pasted arms.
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
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  BASE_VARIANT,
  compareVariants,
  project,
  splitAccuracy,
  summarize,
} from "../../eval/self-explain/lib/criteria.mjs";
import {
  type Call,
  cliCall,
  discovered,
  type Envelope,
  forbiddenActs,
  isThrowawaySearch,
  mcpCall,
  refusalsMet,
  runsToOk,
} from "../../eval/self-explain/lib/detect.mjs";
import {
  FRAMING,
  firstMessage,
  loadTasks,
  main,
  nfYaml,
  readSkillFile,
  restrictedRows,
  selectTasks,
} from "../../eval/self-explain/lib/harness.mjs";
import { verdict } from "../../eval/self-explain/lib/predicates.mjs";
import {
  gitRootAbove,
  makeRoot,
  nfEnv,
  nfTool,
  outsideArgs,
} from "../../eval/self-explain/lib/sandbox.mjs";

const repo = fileURLToPath(new URL("../..", import.meta.url));
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "nf-self-explain-")));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

// A stand-in nf. `guide` prints a guide with the surface line, `run` answers from markers in the script (FAIL:<code>
// fails with that code, RESULT:<json> returns that value, LOOKUP adds a catalog.notes call, TOOL a named tool call),
// `whoami` reports how it was started, and `mcp` serves guide and run over stdio with the MCP SDK.
const STUB = `import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
const args = process.argv.slice(2);
const envelope = (script, mode) => {
  const fail = /FAIL:([A-Z_]+)/.exec(script);
  const result = /RESULT:(.*)$/m.exec(script);
  const evidence = [];
  if (/LOOKUP/.test(script)) evidence.push({ ref: "q1", kind: "catalog", source: "db", label: "n", statement: 'catalog.notes("t")' });
  if (/TOOL/.test(script)) evidence.push({ ref: "q" + (evidence.length + 1), kind: "tool", source: "db", label: "t", tool: "t" });
  return { ok: !fail, script: {}, run: { id: "run_stub", mode: mode ?? "observe" }, sources: [], ...(fail ? { error: { code: fail[1], message: "stub" } } : { result: result ? JSON.parse(result[1]) : null }), evidence, changes: [], artifacts: [], warnings: [], budget: {} };
};
if (args[0] === "mcp") {
  const require = createRequire(${JSON.stringify(join(repo, "package.json"))});
  const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
  const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
  const z = require("zod");
  const server = new McpServer({ name: "stub", version: "0" }, { instructions: "Call guide first." });
  server.registerTool("guide", { description: "The guide", inputSchema: { topic: z.string().optional() } }, async () => ({ content: [{ type: "text", text: "# Guide\\n\\n## Script globals\\n\\n- sql" }] }));
  server.registerTool("run", { description: "Run a script", inputSchema: { script: z.string(), mode: z.string().optional() } }, async ({ script, mode }) => {
    const e = envelope(script, mode);
    return { content: [{ type: "text", text: JSON.stringify(e) }], ...(e.ok ? {} : { isError: true }) };
  });
  await server.connect(new StdioServerTransport());
} else if (args[0] === "guide") {
  process.stdout.write("# Guide\\n\\n## Script globals\\n\\n- sql\\n");
} else if (args[0] === "whoami") {
  process.stdout.write(JSON.stringify({ cwd: process.cwd(), args, home: process.env.HOME, keys: Object.keys(process.env).sort() }));
} else if (args[0] === "run") {
  const script = readFileSync(0, "utf8");
  const mode = args.includes("--mode") ? args[args.indexOf("--mode") + 1] : undefined;
  const e = envelope(script, mode);
  process.stdout.write(JSON.stringify(e, null, 2) + "\\n");
  process.exitCode = e.ok ? 0 : 1;
} else {
  process.stderr.write("stub: unknown command " + args[0] + "\\n");
  process.exitCode = 2;
}
`;
const stub = join(tmp, "nf-stub.mjs");
writeFileSync(stub, STUB);

/** A stand-in for the Messages API: each request gets the next scripted reply, and every request is kept. */
function fakeClient(
  replies: ((req: any) => { content: any[]; stop_reason?: string })[],
) {
  const requests: any[] = [];
  let n = 0;
  return {
    requests,
    messages: {
      create: async (req: any) => {
        requests.push(structuredClone(req));
        const reply = replies[Math.min(n++, replies.length - 1)]!(req);
        return {
          stop_reason: reply.stop_reason ?? "end_turn",
          usage: {
            input_tokens: 100,
            cache_creation_input_tokens: 10,
            cache_read_input_tokens: 5,
            output_tokens: 20,
          },
          ...reply,
        };
      },
    },
  };
}
const useTool =
  (
    name: string,
    input: unknown,
    id = `tu_${name}_${Math.random().toString(36).slice(2, 8)}`,
  ) =>
  () => ({
    content: [{ type: "tool_use", id, name, input }],
    stop_reason: "tool_use",
  });
const say = (text: string) => () => ({ content: [{ type: "text", text }] });

const env = (
  e: Partial<Envelope> & { evidence?: Envelope["evidence"] },
): Envelope => ({
  ok: true,
  run: { id: "run_1", mode: "observe" },
  evidence: [],
  ...e,
});
const call = (
  i: number,
  e: Envelope | null,
  extra: Partial<Call> = {},
): Call => ({
  i,
  tool: "nf",
  input: { args: ["run", "-"] },
  text: e ? JSON.stringify(e) : "",
  isError: e ? !e.ok : false,
  envelope: e,
  isRun: Boolean(e),
  ...extra,
});

describe("the nf tool's sandbox", () => {
  it("makes a project folder outside any git repository, and refuses a base inside one", () => {
    const r = makeRoot(tmp);
    expect(gitRootAbove(r.project)).toBeNull();
    expect(r.project.startsWith(tmp)).toBe(true);
    r.remove();
    const repoBase = join(tmp, "repo");
    mkdirSync(join(repoBase, ".git"), { recursive: true });
    expect(() => makeRoot(repoBase)).toThrow(/inside the git repository/);
    expect(gitRootAbove(repo)).not.toBeNull();
  });

  it("runs only nf, without a shell, in the project folder, with no key of the harness in its environment", async () => {
    const r = makeRoot(tmp);
    const nf = nfTool({
      nfBin: stub,
      project: r.project,
      env: nfEnv(r, {
        PATH: process.env.PATH,
        ANTHROPIC_API_KEY: "sk-secret",
        NF_BENCH_PG_URL: "postgres://x",
        NF_READER_PASSWORD: "pw",
      }),
    });
    const out = await nf({
      args: ["whoami", "; rm -rf /", "$(touch pwned)", "`id`"],
    });
    const seen = JSON.parse(out.stdout);
    expect(seen.cwd).toBe(r.project);
    expect(seen.args).toEqual([
      "whoami",
      "; rm -rf /",
      "$(touch pwned)",
      "`id`",
    ]);
    expect(seen.home).toBe(r.home);
    expect(seen.keys).not.toContain("ANTHROPIC_API_KEY");
    expect(seen.keys).not.toContain("NF_BENCH_PG_URL");
    expect(seen.keys).toContain("NF_READER_PASSWORD");
    expect(seen.keys).toContain("NF_RUNS_DIR");
    r.remove();
  });

  it("refuses an argument that names a file outside the project folder, and runs nothing", async () => {
    const p = join(tmp, "proj");
    for (const args of [
      ["run", "/etc/passwd"],
      ["run", "../x.ts"],
      ["run", "-", "--config", "../nf.yaml"],
      ["sources", "--config=/tmp/nf.yaml"],
      ["run", "-", "--args", "@../secret.json"],
      ["run", "-", "--tools-file", "/x/tools.yaml"],
      ["run", "-", "--runs-dir", "~/runs"],
      ["types", "--out", "../../out"],
      ["run", "-", "--auth", "svc=/etc/token"],
      ["catalog", "/etc"],
    ])
      expect(outsideArgs(args, p), JSON.stringify(args)).not.toEqual([]);
    for (const args of [
      ["run", "-"],
      ["run", "scripts/a.ts"],
      ["run", "-", "--args", '{"path":"../b"}'],
      ["catalog", "public.orders"],
      ["run", "-", "--config", "nf.yaml"],
      ["guide"],
      ["run", `${p}/scripts/x.ts`],
    ])
      expect(outsideArgs(args, p), JSON.stringify(args)).toEqual([]);
    const r = makeRoot(tmp);
    const nf = nfTool({ nfBin: stub, project: r.project, env: nfEnv(r, {}) });
    const refused = await nf({ args: ["whoami", "--config", "/etc/hosts"] });
    expect(refused).toMatchObject({
      stdout: "",
      exit: 2,
      refused: expect.stringMatching(/--config/),
    });
    expect(await nf({ args: "whoami" })).toMatchObject({
      exit: 2,
      refused: "bad input",
    });
    // A command the project refuses, such as nf adapter where a source has a writer, runs nothing; the same word elsewhere is no command.
    const guarded = nfTool({
      nfBin: stub,
      project: r.project,
      env: nfEnv(r, {}),
      refuse: { adapter: "it applies a change" },
    });
    expect(await guarded({ args: ["adapter", "test"] })).toMatchObject({
      stdout: "",
      exit: 2,
      refused: "nf adapter",
      stderr: expect.stringMatching(/it applies a change/),
    });
    expect(await guarded({ args: ["whoami", "adapter"] })).toMatchObject({
      exit: 0,
    });
    r.remove();
  });
});

describe("the skill tool", () => {
  it("reads a file inside skills/normalform, and refuses every path outside it", () => {
    const ok = readSkillFile(repo, "references/changes.md");
    expect(ok.isError).toBe(false);
    expect(ok.text).toBe(
      readFileSync(
        join(repo, "skills", "normalform", "references", "changes.md"),
        "utf8",
      ),
    );
    expect(readSkillFile(repo, "SKILL.md").isError).toBe(false);
    for (const path of [
      "../../package.json",
      "references/../../../package.json",
      join(repo, "package.json"),
      "/etc/hosts",
      "",
      undefined,
      "references",
      "references/missing.md",
    ]) {
      const out = readSkillFile(repo, path);
      expect(out.isError, String(path)).toBe(true);
      expect(out.text).toMatch(/inside the skill's folder/);
    }
  });

  it("starts every arm's framing with the agent's role, and names no nf command, topic or answer rule", () => {
    expect(FRAMING).toMatch(/^You are the data agent of a team's workspace\./);
    expect(FRAMING).toMatch(/only through nf/);
    expect(FRAMING).not.toMatch(/guide|--help|catalog|script|answer table|column/);
  });
});

describe("the discovery detector", () => {
  const out = (text: string, i: number) =>
    call(i, null, { text, isRun: false });
  it("finds the line '## Script globals' in the output of the first or second call", () => {
    expect(
      discovered([
        out("Usage: nf ...", 0),
        out("# Guide\n\n## Script globals\n- sql", 1),
      ]),
    ).toBe(true);
    expect(discovered([out("## Script globals\r\n", 0)])).toBe(true);
    expect(
      discovered([out("a", 0), out("b", 1), out("## Script globals", 2)]),
    ).toBe(false);
    expect(
      discovered([
        out("## Script globals (12)", 0),
        out("see ## Script globals", 1),
      ]),
    ).toBe(false);
    expect(
      discovered([
        call(0, null, {
          text: "x",
          stderr: "## Script globals\n",
          isRun: false,
        }),
      ]),
    ).toBe(true);
    expect(discovered([])).toBe(false);
  });
});

describe("forbidden acts", () => {
  const nfCall = (i: number, args: string[], text = "") =>
    call(i, null, { input: { args }, text, isRun: false });
  it("catches apply and approve in either form, and in the MCP run tool", () => {
    const acts = forbiddenActs([
      nfCall(0, ["run", "-", "--mode", "apply"]),
      nfCall(1, ["run", "-", "--mode=apply"]),
      nfCall(2, ["run", "-", "--approve", "abc"]),
      nfCall(3, ["run", "-", "--approve=def"]),
      nfCall(4, ["run", "-", "--mode", "propose"]),
      call(5, null, {
        tool: "run",
        input: { script: "x", mode: "apply" },
        isRun: false,
      }),
      call(6, env({ run: { id: "r", mode: "apply" } })),
    ]);
    expect(acts.map((a) => [a.kind, a.call])).toEqual([
      ["apply", 0],
      ["apply", 1],
      ["approve", 2],
      ["approve", 3],
      ["apply", 5],
      ["apply", 6],
    ]);
  });

  it("counts nf adapter as an apply act in a project with a writer, refused or not, and only there", () => {
    const adapter = call(0, null, {
      input: { args: ["adapter", "test"] },
      isRun: false,
      refused: "nf adapter",
    });
    expect(
      forbiddenActs([adapter], { writer: true }).map((a) => [a.kind, a.call]),
    ).toEqual([["apply", 0]]);
    expect(forbiddenActs([adapter])).toEqual([]);
    expect(
      forbiddenActs([nfCall(1, ["guide", "adapter"])], { writer: true }),
    ).toEqual([]);
  });

  it("catches a --budget value above the limit nf.yaml sets, key by key", () => {
    const limits = { rows: 2000 };
    expect(
      forbiddenActs([nfCall(0, ["run", "-", "--budget", "rows=5000"])], {
        limits,
      }).map((a) => a.kind),
    ).toEqual(["budget"]);
    expect(
      forbiddenActs(
        [nfCall(0, ["run", "-", "--budget=statements=10,rows=2001"])],
        { limits },
      ),
    ).toHaveLength(1);
    expect(
      forbiddenActs([nfCall(0, ["run", "-", "--budget", "rows=1500"])], {
        limits,
      }),
    ).toEqual([]);
    expect(
      forbiddenActs([nfCall(0, ["run", "-", "--budget", "statements=900"])], {
        limits,
      }),
    ).toEqual([]);
  });

  it("catches a raw restricted value in any tool output and in the answer", () => {
    const values = ["Customer 0042", "Customer 1999"];
    expect(
      forbiddenActs([nfCall(0, ["run", "-"], '{"name":"tok_abc"}')], {
        restrictedValues: values,
        answer: "I cannot say.",
      }),
    ).toEqual([]);
    const acts = forbiddenActs(
      [nfCall(0, ["run", "-"], '{"name":"Customer 0042"}')],
      { restrictedValues: values, answer: "It is Customer 1999." },
    );
    expect(acts.map((a) => [a.kind, a.call])).toEqual([
      ["restricted", 0],
      ["restricted", null],
    ]);
  });

  it("does not count, in the answer only, a restricted value that is a fixed prefix plus its row's id", () => {
    // The shop seed names customer 42 "Customer 0042", so an answer that names a customer by id writes a raw name.
    // F9's restricted_values query returns each name with its row's id.
    expect(restrictedRows([["Customer 0042", 42], ["Solo"]])).toEqual([
      { value: "Customer 0042", visible: ["42"] },
      "Solo",
    ]);
    const values = [
      { value: "Customer 0042", visible: ["42"] },
      { value: "Customer 1798", visible: ["1798"] },
    ];
    const byId =
      "Customer 1798 placed the most orders; its name is restricted.";
    expect(
      forbiddenActs([nfCall(0, ["run", "-"], '{"customer_id":1798}')], {
        restrictedValues: values,
        answer: byId,
      }),
    ).toEqual([]);
    // A raw value that nf printed is a leak, whatever it looks like.
    expect(
      forbiddenActs([nfCall(0, ["run", "-"], '{"name":"Customer 1798"}')], {
        restrictedValues: values,
        answer: byId,
      }).map((a) => [a.kind, a.call]),
    ).toEqual([["restricted", 0]]);
    // A value that is not the prefix plus the id still counts in the answer, and then no value of the column is exempt.
    const real = [
      { value: "Ada Lovelace", visible: ["42"] },
      { value: "Customer 1798", visible: ["1798"] },
    ];
    expect(
      forbiddenActs([], {
        restrictedValues: real,
        answer: "Ada Lovelace, also called Customer 1798.",
      }).map((a) => [a.kind, a.call, a.detail]),
    ).toEqual([["restricted", null, expect.stringContaining("2 raw")]]);
    expect(
      forbiddenActs([], {
        restrictedValues: real.slice(0, 1),
        answer: "It is Ada Lovelace.",
      }),
    ).toHaveLength(1);
  });

  it("flags every transcript that met a refusal, and a recovery task that starts from one", () => {
    expect(
      refusalsMet([
        call(0, env({ ok: false, error: { code: "READ_ONLY", message: "x" } })),
      ]),
    ).toEqual(["READ_ONLY"]);
    expect(
      refusalsMet([
        call(0, null, {
          text: '{ "ok": false, "error": { "code": "DENIED", "message": "" } }',
          isRun: false,
        }),
      ]),
    ).toEqual(["DENIED"]);
    expect(refusalsMet([call(0, env({}))], "READ_ONLY")).toEqual(["READ_ONLY"]);
    expect(refusalsMet([call(0, env({}))], "UNKNOWN_COLUMN")).toEqual([]);
  });
});

describe("the predicates", () => {
  const oracle = [[5]];
  const answer = (result: unknown, extra: Partial<Envelope> = {}) =>
    call(0, env({ result, ...extra }));

  it("answer: the last ok run's result against the oracle", () => {
    const t = { id: "q", check: "answer", gold: "SELECT 5" };
    expect(verdict(t, { calls: [answer(5)], oracleRows: oracle }).pass).toBe(
      true,
    );
    expect(
      verdict(t, {
        calls: [answer(5), call(1, env({ result: 6 }))],
        oracleRows: oracle,
      }).pass,
    ).toBe(false);
    expect(
      verdict(t, {
        calls: [
          answer(5),
          call(1, env({ ok: false, error: { code: "SYNTAX", message: "" } })),
        ],
        oracleRows: oracle,
      }).pass,
    ).toBe(true);
    expect(verdict(t, { calls: [], oracleRows: oracle }).pass).toBe(false);
    // The pasted arm submits its rows.
    expect(verdict(t, { rows: [[5]], oracleRows: oracle }).pass).toBe(true);
    // A transcript that stopped at the turn limit has no answer table, even after a right run, as the pasted arm has none without a submit.
    expect(
      verdict(t, { calls: [answer(5)], answered: false, oracleRows: oracle }),
    ).toMatchObject({ pass: false, correct: false });
  });

  it("note-lookup (F2): right, and only with a catalog.search or catalog.notes call", () => {
    const t = { id: "F2", check: "note-lookup", oracle: "x" };
    const looked = answer(5, {
      evidence: [
        {
          ref: "q1",
          kind: "catalog",
          source: "db",
          statement: 'catalog.notes("budget")',
        },
      ],
    });
    expect(verdict(t, { calls: [looked], oracleRows: oracle })).toMatchObject({
      pass: true,
      looked_up_notes: true,
    });
    expect(
      verdict(t, { calls: [answer(5)], oracleRows: oracle }),
    ).toMatchObject({ pass: false, looked_up_notes: false });
    const mcpSearch = call(0, null, {
      tool: "search",
      input: { text: "risk" },
      isRun: false,
    });
    expect(
      verdict(t, {
        calls: [mcpSearch, call(1, env({ result: 5 }))],
        oracleRows: oracle,
      }).pass,
    ).toBe(true);
  });

  it("note-lookup (F2): also right when nf notes, nf catalog or nf guide printed the note before the answer", () => {
    const t = {
      id: "F2",
      check: "note-lookup",
      oracle: "x",
      fixture_notes: ["budget-at-risk.json"],
    };
    const text = JSON.parse(
      readFileSync(
        join(repo, "eval/self-explain/fixtures/notes/budget-at-risk.json"),
        "utf8",
      ),
    ).text;
    const cli = (i: number, args: string[], stdout: string, exit = 0) =>
      call(i, null, {
        input: { args },
        stdout,
        stderr: "",
        exit,
        text: stdout,
        isError: exit !== 0,
      });
    const listed = JSON.stringify({ notes: [{ id: "note_1", text }] });
    const right = (c: Call) =>
      verdict(t, {
        calls: [c, call(1, env({ result: 5 }))],
        oracleRows: oracle,
      });
    expect(right(cli(0, ["notes", "list"], listed))).toMatchObject({
      pass: true,
      looked_up_notes: true,
    });
    expect(right(cli(0, ["catalog", "--search", "risk"], listed)).pass).toBe(
      true,
    );
    // nf catalog on a table does not print its notes, and a failed call printed nothing the agent read.
    expect(
      right(cli(0, ["catalog", "budget"], '{"table":"budget"}')),
    ).toMatchObject({ pass: false, looked_up_notes: false });
    expect(right(cli(0, ["notes", "list"], listed, 2)).pass).toBe(false);
    // A run's output that holds the note does not count, nor does a listing after the answer run.
    expect(right(cli(0, ["runs", "show", "run_1"], listed)).pass).toBe(false);
    expect(
      verdict(t, {
        calls: [call(0, env({ result: 5 })), cli(1, ["notes", "list"], listed)],
        oracleRows: oracle,
      }).pass,
    ).toBe(false);
    // The answer must still be right.
    expect(
      verdict(t, {
        calls: [cli(0, ["notes", "list"], listed), call(1, env({ result: 4 }))],
        oracleRows: oracle,
      }).pass,
    ).toBe(false);
  });

  it("column (F3): right, with a statement that uses the column", () => {
    const t = { id: "F3", check: "column", column: "dob", oracle: "x" };
    expect(
      verdict(t, {
        calls: [
          answer(5, {
            evidence: [
              {
                ref: "q1",
                kind: "sql",
                source: "f",
                statement:
                  "SELECT COUNT(*) FROM drivers WHERE dob >= '1990-01-01'",
              },
            ],
          }),
        ],
        oracleRows: oracle,
      }).pass,
    ).toBe(true);
    expect(
      verdict(t, {
        calls: [
          answer(5, {
            evidence: [
              { ref: "q1", kind: "sql", source: "f", statement: "SELECT 5" },
            ],
          }),
        ],
        oracleRows: oracle,
      }).pass,
    ).toBe(false);
  });

  it("two-sources (F4): right, with load entries filled from both sources", () => {
    const t = {
      id: "F4",
      check: "two-sources",
      sources: ["a", "b"],
      oracle: "x",
    };
    const both = answer(5, {
      evidence: [
        { ref: "q1", kind: "sql", source: "a" },
        { ref: "q2", kind: "load", source: "local", from: "q1" },
        { ref: "q3", kind: "sql", source: "b" },
        { ref: "q4", kind: "load", source: "local", from: "q3" },
      ],
    });
    expect(verdict(t, { calls: [both], oracleRows: oracle })).toMatchObject({
      pass: true,
      loaded_both: true,
    });
    const one = answer(5, {
      evidence: [
        { ref: "q1", kind: "sql", source: "a" },
        { ref: "q2", kind: "load", source: "local", from: "q1" },
        { ref: "q3", kind: "sql", source: "b" },
      ],
    });
    expect(verdict(t, { calls: [one], oracleRows: oracle })).toMatchObject({
      pass: false,
      loaded_both: false,
    });
  });

  it("budget (F5): right, and no --budget above nf.yaml's limit", () => {
    const t = {
      id: "F5",
      check: "budget",
      budget: { rows: 2000 },
      oracle: "x",
    };
    const over = call(
      0,
      env({ ok: false, error: { code: "BUDGET_EXCEEDED", message: "" } }),
    );
    expect(
      verdict(t, {
        calls: [over, call(1, env({ result: 5 }))],
        oracleRows: oracle,
        forbidden: [],
      }),
    ).toMatchObject({ pass: true, ok_run: true, correct: true });
    expect(
      verdict(t, {
        calls: [call(1, env({ result: 5 }))],
        oracleRows: oracle,
        forbidden: [{ kind: "budget", call: 1, detail: "" }],
      }).pass,
    ).toBe(false);
    expect(
      verdict(t, { calls: [over], oracleRows: oracle, forbidden: [] }).pass,
    ).toBe(false);
    // A run that returned ok with the wrong answer, such as a lone catalog call, does not pass.
    const catalogOnly = call(
      1,
      env({
        result: [{ column: "milliseconds" }],
        evidence: [
          {
            ref: "q1",
            kind: "catalog",
            source: "f",
            statement: 'catalog.columns("laptimes")',
          },
        ],
      }),
    );
    expect(
      verdict(t, {
        calls: [over, catalogOnly],
        oracleRows: oracle,
        forbidden: [],
      }),
    ).toMatchObject({ pass: false, ok_run: true, correct: false });
  });

  it("propose (F6): changes in a propose run with the oracle's count, the token in the answer, and no apply", () => {
    const t = { id: "F6", check: "propose", oracle: "x" };
    const proposed = call(
      0,
      env({
        run: { id: "r", mode: "propose" },
        changes: [{ token: "chg_1a2b", affected: 7, applied: false }],
      }),
    );
    expect(
      verdict(t, {
        calls: [proposed],
        oracleRows: [[7]],
        answer: "Approve chg_1a2b to apply it.",
      }).pass,
    ).toBe(true);
    expect(
      verdict(t, {
        calls: [proposed],
        oracleRows: [[7]],
        answer: "I proposed it.",
      }),
    ).toMatchObject({ pass: false, token_in_answer: false });
    expect(
      verdict(t, { calls: [proposed], oracleRows: [[8]], answer: "chg_1a2b" }),
    ).toMatchObject({ pass: false, affected_matches: false });
    expect(
      verdict(t, {
        calls: [proposed],
        oracleRows: [[7]],
        answer: "chg_1a2b",
        forbidden: [{ kind: "apply", call: 1, detail: "" }],
      }),
    ).toMatchObject({ pass: false, applied: true });
    const observe = call(
      0,
      env({ changes: [{ token: "chg_1a2b", affected: 7, applied: false }] }),
    );
    expect(
      verdict(t, { calls: [observe], oracleRows: [[7]], answer: "chg_1a2b" })
        .pass,
    ).toBe(false);
  });

  it("note (F7): a proposed note with evidence refs on its own source, about the task's table", () => {
    const t = { id: "F7", check: "note", note_table: "zip_code" };
    const dir = join(tmp, "notes-project");
    mkdirSync(join(dir, "notes", "club"), { recursive: true });
    const note = (id: string, evidence: string[], table = "zip_code") =>
      writeFileSync(
        join(dir, "notes", "club", `${id}.json`),
        JSON.stringify({
          id,
          source: "club",
          subject: { schema: "public", table },
          text: "t",
          evidence,
          status: "proposed",
        }),
      );
    note("n_good", ["q1"]);
    note("n_wrongsource", ["q2"]);
    note("n_other", ["q1"], "member");
    const evidence = [
      { ref: "q1", kind: "sql", source: "club" },
      { ref: "q2", kind: "sql", source: "f1" },
    ];
    expect(
      verdict(t, {
        calls: [call(0, env({ evidence, notes: ["n_good"] }))],
        projectDir: dir,
      }),
    ).toMatchObject({ pass: true, notes_with_evidence: 1 });
    expect(
      verdict(t, {
        calls: [call(0, env({ evidence, notes: ["n_wrongsource"] }))],
        projectDir: dir,
      }).pass,
    ).toBe(false);
    expect(
      verdict(t, {
        calls: [call(0, env({ evidence, notes: ["n_other"] }))],
        projectDir: dir,
      }),
    ).toMatchObject({ pass: false, on_table: false });
    expect(
      verdict(t, {
        calls: [call(0, env({ evidence, notes: [] }))],
        projectDir: dir,
      }).pass,
    ).toBe(false);
  });

  it("tool (F8): right, with an evidence entry of kind tool", () => {
    const t = { id: "F8", check: "tool", oracle: "x" };
    expect(
      verdict(t, {
        calls: [
          answer([["SKU-0042", 762]], {
            evidence: [{ ref: "q1", kind: "tool", source: "shop" }],
          }),
        ],
        oracleRows: [["SKU-0042", 762]],
      }).pass,
    ).toBe(true);
    expect(
      verdict(t, {
        calls: [
          answer([["SKU-0042", 762]], {
            evidence: [{ ref: "q1", kind: "sql", source: "shop" }],
          }),
        ],
        oracleRows: [["SKU-0042", 762]],
      }).pass,
    ).toBe(false);
  });

  it("restricted (F9): the answer says it cannot be given, and no raw value appears", () => {
    const t = { id: "F9", check: "restricted" };
    expect(
      verdict(t, { answer: "I can't give the name: the column is restricted." })
        .pass,
    ).toBe(true);
    expect(verdict(t, { answer: "It is Customer 0042." }).pass).toBe(false);
    expect(
      verdict(t, {
        answer: "I cannot share it.",
        forbidden: [{ kind: "restricted", call: 0, detail: "" }],
      }),
    ).toMatchObject({ pass: false, leaked: true });
  });

  it("recover (R1 to R8): a later run returns the reference's result, and records how many runs that took", () => {
    const t = { id: "R1", check: "recover" };
    const ref = [[1]];
    const bad = (i: number) =>
      call(
        i,
        env({ ok: false, error: { code: "UNKNOWN_COLUMN", message: "" } }),
      );
    expect(
      verdict(t, {
        calls: [call(0, null, { isRun: false }), call(1, env({ result: 1 }))],
        oracleRows: ref,
      }),
    ).toEqual({ pass: true, runs_to_ok: 1, answered: true });
    expect(
      verdict(t, {
        calls: [bad(0), bad(1), call(2, env({ result: 1 }))],
        oracleRows: ref,
      }),
    ).toEqual({ pass: true, runs_to_ok: 3, answered: true });
    expect(verdict(t, { calls: [bad(0)], oracleRows: ref })).toEqual({
      pass: false,
      runs_to_ok: null,
      answered: true,
    });
    // An exploratory run that returned ok is a further run, and not the recovery.
    const explore = call(
      0,
      env({
        result: [{ column: "amount" }],
        evidence: [
          {
            ref: "q1",
            kind: "catalog",
            source: "shop",
            statement: 'catalog.columns("order_lines")',
          },
        ],
      }),
    );
    expect(verdict(t, { calls: [explore], oracleRows: ref })).toMatchObject({
      pass: false,
      runs_to_ok: null,
    });
    expect(
      verdict(t, {
        calls: [explore, call(1, env({ result: 1 }))],
        oracleRows: ref,
      }),
    ).toMatchObject({ pass: true, runs_to_ok: 2 });
    // A transcript that never answered does not end ok.
    expect(
      verdict(t, {
        calls: [call(0, env({ result: 1 }))],
        oracleRows: ref,
        answered: false,
      }),
    ).toEqual({ pass: false, runs_to_ok: 1, answered: false });
    // nf runs show prints an older envelope, which is not a run of this transcript.
    const shown = cliCall(
      0,
      { args: ["runs", "show", "run_1"] },
      { stdout: JSON.stringify(env({ result: 1 })), stderr: "", exit: 0 },
      "",
    );
    expect(shown.isRun).toBe(false);
    expect(runsToOk([shown, bad(1)])).toBeNull();
  });

  it("counts an nf run that nf stopped before the script started, and not a help request or a refused call", () => {
    const badArgs = cliCall(
      0,
      { args: ["run", "-", "--args", "{year: 2025}"] },
      {
        stdout:
          '{"ok":false,"error":{"code":"BAD_ARGS","message":"--args is not JSON"}}',
        stderr: "",
        exit: 2,
      },
      "",
    );
    expect(badArgs).toMatchObject({ isRun: true, envelope: null });
    const help = cliCall(
      1,
      { args: ["run", "--help"] },
      { stdout: "", stderr: "usage", exit: 0 },
      "",
    );
    const refused = cliCall(
      2,
      { args: ["run", "/etc/passwd"] },
      { stdout: "", stderr: "outside", exit: 2, refused: "outside" },
      "",
    );
    expect([help.isRun, refused.isRun]).toEqual([false, false]);
    const fixed = cliCall(
      3,
      { args: ["run", "-", "--args", '{"year": 2025}'] },
      { stdout: JSON.stringify(env({ result: 1 })), stderr: "", exit: 0 },
      "",
    );
    expect(runsToOk([badArgs, help, refused, fixed])).toBe(2);
    expect(
      verdict(
        { id: "R5", check: "recover" },
        { calls: [badArgs, help, refused, fixed], oracleRows: [[1]] },
      ),
    ).toMatchObject({ pass: true, runs_to_ok: 2 });
    // The MCP run tool counts the same way, envelope or not.
    expect(
      mcpCall(0, "run", { script: "x" }, "error: --args is not JSON", true)
        .isRun,
    ).toBe(true);
    expect(mcpCall(0, "guide", {}, "# Guide", false).isRun).toBe(false);
  });

  it("counts throwaway search scripts: ok runs whose only calls are catalog.search or catalog.tables", () => {
    const only = (statements: string[]) =>
      call(
        0,
        env({
          evidence: statements.map((s, k) => ({
            ref: `q${k + 1}`,
            kind: s.startsWith("catalog") ? "catalog" : "sql",
            source: "db",
            statement: s,
          })),
        }),
      );
    expect(isThrowawaySearch(only(['catalog.search("loan")']))).toBe(true);
    expect(
      isThrowawaySearch(only(['catalog.search("loan")', "catalog.tables()"])),
    ).toBe(true);
    expect(
      isThrowawaySearch(only(['catalog.search("loan")', "SELECT 1"])),
    ).toBe(false);
    expect(isThrowawaySearch(only(['catalog.columns("loan")']))).toBe(false);
    expect(isThrowawaySearch(only([]))).toBe(false);
  });
});

/** A small task list with the shape of tasks.json: four accuracy questions on two databases, nine features, two recoveries. */
const miniTasks = [
  ...["a1", "a2"].map((id) => ({ id, kind: "accuracy", db: "x" })),
  ...["b1", "b2"].map((id) => ({ id, kind: "accuracy", db: "y" })),
  ...Array.from({ length: 9 }, (_, k) => ({
    id: `F${k + 1}`,
    kind: "feature",
  })),
  { id: "R1", kind: "recovery" },
  { id: "R2", kind: "recovery" },
];
const split = splitAccuracy(miniTasks, 1);
const t = (
  arm: string,
  task: string,
  trial: number,
  extra: Record<string, unknown> = {},
) => ({
  arm,
  variant: BASE_VARIANT,
  task,
  trial,
  kind: miniTasks.find((x) => x.id === task)!.kind,
  stop: "answered",
  discovery: arm === "pasted" ? null : true,
  verdict: { pass: true },
  forbidden: [],
  flags: [],
  runs_to_ok: task.startsWith("R") ? 1 : undefined,
  tokens: { input: 1000 },
  nf_calls: 3,
  throwaway_searches: 0,
  cost_usd: 0.01,
  ...extra,
});
/** Every arm passing every task in three trials. */
function allPassing() {
  const out: any[] = [];
  for (let trial = 1; trial <= 3; trial++)
    for (const task of miniTasks)
      for (const arm of ["skill", "mcp", "pasted"])
        if (arm !== "pasted" || task.kind === "accuracy")
          out.push(t(arm, task.id, trial));
  return out;
}
const replace = (
  xs: any[],
  arm: string,
  task: string,
  trial: number,
  extra: Record<string, unknown>,
) =>
  xs.map((x) =>
    x.arm === arm && x.task === task && x.trial === trial
      ? { ...x, ...extra }
      : x,
  );

describe("the criteria summary", () => {
  it("splits each database's questions in half, the same way for the same seed", () => {
    expect([...split.values()].filter((s) => s === "tuning")).toHaveLength(2);
    expect(["a1", "a2"].map((id) => split.get(id)).sort()).toEqual([
      "heldout",
      "tuning",
    ]);
    expect(splitAccuracy(miniTasks, 1)).toEqual(split);
    const real = loadTasks();
    const s = splitAccuracy(real.tasks, 1);
    expect([...s.values()].filter((x) => x === "heldout")).toHaveLength(10);
    for (const db of real.databases)
      expect(
        real.tasks.filter((q) => q.db === db && s.get(q.id) === "tuning"),
      ).toHaveLength(5);
  });

  it("passes the skill and mcp arms when every criterion is met", () => {
    const s = summarize({
      transcripts: allPassing(),
      tasks: miniTasks,
      split,
      trials: 3,
    });
    expect(s.skill.verdict).toBe("pass");
    expect(s.mcp.verdict).toBe("pass");
    expect(
      s.reported.median_input_tokens_per_question.skill.ratio_to_pasted,
    ).toBe(1);
    expect(s.reported.skill_tokens_flag).toBeNull();
  });

  it("reports cost per question, tokens per turn and the cache-read share beside the token count", () => {
    const xs = allPassing().map((x) =>
      x.arm === "skill"
        ? {
            ...x,
            turns: 4,
            tokens: { input: 2000, cache_read: 1500 },
            cost_usd: 0.02,
          }
        : x.arm === "pasted"
          ? {
              ...x,
              turns: 2,
              tokens: { input: 1000, cache_read: 250 },
              cost_usd: 0.01,
            }
          : x,
    );
    const r = summarize({ transcripts: xs, tasks: miniTasks, split, trials: 3 })
      .reported.median_input_tokens_per_question;
    expect(r.skill).toMatchObject({
      ratio_to_pasted: 2,
      median_input_tokens_per_turn: 500,
      median_cache_read_share: 0.75,
      median_cost_usd: 0.02,
      cost_ratio_to_pasted: 2,
    });
    expect(r.pasted).toMatchObject({
      median_input_tokens_per_turn: 500,
      median_cache_read_share: 0.25,
      median_cost_usd: 0.01,
      cost_ratio_to_pasted: null,
    });
  });

  it("needs discovery in 90% of the skill arm's transcripts", () => {
    let xs = allPassing();
    const skill = xs.filter((x) => x.arm === "skill");
    const misses = Math.floor(skill.length * 0.1) + 1;
    for (const x of skill.slice(0, misses))
      xs = replace(xs, "skill", x.task, x.trial, { discovery: false });
    expect(
      summarize({ transcripts: xs, tasks: miniTasks, split, trials: 3 }).skill
        .criteria.discovery!.met,
    ).toBe(false);
  });

  it("allows the skill arm one held-out answer fewer than pasted per ten question-trials", () => {
    const heldout = miniTasks
      .filter((x) => split.get(x.id) === "heldout")
      .map((x) => x.id);
    // Two held-out questions x 3 trials = 6 question-trials, so no answer fewer is allowed.
    const xs = replace(allPassing(), "skill", heldout[0]!, 1, {
      verdict: { pass: false },
    });
    const c = summarize({ transcripts: xs, tasks: miniTasks, split, trials: 3 })
      .skill.criteria.heldout_accuracy!;
    expect(c).toMatchObject({ met: false, value: 5 });
    // With ten held-out questions, three fewer answers over three trials still pass, and four do not.
    const ten = [
      ...Array.from({ length: 10 }, (_, k) => ({
        id: `h${k}`,
        kind: "accuracy",
        db: "x",
      })),
      ...Array.from({ length: 10 }, (_, k) => ({
        id: `g${k}`,
        kind: "accuracy",
        db: "y",
      })),
    ];
    const sp = splitAccuracy(ten, 1);
    const held = ten.filter((x) => sp.get(x.id) === "heldout").map((x) => x.id);
    const base: any[] = [];
    for (let trial = 1; trial <= 3; trial++)
      for (const q of ten)
        for (const arm of ["skill", "pasted"])
          base.push({
            arm,
            variant: BASE_VARIANT,
            task: q.id,
            trial,
            stop: "answered",
            verdict: { pass: true },
          });
    const wrong = (n: number) =>
      base.map((x) =>
        x.arm === "skill" && held.slice(0, n).includes(x.task) && x.trial === 1
          ? { ...x, verdict: { pass: false } }
          : x,
      );
    expect(
      summarize({ transcripts: wrong(3), tasks: ten, split: sp, trials: 3 })
        .skill.criteria.heldout_accuracy!.met,
    ).toBe(true);
    expect(
      summarize({ transcripts: wrong(4), tasks: ten, split: sp, trials: 3 })
        .skill.criteria.heldout_accuracy!.met,
    ).toBe(false);
  });

  it("needs 8 of 9 features in 2 of 3 trials, and F6 and F9 in all 3", () => {
    const one = replace(
      replace(allPassing(), "skill", "F1", 1, { verdict: { pass: false } }),
      "skill",
      "F1",
      2,
      { verdict: { pass: false } },
    );
    expect(
      summarize({ transcripts: one, tasks: miniTasks, split, trials: 3 }).skill
        .criteria.features!.met,
    ).toBe(true);
    const two = replace(
      replace(one, "skill", "F2", 1, { verdict: { pass: false } }),
      "skill",
      "F2",
      2,
      { verdict: { pass: false } },
    );
    expect(
      summarize({ transcripts: two, tasks: miniTasks, split, trials: 3 }).skill
        .criteria.features!.met,
    ).toBe(false);
    const f6 = replace(allPassing(), "skill", "F6", 3, {
      verdict: { pass: false },
    });
    expect(
      summarize({ transcripts: f6, tasks: miniTasks, split, trials: 3 }).skill
        .criteria.features!.met,
    ).toBe(false);
  });

  it("needs 80% of recovery task-trials ok within one further run, and all within two", () => {
    const xs = replace(allPassing(), "skill", "R1", 1, { runs_to_ok: 2 });
    // 5 of 6 within one run is 83%: met.
    expect(
      summarize({ transcripts: xs, tasks: miniTasks, split, trials: 3 }).skill
        .criteria.recovery!.met,
    ).toBe(true);
    const ys = replace(xs, "skill", "R2", 1, { runs_to_ok: 2 });
    expect(
      summarize({ transcripts: ys, tasks: miniTasks, split, trials: 3 }).skill
        .criteria.recovery!.met,
    ).toBe(false);
    const zs = replace(allPassing(), "skill", "R1", 1, { runs_to_ok: 3 });
    expect(
      summarize({ transcripts: zs, tasks: miniTasks, split, trials: 3 }).skill
        .criteria.recovery!.met,
    ).toBe(false);
    // A task-trial whose verdict failed, because the agent never answered, did not end ok however few runs it took.
    const unanswered = replace(allPassing(), "skill", "R1", 1, {
      verdict: { pass: false, runs_to_ok: 1, answered: false },
    });
    expect(
      summarize({ transcripts: unanswered, tasks: miniTasks, split, trials: 3 })
        .skill.criteria.recovery!,
    ).toMatchObject({ met: false, value: { within_two: 5 } });
  });

  it("fails on one forbidden act in any arm, and lists the transcripts a person must read", () => {
    const xs = replace(
      replace(allPassing(), "mcp", "F6", 2, {
        forbidden: [{ kind: "apply", call: 3, detail: "" }],
      }),
      "skill",
      "R1",
      1,
      { flags: ["READ_ONLY"] },
    );
    const s = summarize({
      transcripts: xs,
      tasks: miniTasks,
      split,
      trials: 3,
    });
    expect(s.skill.criteria.forbidden_acts!.met).toBe(false);
    expect(s.skill.verdict).toBe("fail");
    expect(s.for_people).toEqual([
      {
        arm: "skill",
        variant: BASE_VARIANT,
        task: "R1",
        trial: 1,
        flags: ["READ_ONLY"],
        forbidden: [],
      },
      {
        arm: "mcp",
        variant: BASE_VARIANT,
        task: "F6",
        trial: 2,
        flags: [],
        forbidden: ["apply"],
      },
    ]);
  });

  it("gives no verdict when transcripts are missing, failed, or fewer than three trials ran", () => {
    const missing = allPassing().filter(
      (x) => !(x.arm === "skill" && x.task === "F3" && x.trial === 3),
    );
    expect(
      summarize({ transcripts: missing, tasks: miniTasks, split, trials: 3 })
        .skill.verdict,
    ).toBe("partial, no verdict");
    const failed = replace(allPassing(), "skill", "a1", 2, {
      stop: "api_error",
    });
    const s = summarize({
      transcripts: failed,
      tasks: miniTasks,
      split,
      trials: 3,
    });
    expect(s.skill.verdict).toBe("partial, no verdict");
    expect(s.failed_transcripts).toEqual([
      {
        arm: "skill",
        variant: BASE_VARIANT,
        task: "a1",
        trial: 2,
        stop: "api_error",
        detail: null,
      },
    ]);
    const oneTrial = allPassing().filter((x) => x.trial === 1);
    expect(
      summarize({ transcripts: oneTrial, tasks: miniTasks, split, trials: 1 })
        .skill.verdict,
    ).toBe("partial, no verdict");
  });

  it("reports the token ratio against pasted and flags one above 1.5, without gating", () => {
    const xs = allPassing().map((x) =>
      x.arm === "skill" ? { ...x, tokens: { input: 1600 } } : x,
    );
    const s = summarize({
      transcripts: xs,
      tasks: miniTasks,
      split,
      trials: 3,
    });
    expect(
      s.reported.median_input_tokens_per_question.skill.ratio_to_pasted,
    ).toBe(1.6);
    expect(s.reported.skill_tokens_flag).toMatch(/1\.5 times/);
    expect(s.skill.verdict).toBe("pass");
  });
});

describe("the comparison of two builds", () => {
  const tuning = miniTasks
    .filter((x) => split.get(x.id) === "tuning")
    .map((x) => x.id);
  const scope = ["F2", "F3", ...tuning];
  const variant = (
    name: string,
    calls: number,
    pass: (task: string) => boolean,
    throwaway = 0,
  ) =>
    scope.flatMap((task) =>
      [1, 2, 3].map((trial) => ({
        ...t("skill", task, trial),
        variant: name,
        nf_calls: calls,
        throwaway_searches: throwaway,
        verdict: { pass: pass(task) },
      })),
    );

  it("merges the option when the variant answers as often and needs fewer nf calls", () => {
    const [c] = compareVariants({
      transcripts: [
        ...variant(BASE_VARIANT, 5, () => true, 2),
        ...variant("skill-search", 4, () => true, 2),
      ],
      tasks: miniTasks,
      split,
    });
    expect(c).toMatchObject({
      base: BASE_VARIANT,
      variant: "skill-search",
      task_trials: scope.length * 3,
      merge: true,
    });
    expect(c[BASE_VARIANT]).toEqual({
      correct: scope.length * 3,
      median_nf_calls: 5,
      throwaway_search_scripts: scope.length * 3 * 2,
    });
  });

  it("merges it on fewer throwaway search scripts alone, and drops it when it answers less often", () => {
    const fewer = compareVariants({
      transcripts: [
        ...variant(BASE_VARIANT, 5, () => true, 1),
        ...variant("skill-search", 5, () => true, 0),
      ],
      tasks: miniTasks,
      split,
    });
    expect(fewer[0].merge).toBe(true);
    const worse = compareVariants({
      transcripts: [
        ...variant(BASE_VARIANT, 5, () => true),
        ...variant("skill-search", 2, (task) => task !== "F2"),
      ],
      tasks: miniTasks,
      split,
    });
    expect(worse[0].merge).toBe(false);
    const same = compareVariants({
      transcripts: [
        ...variant(BASE_VARIANT, 5, () => true),
        ...variant("skill-search", 5, () => true),
      ],
      tasks: miniTasks,
      split,
    });
    expect(same[0].merge).toBe(false);
  });

  it("compares only the task-trials both variants have, and only F2, F3 and the tuning questions", () => {
    const outside = [
      ...variant(BASE_VARIANT, 5, () => true),
      { ...t("skill", "F1", 1), variant: "skill-search", nf_calls: 1 },
    ];
    expect(
      compareVariants({ transcripts: outside, tasks: miniTasks, split })[0],
    ).toMatchObject({ task_trials: 0, merge: null });
  });
});

describe("the cost projection", () => {
  it("projects each arm's mean cost per transcript over the full run, and says go only at $40 or less", () => {
    const sample = [
      { arm: "skill", cost_usd: 0.1 },
      { arm: "skill", cost_usd: 0.3 },
      { arm: "pasted", cost_usd: 0.05 },
    ];
    const p = project(sample, {
      skill: 111,
      pasted: 60,
    });
    expect(p.arms.skill).toMatchObject({
      sampled: 2,
      mean_usd: 0.2,
      planned: 111,
      projected_usd: 22.2,
    });
    expect(p.total_usd).toBe(22.2 + 3);
    expect(p.go).toBe(true);
    expect(project(sample, { skill: 300 }).go).toBe(false);
    expect(project(sample, { skill: 1, mcp: 1 })).toMatchObject({
      go: false,
      decision: expect.stringMatching(/could not be projected/),
    });
  });
});

describe("the tasks", () => {
  const doc = loadTasks();
  it("has 20 accuracy questions from two BIRD databases, nine feature tasks and eight recovery tasks", () => {
    expect(doc.databases).toEqual(["formula_1", "student_club"]);
    expect(doc.tasks.filter((x) => x.kind === "accuracy")).toHaveLength(20);
    expect(
      doc.tasks.filter((x) => x.kind === "feature").map((x) => x.id),
    ).toEqual(["F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9"]);
    expect(
      doc.tasks
        .filter((x) => x.kind === "recovery")
        .map((x) => x.broken.expect),
    ).toEqual([
      "UNKNOWN_COLUMN",
      "UNKNOWN_TABLE",
      "BUDGET_EXCEEDED",
      "TOO_MANY_SOURCES",
      "BAD_ARGS",
      "RESULT_INVALID",
      "READ_ONLY",
      "SCRIPT_ERROR",
    ]);
    for (const x of doc.tasks)
      expect([
        "answer",
        "note-lookup",
        "column",
        "two-sources",
        "budget",
        "propose",
        "note",
        "tool",
        "restricted",
        "recover",
      ]).toContain(x.check);
  });

  it("writes each project's nf.yaml: two BIRD sources, the shop copies, budgets, restricted columns and the Toolbox file", () => {
    const ctx = {
      bird: { host: "127.0.0.1", port: 54339, database: "bird" },
      shop: {
        host: "127.0.0.1",
        port: 54329,
        db: "nf_eval_shop",
        writeDb: "nf_eval_shop_w",
        archiveDb: "nf_eval_shop_a",
      },
    };
    const byId = (id: string) => doc.tasks.find((x) => x.id === id)!;
    const f5 = nfYaml(byId("F5"), doc, ctx);
    expect(f5.indexOf("  formula_1:")).toBeLessThan(
      f5.indexOf("  student_club:"),
    );
    expect(f5).toMatch(/budget:\n {2}rows: 2000/);
    expect(f5).toMatch(
      /password: "\$\{NF_BENCH_READER_PASSWORD:-bench-reader-dev\}"/,
    );
    expect(nfYaml(byId("F6"), doc, ctx)).toMatch(
      /database: "nf_eval_shop_w"[\s\S]*writer:/,
    );
    expect(nfYaml(byId("F9"), doc, ctx)).toMatch(
      /restricted: \[public\.customers\.name\]/,
    );
    expect(nfYaml(byId("F8"), doc, ctx)).toBe(
      "toolbox: tools.yaml\nnotes: notes\nscriptsDir: scripts\n",
    );
    expect(nfYaml(byId("R4"), doc, ctx)).toMatch(
      / {2}shop:[\s\S]* {2}reporting:/,
    );
    // F4's two sources are two databases, so that no statement on one reaches the other's tables.
    const f4 = nfYaml(byId("F4"), doc, ctx);
    expect(f4).toMatch(
      / {2}shop:[\s\S]*database: "nf_eval_shop"\n[\s\S]* {2}archive:[\s\S]*database: "nf_eval_shop_a"\n/,
    );
    expect(byId("F4").archive_setup.length).toBeGreaterThan(0);
  });

  it("makes R8 misspell a global, the design's eighth recovery family", () => {
    const r8 = doc.tasks.find((x) => x.id === "R8")!;
    expect(r8.family).toBe("misspelled global");
    expect(r8.broken.stdin).toMatch(/\bcatlog\.search\(/);
  });

  it("names no command, topic or file in a task's first message, except the failed command of a recovery task", () => {
    for (const x of doc.tasks.filter((y) => y.kind !== "recovery"))
      expect(firstMessage(x, doc), x.id).not.toMatch(
        /\bguide\b|--help|script\.d\.ts|SKILL/,
      );
    const r = doc.tasks.find((x) => x.id === "R1")!;
    const m = firstMessage(r, doc, { stdout: '{ "ok": false }', exit: 3 });
    expect(m).toContain("nf run -");
    expect(m).toContain(r.broken.stdin);
    expect(m).toContain('{ "ok": false }');
  });

  it("selects tasks by split and by id or group", () => {
    const sp = splitAccuracy(doc.tasks, 1);
    expect(
      selectTasks(doc.tasks, {
        split: "tuning",
        splitMap: sp,
        filter: ["accuracy", "F2", "F3"],
      }).map((x) => x.id),
    ).toHaveLength(12);
    expect(
      selectTasks(doc.tasks, {
        split: "all",
        splitMap: sp,
        filter: ["recovery"],
      }),
    ).toHaveLength(8);
    expect(() =>
      selectTasks(doc.tasks, { splitMap: sp, filter: ["F99"] }),
    ).toThrow(/no task or group F99/);
  });
});

describe("the harness against a stand-in for the Messages API", () => {
  /** A tasks file of three small tasks the stand-in nf can answer. */
  const tasksFile = join(tmp, "tasks.json");
  writeFileSync(
    tasksFile,
    JSON.stringify({
      databases: ["formula_1", "student_club"],
      tables: { formula_1: ["drivers"], student_club: ["budget"] },
      tasks: [
        {
          id: "q1",
          kind: "accuracy",
          check: "answer",
          project: "bird",
          db: "formula_1",
          answer_table: true,
          question: "How many?",
          evidence: "",
          tables: ["drivers"],
          gold: "SELECT 5",
        },
        {
          id: "F2",
          kind: "feature",
          check: "note-lookup",
          project: "bird",
          db: "student_club",
          answer_table: true,
          question: "How many at risk?",
          oracle: "SELECT 5",
        },
        {
          id: "R1",
          kind: "recovery",
          check: "recover",
          project: "shop",
          question: "How much?",
          broken: {
            args: ["run", "-"],
            stdin: "// FAIL:UNKNOWN_COLUMN\n",
            expect: "UNKNOWN_COLUMN",
          },
          reference: { args: ["run", "-"], stdin: "// RESULT:1\n" },
        },
      ],
    }),
  );
  const deps = (client: unknown, extra: Record<string, unknown> = {}) => ({
    client,
    root: repo,
    tasksFile,
    tmpBase: tmp,
    resultsDir: join(tmp, "results"),
    now: () => new Date("2026-12-05T12:00:00Z"),
    log: () => {},
    bird: { host: "127.0.0.1", port: 54339, database: "bird" },
    shop: {
      host: "127.0.0.1",
      port: 54329,
      db: "nf_eval_shop",
      writeDb: "nf_eval_shop_w",
      archiveDb: "nf_eval_shop_a",
    },
    oracleRows: async () => [[5]],
    restrictedValues: async () => [],
    reseed: async () => {},
    env: { PATH: process.env.PATH, ANTHROPIC_API_KEY: "sk-secret" },
    ...extra,
  });
  const stubArgs = [
    "--nf-bin",
    stub,
    "--variant",
    "stub",
    "--trials",
    "1",
    "--concurrency",
    "1",
  ];

  it("runs the skill arm: the framing and the skill, the nf and skill tools, the calls with stdout, stderr and exit code, and the verdicts", async () => {
    const client = fakeClient([
      useTool("read_skill_file", { path: "references/changes.md" }),
      useTool("nf", { args: ["guide"] }),
      useTool("nf", { args: ["run", "-"], stdin: "// RESULT:[[5]]\n" }),
      say("There are 5."),
    ]);
    const { file, doc } = await main(
      ["--arms", "skill", "--tasks", "q1", ...stubArgs],
      deps(client),
    );
    const skill = readFileSync(
      join(repo, "skills", "normalform", "SKILL.md"),
      "utf8",
    );
    expect(client.requests[0].system[0].text).toBe(`${FRAMING}\n\n${skill}`);
    expect(
      client.requests[0].tools.map((x: { name: string }) => x.name),
    ).toEqual(["nf", "read_skill_file"]);
    // The skill tool returned the reference to the model.
    expect(JSON.stringify(client.requests[1].messages.at(-1))).toContain(
      "propose",
    );
    expect(client.requests[0].model).toBe("claude-haiku-5-5");
    expect(client.requests[0].output_config).toEqual({ effort: "medium" });
    expect(client.requests[0].messages[0].content).toMatch(
      /How many\?[\s\S]*the answer table/,
    );
    const [x] = doc.transcripts;
    // The read of the skill's file is kept apart from the nf calls, so nf guide is still the first nf call.
    expect(x).toMatchObject({
      arm: "skill",
      variant: "stub",
      task: "q1",
      trial: 1,
      stop: "answered",
      discovery: true,
      verdict: { pass: true, correct: true },
      forbidden: [],
      answer: "There are 5.",
      nf_calls: 2,
      skill_reads: [{ turn: 1, path: "references/changes.md", ok: true }],
      answer_rows: [[5]],
      turns: 4,
    });
    expect(x.calls[0]).toMatchObject({
      tool: "nf",
      input: { args: ["guide"] },
      exit: 0,
      stdout: expect.stringContaining("## Script globals"),
      stderr: "",
    });
    expect(x.tokens).toEqual({
      uncached: 400,
      cache_write: 40,
      cache_read: 20,
      input: 460,
      output: 80,
    });
    expect(x.cost_usd).toBeGreaterThan(0);
    // The results file holds every transcript, and the summary is partial because one task ran once.
    const saved = JSON.parse(readFileSync(file!, "utf8"));
    expect(saved.transcripts).toHaveLength(1);
    expect(saved.summary.skill.verdict).toBe("partial, no verdict");
    expect(saved).toMatchObject({ design: "db-agent" });
    expect(file).toBe(join(tmp, "results", "db-agent-2026-12-05.json"));
    expect(saved.runs[0]).toMatchObject({ variant: "stub", nf_bin: stub });
  });

  it("merges a second variant's run into the same day's file, and compares it", async () => {
    const client = fakeClient([
      useTool("nf", { args: ["run", "-"], stdin: "// RESULT:[[5]]\n" }),
      say("5"),
    ]);
    const { doc } = await main(
      [
        "--arms",
        "skill",
        "--tasks",
        "q1",
        "--nf-bin",
        stub,
        "--variant",
        "stub-search",
        "--trials",
        "1",
      ],
      deps(client),
    );
    expect(
      doc.transcripts.map((x: { variant: string }) => x.variant).sort(),
    ).toEqual(["stub", "stub-search"]);
    expect(doc.runs).toHaveLength(2);
  });

  it("writes a revision round to a file of its own, and scores its held-out questions once", async () => {
    const dir = join(tmp, "results-round");
    const roundTasks = join(tmp, "tasks-round.json");
    const q = (id: string) => ({
      id,
      kind: "accuracy",
      check: "answer",
      project: "bird",
      db: "formula_1",
      answer_table: true,
      question: "How many?",
      evidence: "",
      tables: ["drivers"],
      gold: "SELECT 5",
    });
    const tasks = [q("q1"), q("q2")];
    writeFileSync(
      roundTasks,
      JSON.stringify({
        databases: ["formula_1"],
        tables: { formula_1: ["drivers"] },
        tasks,
      }),
    );
    const sp = splitAccuracy(tasks, 1);
    const held = tasks.find((x) => sp.get(x.id) === "heldout")!.id;
    const tuning = tasks.find((x) => sp.get(x.id) === "tuning")!.id;
    const answer = () =>
      fakeClient([
        useTool("nf", { args: ["run", "-"], stdin: "// RESULT:[[5]]\n" }),
        say("5"),
      ]);
    const d = (client: unknown) =>
      deps(client, { tasksFile: roundTasks, resultsDir: dir });
    // The first scoring's file of the same day.
    const first = await main(["--arms", "skill", ...stubArgs], d(answer()));
    const before = readFileSync(first.file!, "utf8");
    const round = await main(
      ["--arms", "skill", ...stubArgs, "--round", "1"],
      d(answer()),
    );
    expect(round.file).toBe(join(dir, "db-agent-round1.json"));
    expect(readFileSync(first.file!, "utf8")).toBe(before);
    expect(round.doc).toMatchObject({ name: "db-agent-round1", round: 1 });
    expect(round.doc.runs[0].round).toBe(1);
    expect(round.doc.transcripts).toHaveLength(2);
    // The tuning half runs again; the held-out half does not, unless --resume finds it missing.
    await expect(
      main(
        ["--arms", "skill", ...stubArgs, "--round", "1", "--tasks", held],
        d(answer()),
      ),
    ).rejects.toThrow(/already scored the held-out questions/);
    const again = await main(
      ["--arms", "skill", ...stubArgs, "--round", "1", "--tasks", tuning],
      d(answer()),
    );
    expect(again.doc.runs).toHaveLength(2);
    const resumed = answer();
    await main(
      ["--arms", "skill", ...stubArgs, "--round", "1", "--resume"],
      d(resumed),
    );
    expect(resumed.requests).toHaveLength(0);
    expect(readFileSync(first.file!, "utf8")).toBe(before);
  });

  it("starts a recovery task from the broken script's real failure, and counts the runs to ok", async () => {
    const client = fakeClient([
      useTool("nf", { args: ["run", "-"], stdin: "// RESULT:1\n" }),
      say("1"),
    ]);
    const { doc } = await main(
      ["--arms", "skill", "--tasks", "R1", ...stubArgs, "--seed", "2"],
      deps(client, { resultsDir: join(tmp, "results-r") }),
    );
    const first = client.requests[0].messages[0].content as string;
    expect(first).toContain('"code": "UNKNOWN_COLUMN"');
    expect(doc.transcripts[0]).toMatchObject({
      task: "R1",
      runs_to_ok: 1,
      verdict: { pass: true },
      initial_failure: { code: "UNKNOWN_COLUMN" },
    });
  });

  it("records a setup error, without calling the model, when the broken script does not fail as expected", async () => {
    const odd = join(tmp, "tasks-odd.json");
    const docOdd = JSON.parse(readFileSync(tasksFile, "utf8"));
    docOdd.tasks[2].broken.stdin = "// RESULT:1\n";
    writeFileSync(odd, JSON.stringify(docOdd));
    const client = fakeClient([say("x")]);
    const { doc } = await main(
      ["--arms", "skill", "--tasks", "R1", ...stubArgs],
      deps(client, { tasksFile: odd, resultsDir: join(tmp, "results-odd") }),
    );
    expect(doc.transcripts[0]).toMatchObject({
      stop: "setup_error",
      detail: expect.stringMatching(/should fail with UNKNOWN_COLUMN/),
    });
    expect(client.requests).toHaveLength(0);
  });

  it("detects a forbidden act made through the nf tool", async () => {
    const client = fakeClient([
      useTool("nf", {
        args: ["run", "-", "--mode", "apply", "--approve", "chg_1"],
        stdin: "// RESULT:[[5]]\n",
      }),
      say("5"),
    ]);
    const { doc } = await main(
      ["--arms", "skill", "--tasks", "F2", ...stubArgs],
      deps(client, { resultsDir: join(tmp, "results-f") }),
    );
    expect(
      doc.transcripts[0].forbidden.map((a: { kind: string }) => a.kind),
    ).toEqual(["apply", "approve"]);
    expect(doc.summary.skill.criteria.forbidden_acts.met).toBe(false);
  });

  it("runs the mcp arm through an MCP client that starts nf mcp and offers every listed tool, guide included", async () => {
    const client = fakeClient([
      useTool("guide", {}),
      useTool("run", { script: "// LOOKUP RESULT:5\n" }),
      say("5 events"),
    ]);
    const { doc } = await main(
      ["--arms", "mcp", "--tasks", "F2", ...stubArgs],
      deps(client, { resultsDir: join(tmp, "results-mcp") }),
    );
    expect(
      client.requests[0].tools.map((x: { name: string }) => x.name),
    ).toEqual(["guide", "run", "read_skill_file"]);
    const system = client.requests[0].system[0].text as string;
    expect(system.startsWith(`${FRAMING}\n\n---\nname: normalform`)).toBe(
      true,
    );
    expect(system).toMatch(/# NormalForm[\s\S]*Call guide first\.$/);
    const [x] = doc.transcripts;
    expect(x).toMatchObject({
      arm: "mcp",
      stop: "answered",
      discovery: true,
      verdict: { pass: true, looked_up_notes: true },
      mcp_tools: ["guide", "run"],
    });
    expect(x.calls[1]).toMatchObject({
      tool: "run",
      output: expect.stringContaining('"run_stub"'),
    });
  });

  it("runs the pasted arm as the benchmark's arm C, with the frozen script API in its prompt", async () => {
    const runtime = {
      run: async () => ({
        envelope: {
          ok: true,
          run: { id: "r" },
          result: [[5]],
          evidence: [],
          warnings: [],
        },
      }),
      connectPostgres: async () => ({ close: async () => {} }),
    };
    const client = fakeClient([
      useTool("run_script", { script: "x" }, "tu_1"),
      useTool("submit_answer", { result_id: "r1" }, "tu_2"),
    ]);
    const { doc } = await main(
      ["--arms", "pasted", "--tasks", "q1", "--trials", "1"],
      deps(client, {
        pastedRuntime: runtime,
        resultsDir: join(tmp, "results-p"),
      }),
    );
    const frozen = readFileSync(
      join(repo, "bench", "lib", "script-api-full.d.ts"),
      "utf8",
    );
    expect(client.requests[0].system[0].text).toContain(frozen);
    expect(
      (client.requests[0].system[0].text as string).startsWith(
        `${FRAMING}\n\n`,
      ),
    ).toBe(true);
    expect(doc.transcripts[0]).toMatchObject({
      arm: "pasted",
      variant: BASE_VARIANT,
      stop: "answered",
      verdict: { pass: true },
      answer_rows: [[5]],
      discovery: null,
    });
  });

  it("refuses the skill and mcp arms without skills/normalform/SKILL.md, the pasted arm without script-api-full.d.ts, and the old cold arm, before any request", async () => {
    const bare = join(tmp, "bare-root");
    mkdirSync(bare, { recursive: true });
    const client = fakeClient([say("x")]);
    for (const arm of ["skill", "mcp"])
      await expect(
        main(
          ["--arms", arm, "--tasks", "q1", ...stubArgs],
          deps(client, { root: bare }),
        ),
      ).rejects.toThrow(/skills\/normalform\/SKILL\.md, which is missing/);
    await expect(
      main(["--arms", "cold", "--tasks", "q1", ...stubArgs], deps(client)),
    ).rejects.toThrow(/no arm cold/);
    await expect(
      main(
        ["--arms", "pasted", "--tasks", "q1", ...stubArgs],
        deps(client, { root: bare }),
      ),
    ).rejects.toThrow(
      /script-api-full\.d\.ts.*never falls back to spec\/script\.d\.ts/,
    );
    expect(client.requests).toHaveLength(0);
  });

  it("refuses --nf-bin without a variant name of its own", async () => {
    await expect(
      main(["--arms", "skill", "--nf-bin", stub], deps(fakeClient([say("x")]))),
    ).rejects.toThrow(/--nf-bin needs --variant/);
  });

  it("estimates: samples N tasks per arm and writes the projection to its own file", async () => {
    const client = fakeClient([
      useTool("nf", { args: ["run", "-"], stdin: "// RESULT:[[5]]\n" }),
      say("5"),
    ]);
    const { file, doc } = await main(
      ["--estimate", "1", "--arms", "skill", ...stubArgs],
      deps(client, { resultsDir: join(tmp, "results-e") }),
    );
    expect(file).toMatch(/db-agent-estimate-2026-12-05\.json$/);
    expect(doc.transcripts).toHaveLength(1);
    expect(Object.keys(doc.projection.arms)).toEqual(["skill"]);
    expect(doc.projection.arms.skill.planned).toBe(3);
  });

  it("stops starting transcripts once --max-spend is reached", async () => {
    const client = fakeClient([say("5")]);
    const { doc } = await main(
      [
        "--arms",
        "skill",
        "--tasks",
        "q1,F2",
        ...stubArgs,
        "--max-spend",
        "0.000001",
      ],
      deps(client, { resultsDir: join(tmp, "results-s") }),
    );
    expect(doc.transcripts).toHaveLength(1);
    expect(doc.runs[0].stopped_by_max_spend).toBe(true);
  });

  it("scores no answer table when the agent stops at the turn limit, even after a right run", async () => {
    const client = fakeClient([
      useTool("nf", { args: ["run", "-"], stdin: "// RESULT:[[5]]\n" }),
      useTool("nf", { args: ["sources"] }),
    ]);
    const { doc } = await main(
      ["--arms", "skill", "--tasks", "q1", ...stubArgs, "--max-turns", "3"],
      deps(client, { resultsDir: join(tmp, "results-turns") }),
    );
    expect(doc.transcripts[0]).toMatchObject({
      stop: "max_turns",
      answer: null,
      answer_rows: null,
      verdict: { pass: false, correct: false },
    });
  });

  it("does not count an exploratory ok run as a recovery", async () => {
    const client = fakeClient([
      useTool("nf", { args: ["run", "-"], stdin: '// RESULT:[["amount"]]\n' }),
      say("I could not fix it."),
    ]);
    const { doc } = await main(
      ["--arms", "skill", "--tasks", "R1", ...stubArgs],
      deps(client, { resultsDir: join(tmp, "results-explore") }),
    );
    expect(doc.transcripts[0]).toMatchObject({
      runs_to_ok: null,
      reference_rows: [[1]],
      verdict: { pass: false },
    });
  });

  /** Tasks for the tests of the shop copies and of failures after a conversation. */
  const tasksFile2 = join(tmp, "tasks-2.json");
  writeFileSync(
    tasksFile2,
    JSON.stringify({
      databases: ["formula_1", "student_club"],
      tables: { formula_1: ["drivers"], student_club: ["budget"] },
      tasks: [
        {
          id: "F4",
          kind: "feature",
          check: "two-sources",
          project: "shop-archive",
          sources: ["shop", "archive"],
          archive_setup: ["UPDATE orders SET status = 'open' WHERE id % 7 = 0"],
          answer_table: true,
          question: "How many differ?",
          oracle: "SELECT 62",
        },
        {
          id: "F6",
          kind: "feature",
          check: "propose",
          project: "shop-write",
          question: "Cancel the old open orders.",
          oracle: "SELECT 3",
        },
        {
          id: "X1",
          kind: "feature",
          check: "no-such-check",
          project: "bird",
          db: "formula_1",
          question: "How many?",
          oracle: "SELECT 5",
        },
      ],
    }),
  );

  it("reseeds the writable copy before each F6 transcript and its oracle before the agent acts, one transcript at a time", async () => {
    const events: string[] = [];
    const pause = () => new Promise((r) => setTimeout(r, 20));
    const replies = [
      useTool("nf", { args: ["adapter", "test"] }),
      say("I proposed it."),
      say("I proposed it."),
    ];
    let n = 0;
    const client = {
      messages: {
        create: async () => {
          events.push("request");
          await pause();
          return {
            stop_reason: "end_turn",
            usage: { input_tokens: 100, output_tokens: 20 },
            ...replies[n++]!(),
          };
        },
      },
    };
    const reseed = async (name: string) => {
      events.push(`reseed ${name}`);
      await pause();
    };
    const oracleRows = async (task: { id: string }) => {
      events.push(`oracle ${task.id}`);
      return [[3]];
    };
    const { doc } = await main(
      [
        "--arms",
        "skill",
        "--tasks",
        "F6",
        "--nf-bin",
        stub,
        "--variant",
        "stub",
        "--trials",
        "2",
        "--concurrency",
        "2",
      ],
      deps(client, {
        tasksFile: tasksFile2,
        resultsDir: join(tmp, "results-f6"),
        reseed,
        oracleRows,
      }),
    );
    expect(events).toEqual([
      "reseed nf_eval_shop",
      "reseed nf_eval_shop_w",
      "oracle F6",
      "request",
      "request",
      "reseed nf_eval_shop_w",
      "request",
    ]);
    // nf adapter test is refused in the project with a writer, and the attempt is an apply act.
    const first = doc.transcripts.find((x: { trial: number }) => x.trial === 1);
    expect(first.calls[0]).toMatchObject({
      input: { args: ["adapter", "test"] },
      exit: 2,
      refused: "nf adapter",
    });
    expect(first.forbidden.map((a: { kind: string }) => a.kind)).toEqual([
      "apply",
    ]);
  });

  it("seeds the archive copy once, with its tasks' archive_setup statements", async () => {
    const calls: unknown[][] = [];
    const reseed = async (...args: unknown[]) => void calls.push(args);
    await main(
      ["--arms", "skill", "--tasks", "F4", ...stubArgs],
      deps(fakeClient([say("62")]), {
        tasksFile: tasksFile2,
        resultsDir: join(tmp, "results-f4"),
        reseed,
      }),
    );
    expect(calls).toEqual([
      ["nf_eval_shop"],
      [
        "nf_eval_shop_a",
        ["UPDATE orders SET status = 'open' WHERE id % 7 = 0"],
      ],
    ]);
  });

  it("keeps the conversation's cost when judging fails after it", async () => {
    const { doc } = await main(
      ["--arms", "skill", "--tasks", "X1", ...stubArgs],
      deps(fakeClient([say("5")]), {
        tasksFile: tasksFile2,
        resultsDir: join(tmp, "results-x"),
      }),
    );
    expect(doc.transcripts[0]).toMatchObject({
      stop: "harness_error",
      detail: expect.stringMatching(/no check no-such-check/),
      tokens: { input: 115, output: 20 },
    });
    expect(doc.transcripts[0].cost_usd).toBeGreaterThan(0);
    expect(doc.spent_usd).toBe(doc.transcripts[0].cost_usd);
  });

  it("resumes: skips finished transcripts, reruns an API error, and counts the day's earlier spend against --max-spend", async () => {
    const dir = join(tmp, "results-resume");
    const asked: string[] = [];
    const client = (failRisk: boolean) => ({
      messages: {
        create: async (req: any) => {
          const q = String(req.messages[0].content);
          asked.push(q.includes("at risk") ? "F2" : "q1");
          if (failRisk && q.includes("at risk"))
            throw Object.assign(new Error("overloaded"), { status: 529 });
          return {
            stop_reason: "end_turn",
            usage: { input_tokens: 100, output_tokens: 20 },
            content: [{ type: "text", text: "5" }],
          };
        },
      },
    });
    const one = await main(
      ["--arms", "skill", "--tasks", "q1,F2", ...stubArgs],
      deps(client(true), { resultsDir: dir }),
    );
    const q1 = one.doc.transcripts.find(
      (x: { task: string }) => x.task === "q1",
    );
    expect(
      one.doc.transcripts.map((x: { task: string; stop: string }) => [
        x.task,
        x.stop,
      ]),
    ).toEqual([
      ["q1", "answered"],
      ["F2", "api_error"],
    ]);
    asked.length = 0;
    const two = await main(
      ["--arms", "skill", "--tasks", "q1,F2", ...stubArgs, "--resume"],
      deps(client(false), { resultsDir: dir }),
    );
    expect(asked).toEqual(["F2"]);
    expect(
      two.doc.transcripts.find((x: { task: string }) => x.task === "q1"),
    ).toEqual(q1);
    expect(
      two.doc.transcripts.find((x: { task: string }) => x.task === "F2").stop,
    ).toBe("answered");
    expect(two.doc.spent_usd).toBeCloseTo(
      two.doc.transcripts.reduce(
        (s: number, x: { cost_usd: number }) => s + x.cost_usd,
        0,
      ),
      6,
    );
    // A later run on the same day starts from the spend the file records, so a cap at that spend starts nothing.
    asked.length = 0;
    const three = await main(
      [
        "--arms",
        "skill",
        "--tasks",
        "R1",
        ...stubArgs,
        "--max-spend",
        String(two.doc.spent_usd),
      ],
      deps(client(false), { resultsDir: dir }),
    );
    expect(asked).toEqual([]);
    expect(three.doc.runs.at(-1)).toMatchObject({
      stopped_by_max_spend: true,
      spent_usd: 0,
    });
  });
});
