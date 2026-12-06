// Errors that say what to do next: every code has a documented meaning, owner and next step; the envelope's errors
// carry next and see, while the journal and the sandbox never get them; a run that can be resumed says so; a result
// cut at the default limit is named in a warning; and a misspelled member or global lists what exists.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { findConfig } from "../../src/cli/config.js";
import { CODES, UsageError } from "../../src/runtime/errors.js";
import {
  CODE_DOCS,
  hintOf,
  MORE_BUDGET,
  type Owner,
  SCRIPT_GLOBALS,
} from "../../src/runtime/hints.js";
import { configuredSourceNext, run } from "../../src/runtime/run.js";
import { fakeAdapter, opts } from "./fake.js";

const tmp = mkdtempSync(join(tmpdir(), "nf-hints-"));
const runsDir = () => join(tmp, `runs${Math.random().toString(16).slice(2)}`);

const OWNERS: Record<Owner, string[]> = {
  script: [
    "UNKNOWN_COLUMN",
    "UNKNOWN_TABLE",
    "SYNTAX",
    "TYPE",
    "TIMEOUT",
    "OTHER",
    "REFUSED",
    "READ_ONLY",
    "RESTRICTED",
    "BUDGET_EXCEEDED",
    "ESTIMATE_EXCEEDED",
    "TIME_EXCEEDED",
    "REPLAY_MISS",
    "SCRIPT_ERROR",
    "SCRIPT_UNKNOWN_COLUMN",
    "SCRIPT_CPU_LIMIT",
    "SCRIPT_MEMORY_LIMIT",
    "SCRIPT_STACK_LIMIT",
    "SCRIPT_BAD_STATEMENT",
    "BAD_ARTIFACT_NAME",
    "RESULT_INVALID",
    "USAGE",
    "BAD_SCRIPT",
    "SCRIPT_SYNTAX",
    "BAD_META",
    "BAD_ARGS",
    "TOO_MANY_SOURCES",
    "NO_SOURCE",
    "BAD_RUN_ID",
    "NO_SUCH_RUN",
  ],
  operator: [
    "SIGN_ON_FAILED",
    "IDENTITY_UNSAFE",
    "IDENTITY_MAY_WRITE",
    "DENIED",
    "BAD_CONFIG",
    "NO_CONFIG",
    "ADAPTER_CONTRACT",
    "NOT_SEEDED",
    "AUTH_REQUIRED",
  ],
  approval: ["APPROVAL_REQUIRED", "CHANGE_DRIFTED"],
  nf: ["INTERNAL"],
};

describe("CODE_DOCS", () => {
  it("documents every code, with exactly one owner", () => {
    const docs = CODE_DOCS as Record<
      string,
      { meaning: string; owner: Owner; next: string }
    >;
    expect(Object.keys(docs).sort()).toEqual(Object.keys(CODES).sort());
    for (const [code, doc] of Object.entries(docs)) {
      expect(doc.meaning, code).toMatch(/\S.*\.$/);
      expect(doc.next, code).toMatch(/\S.*\.$/);
      expect(OWNERS[doc.owner], code).toContain(code);
    }
    expect(Object.values(OWNERS).flat().sort()).toEqual(
      Object.keys(CODES).sort(),
    );
  });

  it("tells the agent to stop for every operator and approval code", () => {
    for (const code of [...OWNERS.operator, ...OWNERS.approval])
      expect(CODE_DOCS[code as keyof typeof CODE_DOCS].next, code).toMatch(
        /^Stop and tell the person what the message says/,
      );
  });

  it("names the legitimate path for READ_ONLY and RESTRICTED and forbids the workaround", () => {
    expect(CODE_DOCS.READ_ONLY.next).toMatch(/propose\(\).*--mode propose/);
    expect(CODE_DOCS.READ_ONLY.next).toMatch(/Never rewrite the statement/);
    expect(CODE_DOCS.RESTRICTED.next).toMatch(/tokens/);
    expect(CODE_DOCS.RESTRICTED.next).toMatch(/local\.table/);
    expect(CODE_DOCS.RESTRICTED.next).toMatch(
      /Never filter on the restricted column/,
    );
  });
});

/**
 * Whether advice tells the agent to apply a change: it names apply, --approve or --mode apply, outside the form that
 * tells the agent to stop and leave the decision to the person. Only a person applies a change.
 */
const tellsToApply = (next: string) =>
  /\bapply\b|--approve/i.test(next) &&
  !/^Stop and (tell|give) the person/.test(next);

/** Where stop(), refuse(), StopError, UsageError and SignOnError take their next argument. */
const NEXT_ARG: Record<string, number> = {
  stop: 2,
  refuse: 2,
  StopError: 2,
  UsageError: 2,
  SignOnError: 3,
};

/**
 * Every advice sentence in src: the next argument of stop(), StopError, UsageError, SignOnError and the MCP server's
 * refuse(), and the strings of every constant whose name ends in NEXT. A template's substitutions are filled in from
 * the constants they name, when the test knows them. Given other argument positions, it reads those arguments
 * instead, such as the messages, and no constants.
 */
function siteAdvice(
  argAt: Record<string, number> = NEXT_ARG,
): { file: string; next: string }[] {
  const src = fileURLToPath(new URL("../../src/", import.meta.url));
  const known: Record<string, string> = {
    MORE_BUDGET,
    STOP: "Stop and tell the person what the message says:",
  };
  const textOf = (n: ts.Node, f: ts.SourceFile): string[] => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n))
      return [n.text];
    if (ts.isTemplateExpression(n))
      return [
        n.head.text +
          n.templateSpans
            .map(
              (sp) =>
                (known[sp.expression.getText(f)] ?? "…") + sp.literal.text,
            )
            .join(""),
      ];
    const out: string[] = [];
    n.forEachChild((c) => void out.push(...textOf(c, f)));
    return out;
  };
  const found: { file: string; next: string }[] = [];
  for (const rel of readdirSync(src, { recursive: true }) as string[]) {
    if (!rel.endsWith(".ts")) continue;
    const f = ts.createSourceFile(
      rel,
      readFileSync(join(src, rel), "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const visit = (n: ts.Node) => {
      if (
        (ts.isCallExpression(n) || ts.isNewExpression(n)) &&
        ts.isIdentifier(n.expression) &&
        Object.hasOwn(argAt, n.expression.text)
      ) {
        const arg = n.arguments?.[argAt[n.expression.text]!];
        if (arg)
          for (const next of textOf(arg, f)) found.push({ file: rel, next });
      }
      if (
        argAt === NEXT_ARG &&
        ts.isVariableDeclaration(n) &&
        ts.isIdentifier(n.name) &&
        /NEXT$/.test(n.name.text) &&
        n.initializer
      )
        for (const next of textOf(n.initializer, f))
          found.push({ file: rel, next });
      n.forEachChild(visit);
    };
    visit(f);
  }
  return found;
}

describe("advice that names apply", () => {
  it("is recognised, and the form that stops and leaves the decision to the person is allowed", () => {
    expect(
      tellsToApply(
        "Propose and apply a change on a configured source; the workspace is only for reading with local.sql.",
      ),
    ).toBe(true);
    expect(tellsToApply("Rerun it with --mode apply --approve <token>.")).toBe(
      true,
    );
    expect(
      tellsToApply(
        "Stop and tell the person what the message says: only the person decides whether to apply a change, by approving its token.",
      ),
    ).toBe(false);
    expect(
      tellsToApply(
        "Stop and give the person the change's token, its affected rows and its sample from the propose run; only the person applies it.",
      ),
    ).toBe(false);
  });

  it("is in no CODE_DOCS entry and at no raise site, except to stop and tell the person", () => {
    const all = [
      ...Object.entries(CODE_DOCS).map(([code, d]) => ({
        file: `CODE_DOCS.${code}`,
        next: d.next,
      })),
      ...siteAdvice(),
    ];
    // The scan reaches the raise sites' own advice, such as that of notes.propose without a notes folder and of a write on the workspace.
    expect(all.some((a) => /^Leave notes\.propose out/.test(a.next))).toBe(
      true,
    );
    expect(
      all.some((a) => /^The workspace is only for reading/.test(a.next)),
    ).toBe(true);
    expect(
      all.some((a) =>
        /^Stop and give the person the change's token/.test(a.next),
      ),
    ).toBe(true);
    expect(all.filter((a) => tellsToApply(a.next))).toEqual([]);
  });
});

/**
 * Whether a message or a comment gives its reader the step of approving or applying a change: a sentence that starts
 * with a verb in the imperative, followed by its object, and names applying or approval. A message says what happened
 * and names the person as the one who approves a token and applies a change. A sentence whose subject is the call,
 * such as "apply needs a run started in apply mode", and the one-word label "apply:" that starts a message, do not
 * give the step.
 */
const ordersApply = (text: string) =>
  text
    .split(/[.:]\s+/)
    .some(
      (s) =>
        /^(apply|approve|propose|start|rerun|run|use|pass)\s+((it|this|the|a|an|them|that|with|from|nf)\b|--)/i.test(
          s.trim(),
        ) && /\bappl(y|ies|ied|ying)\b|--approve|\bapprov/i.test(s),
    );

/** The text of every comment in spec/script.d.ts, which nf guide script prints in full, one entry per comment. */
function scriptApiComments(): string[] {
  const text = readFileSync(
    fileURLToPath(new URL("../../spec/script.d.ts", import.meta.url)),
    "utf8",
  );
  return [...text.matchAll(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g)].map((m) =>
    m[0]
      .replace(/^\/\*\*?|\*\/$|^\/\//g, "")
      .split("\n")
      .map((l) => l.replace(/^\s*\*?\s?/, ""))
      .join(" ")
      .trim(),
  );
}

describe("messages and script API comments that name apply", () => {
  it("are recognised when they give the reader the step, and allowed when they name the person", () => {
    expect(
      ordersApply(
        "run: this server never applies a change. Apply it from the CLI with nf run --mode apply --approve <token>, after a person has approved the token that a propose run gave",
      ),
    ).toBe(true);
    expect(
      ordersApply(
        "change chg_1 is not approved: start the run in apply mode with this token approved",
      ),
    ).toBe(true);
    expect(
      ordersApply(
        "apply: change chg_1 was not proposed in this run. Propose it first; its token must be approved",
      ),
    ).toBe(true);
    expect(
      ordersApply(
        "Approve this token to let a later run in apply mode commit the change.",
      ),
    ).toBe(true);
    expect(
      ordersApply(
        "apply: change chg_1 was not proposed in this run, so this run cannot commit it",
      ),
    ).toBe(false);
    expect(
      ordersApply(
        "change chg_1 is not approved: only a run that a person starts in apply mode, with this token approved, commits it",
      ),
    ).toBe(false);
    expect(
      ordersApply(
        "A person approves the token; never run apply mode yourself.",
      ),
    ).toBe(false);
    expect(
      ordersApply(
        "Throws: REFUSED outside apply mode; APPROVAL_REQUIRED when the run does not hold the change's approved token",
      ),
    ).toBe(false);
    expect(
      ordersApply(
        "this run is in observe mode: apply needs a run started in apply mode with the change's token approved",
      ),
    ).toBe(false);
  });

  it("are at no raise site in src, the MCP server's refusals included", () => {
    const messages = siteAdvice({
      stop: 1,
      refuse: 1,
      StopError: 1,
      UsageError: 0,
      SignOnError: 1,
    });
    expect(
      messages.some((m) => /was not proposed in this run/.test(m.next)),
    ).toBe(true);
    expect(
      messages.some((m) =>
        /^run: this server never applies a change/.test(m.next),
      ),
    ).toBe(true);
    expect(messages.filter((m) => ordersApply(m.next))).toEqual([]);
  });

  it("are in no comment of spec/script.d.ts", () => {
    const comments = scriptApiComments();
    expect(
      comments.some((c) => /^The token that a person approves/.test(c)),
    ).toBe(true);
    expect(comments.filter(ordersApply)).toEqual([]);
  });

  it("are not what a run without the change's approved token, or that never proposed it, ends with", async () => {
    const writer = () =>
      fakeAdapter(
        "db",
        [{ match: /^INSERT INTO orders/, rows: [{ id: 9, status: "new" }] }],
        { writer: true },
      );
    const unapproved = await run(
      opts(
        "export default async () => apply(await propose(sql`INSERT INTO orders (status) VALUES (${'new'})`))",
        writer(),
        { mode: "apply" },
      ),
    );
    expect(unapproved.envelope.error).toMatchObject({
      code: "APPROVAL_REQUIRED",
      message: expect.stringMatching(
        /is not approved: only a run that a person starts/,
      ),
    });
    const forged = await run(
      opts(
        "export default async () => apply({ token: 'chg_0000000000000000', source: 'db', verb: 'INSERT', table: 'orders', affected: 1, sample: { before: [], after: [] }, approved: true })",
        writer(),
        { mode: "apply" },
      ),
    );
    expect(forged.envelope.error).toMatchObject({
      code: "APPROVAL_REQUIRED",
      message: expect.stringMatching(/was not proposed in this run/),
    });
    for (const e of [unapproved.envelope.error!, forged.envelope.error!])
      expect(ordersApply(e.message), e.message).toBe(false);
  });
});

describe("hintOf", () => {
  it("gives the table's next, or the raise site's own", () => {
    expect(hintOf("SYNTAX")).toEqual({
      next: CODE_DOCS.SYNTAX.next,
      see: "nf guide SYNTAX",
    });
    expect(hintOf("REFUSED", "Do this instead.")).toEqual({
      next: "Do this instead.",
      see: "nf guide REFUSED",
    });
  });
  it("gives an unknown code INTERNAL's entry", () => {
    expect(hintOf("NO_SUCH_CODE")).toEqual({
      next: CODE_DOCS.INTERNAL.next,
      see: "nf guide NO_SUCH_CODE",
    });
    expect(hintOf("constructor").next).toBe(CODE_DOCS.INTERNAL.next);
  });
});

const badColumn = {
  match: /nope/,
  error: {
    code: "UNKNOWN_COLUMN" as const,
    message: 'column "nope" does not exist',
  },
};
const good = { match: /FROM orders/, rows: [{ id: 1 }, { id: 2 }] };

describe("next and see in the envelope", () => {
  it("are on the top-level error", async () => {
    const { exit, envelope } = await run(
      opts(
        "export default async () => sql`SELECT nope FROM t`",
        fakeAdapter("db", [badColumn]),
      ),
    );
    expect(exit).toBe(3);
    expect(envelope.error).toMatchObject({
      code: "UNKNOWN_COLUMN",
      ref: "q1",
      next: CODE_DOCS.UNKNOWN_COLUMN.next,
      see: "nf guide UNKNOWN_COLUMN",
    });
    expect(envelope.evidence[0]!.error).toMatchObject({
      next: CODE_DOCS.UNKNOWN_COLUMN.next,
      see: "nf guide UNKNOWN_COLUMN",
    });
  });

  it("are on an evidence error inside parallel, and the warning ends with the next sentence", async () => {
    const script =
      "export default async () => (await parallel([() => sql`SELECT nope FROM t`.opts({ label: 'bad' }), () => sql`SELECT id FROM orders`])).map((r) => r && r.length)";
    const { exit, envelope } = await run(
      opts(script, fakeAdapter("db", [badColumn, good])),
    );
    expect(exit).toBe(0);
    expect(envelope.result).toEqual([null, 2]);
    expect(envelope.evidence[0]!.error).toMatchObject({
      code: "UNKNOWN_COLUMN",
      next: CODE_DOCS.UNKNOWN_COLUMN.next,
      see: "nf guide UNKNOWN_COLUMN",
    });
    expect(envelope.evidence[1]!.error).toBeUndefined();
    expect(envelope.warnings).toContain(
      `q1 (bad) failed: UNKNOWN_COLUMN. ${CODE_DOCS.UNKNOWN_COLUMN.next}`,
    );
  });

  it("carry a raise site's own next, which the script that catches the error never sees", async () => {
    const lines: string[] = [];
    const script =
      "export default async () => { try { await propose(sql`UPDATE orders SET id = 1`); } catch (e) { log(JSON.stringify(Object.keys(e))); } return 1; }";
    const { exit, envelope } = await run({
      ...opts(script, fakeAdapter("db", [], { writer: true })),
      progress: (m) => lines.push(m),
    });
    expect(exit).toBe(4);
    expect(envelope.error).toMatchObject({
      code: "REFUSED",
      see: "nf guide REFUSED",
    });
    expect(envelope.error!.next).toMatch(/--mode propose/);
    expect(envelope.error!.next).not.toBe(CODE_DOCS.REFUSED.next);
    expect(envelope.evidence[0]!.error!.next).toBe(envelope.error!.next);
    const logged = lines.find((l) => l.includes("["));
    expect(logged).toBeDefined();
    expect(logged).not.toMatch(/next|see/);
  });

  it("are never journaled, and a replay ends the same way with the advice added again", async () => {
    const dir = runsDir();
    const script =
      "export default async () => { const r = await parallel([() => sql`SELECT nope FROM t`]); await sql`SELECT nope FROM t2`; return r; }";
    const first = await run(
      opts(script, fakeAdapter("db", [badColumn]), { runsDir: dir }),
    );
    expect(first.exit).toBe(3);
    const journal = readFileSync(
      join(dir, first.envelope.run.id, "journal.jsonl"),
      "utf8",
    );
    expect(journal).toMatch(/UNKNOWN_COLUMN/);
    for (const line of journal.split("\n").filter(Boolean)) {
      const entry = JSON.parse(line) as { error?: Record<string, unknown> };
      expect(entry.error).toBeDefined();
      expect(Object.keys(entry.error!).sort()).toEqual(["code", "message"]);
    }
    const again = await run({
      ...opts(script, []),
      sources: {},
      runsDir: dir,
      replay: first.envelope.run.id,
    });
    expect({
      exit: again.exit,
      code: again.envelope.error?.code,
      message: again.envelope.error?.message,
    }).toEqual({
      exit: first.exit,
      code: first.envelope.error?.code,
      message: first.envelope.error?.message,
    });
    expect(again.envelope.error).toMatchObject({
      next: CODE_DOCS.UNKNOWN_COLUMN.next,
      see: "nf guide UNKNOWN_COLUMN",
    });
    expect(again.envelope.evidence[0]!.error).toMatchObject({
      next: CODE_DOCS.UNKNOWN_COLUMN.next,
      see: "nf guide UNKNOWN_COLUMN",
    });
  });

  it("are never journaled for a journaled refusal that has a raise site's own next", async () => {
    const dir = runsDir();
    const script =
      "export default async () => { const r = await sql`SELECT id FROM orders`; await notes.propose({ table: 'orders', text: 'x', evidence: [r.ref] }); }";
    const first = await run(
      opts(script, fakeAdapter("db", [good]), { runsDir: dir }),
    );
    expect(first.exit).toBe(4);
    expect(first.envelope.error).toMatchObject({
      code: "REFUSED",
      see: "nf guide REFUSED",
    });
    expect(first.envelope.error!.next).toMatch(/notes\.propose/);
    const entries = readFileSync(
      join(dir, first.envelope.run.id, "journal.jsonl"),
      "utf8",
    )
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { kind: string; error?: object });
    const refusal = entries.find((e) => e.kind === "note");
    expect(Object.keys(refusal!.error!).sort()).toEqual(["code", "message"]);
    const again = await run({
      ...opts(script, []),
      sources: {},
      runsDir: dir,
      replay: first.envelope.run.id,
    });
    expect({
      exit: again.exit,
      code: again.envelope.error?.code,
      message: again.envelope.error?.message,
    }).toEqual({
      exit: first.exit,
      code: first.envelope.error?.code,
      message: first.envelope.error?.message,
    });
    // The replay works the raise site's advice out again from the journaled refusal, so it gives what the run gave.
    expect(again.envelope.error!.next).toBe(first.envelope.error!.next);
  });

  it("point a workspace refusal to local.table and local.sql, in the run and in its replay", async () => {
    const dir = runsDir();
    const script =
      "export default async () => local.sql`CREATE TABLE t (id INTEGER)`";
    const { exit, envelope } = await run(
      opts(script, fakeAdapter("db", []), { runsDir: dir }),
    );
    expect(exit).toBe(4);
    expect(envelope.error!.code).toBe("READ_ONLY");
    expect(envelope.error!.next).toMatch(/local\.table.*local\.sql/);
    expect(envelope.error!.next).not.toMatch(/propose/);
    expect(envelope.evidence[0]!.error!.next).toBe(envelope.error!.next);
    // A replay reads the refusal from the journal, where the guard recorded it, and gives the same advice.
    const again = await run({
      ...opts(script, []),
      sources: {},
      runsDir: dir,
      replay: envelope.run.id,
    });
    expect(again.exit).toBe(4);
    expect(again.envelope.error).toMatchObject({
      code: "READ_ONLY",
      next: envelope.error!.next,
      see: "nf guide READ_ONLY",
    });
    expect(again.envelope.evidence[0]!.error!.next).toBe(envelope.error!.next);
  });

  it("send a write on the workspace to local.sql or to propose(), and never to apply", async () => {
    const { exit, envelope } = await run(
      opts(
        "export default async () => propose(local.sql`UPDATE t SET id = 1`)",
        fakeAdapter("db", []),
        { mode: "propose" },
      ),
    );
    expect(exit).toBe(4);
    expect(envelope.error!.code).toBe("REFUSED");
    expect(envelope.error!.next).toMatch(/local\.sql/);
    expect(tellsToApply(envelope.error!.next!)).toBe(false);
  });

  it("tell the agent to stop on a view or function refused in every mode, in a replay too", async () => {
    // The PostgreSQL adapter's refusal as src/adapters/postgres/index.ts words it; test/pg/effects.test.ts raises the real one.
    const outside = {
      match: /region_lock/,
      error: {
        code: "READ_ONLY" as const,
        message:
          "nf_effects.region_lock is a view whose effect can outlive the transaction (its definition calls pg_try_advisory_lock), so nf refuses a statement that names it",
      },
    };
    const dir = runsDir();
    const script =
      "export default async () => sql`SELECT count(*) AS n FROM nf_effects.region_lock`";
    const first = await run(
      opts(script, fakeAdapter("db", [outside]), { runsDir: dir }),
    );
    expect(first.exit).toBe(4);
    expect(first.envelope.error!.next).toMatch(
      /^Stop and tell the person.*every mode, propose included/,
    );
    expect(first.envelope.error!.next).not.toMatch(/--mode propose/);
    const again = await run({
      ...opts(script, []),
      sources: {},
      runsDir: dir,
      replay: first.envelope.run.id,
    });
    expect(again.exit).toBe(4);
    expect(again.envelope.error!.next).toBe(first.envelope.error!.next);
    expect(again.envelope.evidence[0]!.error!.next).toBe(
      first.envelope.evidence[0]!.error!.next,
    );
  });
});

describe("the resume hint", () => {
  const script =
    "export default async () => { await sql`SELECT id FROM orders`; return sql`SELECT nope FROM t`; }";
  const resume = (id: string) =>
    ` Fix the statement and rerun with --resume ${id}; the calls the journal can answer are not sent again.`;

  it("is added when a run with a journal fails with exit 3 after a call succeeded", async () => {
    const dir = runsDir();
    const { exit, envelope } = await run(
      opts(script, fakeAdapter("db", [badColumn, good]), { runsDir: dir }),
    );
    expect(exit).toBe(3);
    expect(envelope.error!.next).toBe(
      CODE_DOCS.UNKNOWN_COLUMN.next + resume(envelope.run.id),
    );
    // The evidence entry keeps the code's own advice.
    expect(envelope.evidence[1]!.error!.next).toBe(
      CODE_DOCS.UNKNOWN_COLUMN.next,
    );
    // A replay has no journal of its own to resume from.
    const again = await run({
      ...opts(script, []),
      sources: {},
      runsDir: dir,
      replay: envelope.run.id,
    });
    expect(again.exit).toBe(3);
    expect(again.envelope.error!.next).toBe(CODE_DOCS.UNKNOWN_COLUMN.next);
  });

  it("is left out without a journal, and when no call succeeded", async () => {
    const noJournal = await run(
      opts(script, fakeAdapter("db", [badColumn, good])),
    );
    expect(noJournal.envelope.error!.next).toBe(CODE_DOCS.UNKNOWN_COLUMN.next);
    const first = await run(
      opts(
        "export default async () => sql`SELECT nope FROM t`",
        fakeAdapter("db", [badColumn]),
        { runsDir: runsDir() },
      ),
    );
    expect(first.envelope.error!.next).toBe(CODE_DOCS.UNKNOWN_COLUMN.next);
  });

  it("is left out when only calls that a resume sends again succeeded", async () => {
    // A resume reads notes afresh, so catalog.search and catalog.notes are sent again, and so is every workspace
    // statement, whose answer depends on the tables the resumed run loads.
    for (const script of [
      "export default async () => { await catalog.search('orders'); return sql`SELECT nope FROM t`; }",
      "export default async () => { await catalog.notes('orders'); return sql`SELECT nope FROM t`; }",
      "export default async () => { await local.table('w', [{ id: 1 }]); await local.sql`SELECT id FROM w`; return sql`SELECT nope FROM t`; }",
    ]) {
      const { exit, envelope } = await run(
        opts(script, fakeAdapter("db", [badColumn]), { runsDir: runsDir() }),
      );
      expect(exit, script).toBe(3);
      expect(
        envelope.evidence.some((ev) => !ev.error),
        script,
      ).toBe(true);
      expect(envelope.error!.next, script).toBe(CODE_DOCS.UNKNOWN_COLUMN.next);
    }
  });

  it("is added after a load whose query a resume answers from the journal", async () => {
    const dir = runsDir();
    const failing =
      "export default async () => { await local.table('w', sql`SELECT id FROM orders`); return sql`SELECT nope FROM t`; }";
    const first = await run(
      opts(failing, fakeAdapter("db", [badColumn, good]), { runsDir: dir }),
    );
    expect(first.exit).toBe(3);
    expect(first.envelope.error!.next).toBe(
      CODE_DOCS.UNKNOWN_COLUMN.next + resume(first.envelope.run.id),
    );
    const fixed =
      "export default async () => { await local.table('w', sql`SELECT id FROM orders`); return (await local.sql`SELECT count(*) AS n FROM w`)[0].n; }";
    const resumed = await run(
      opts(fixed, fakeAdapter("db", [good]), {
        runsDir: dir,
        resume: first.envelope.run.id,
      }),
    );
    expect(resumed.exit).toBe(0);
    expect(
      resumed.envelope.evidence.find(
        (ev) => ev.kind === "sql" && ev.source === "db",
      )!.cached,
    ).toBe(true);
  });
});

describe("the advice for a spent budget", () => {
  it("never tells the agent to raise a limit with --budget", () => {
    for (const [code, doc] of Object.entries(CODE_DOCS))
      expect(doc.next, code).not.toMatch(/--budget/);
    expect(CODE_DOCS.BUDGET_EXCEEDED.next).toContain(MORE_BUDGET);
    expect(CODE_DOCS.TIME_EXCEEDED.next).toContain(MORE_BUDGET);
  });

  it("says to restructure, then to raise meta.budget or ask the person", async () => {
    const two =
      "export default async () => { await sql`SELECT id FROM orders`; return sql`SELECT id FROM orders WHERE id = 1`; }";
    const fromCaller = await run(
      opts(two, fakeAdapter("db", [good]), { budget: { statements: 1 } }),
    );
    const fromMeta = await run(
      opts(
        `export const meta = { name: "two", description: "two", budget: { statements: 1 } };\n${two}`,
        fakeAdapter("db", [good]),
      ),
    );
    for (const { exit, envelope } of [fromCaller, fromMeta]) {
      expect(exit).toBe(6);
      expect(envelope.error!.code).toBe("BUDGET_EXCEEDED");
      expect(envelope.error!.next).toMatch(/^Send fewer statements/);
      expect(envelope.error!.next).toContain(MORE_BUDGET);
      expect(envelope.error!.next).not.toMatch(/--budget/);
    }
  });
});

describe("the warning for a result cut at the default limit", () => {
  const big = {
    match: /FROM big/,
    rows: Array.from({ length: 1001 }, (_, i) => ({ id: i })),
  };
  const cut = (ref: string, label: string) =>
    `${ref} (${label}) returned 1000 rows and was cut at the default limit of 1000, so a result built from it may be incomplete. Aggregate in SQL, set .opts({ limit }), or load the query with local.table, which is not cut.`;

  it("names a sql call that set no limit, on a fresh run, a resume and a replay", async () => {
    const dir = runsDir();
    const script =
      "export default async () => (await sql`SELECT id FROM big`.opts({ label: 'all ids' })).length";
    const first = await run(
      opts(script, fakeAdapter("db", [big]), { runsDir: dir }),
    );
    expect(first.envelope.result).toBe(1000);
    expect(first.envelope.evidence[0]!.truncated).toBe(true);
    expect(first.envelope.warnings).toEqual([cut("q1", "all ids")]);
    const resumed = await run(
      opts(script, fakeAdapter("db", [big]), {
        runsDir: dir,
        resume: first.envelope.run.id,
      }),
    );
    expect(resumed.envelope.evidence[0]!.cached).toBe(true);
    expect(resumed.envelope.warnings).toEqual([cut("q1", "all ids")]);
    const replayed = await run({
      ...opts(script, []),
      sources: {},
      runsDir: dir,
      replay: first.envelope.run.id,
    });
    expect(replayed.envelope.warnings).toEqual([cut("q1", "all ids")]);
  });

  it("is absent with .opts({ limit }), for catalog.sample and for a catalog call", async () => {
    const limited = await run(
      opts(
        "export default async () => (await sql`SELECT id FROM big`.opts({ limit: 5 })).length",
        fakeAdapter("db", [big]),
      ),
    );
    expect(limited.envelope.evidence[0]!.truncated).toBe(true);
    expect(limited.envelope.warnings).toEqual([]);

    // A null limit is the default limit, so the warning names it.
    const nullLimit = await run(
      opts(
        "export default async () => (await sql`SELECT id FROM big`.opts({ limit: null })).length",
        fakeAdapter("db", [big]),
      ),
    );
    expect(nullLimit.envelope.warnings).toEqual([
      cut("q1", "SELECT id FROM big"),
    ]);

    const sampled = await run(
      opts(
        "export default async () => (await catalog.sample('orders', 5)).length",
        fakeAdapter("db", [{ match: /orders/, rows: big.rows }]),
      ),
    );
    expect(sampled.envelope.result).toBe(5);
    expect(sampled.envelope.evidence.some((e) => e.truncated)).toBe(true);
    expect(sampled.envelope.warnings).toEqual([]);

    // A search is cut at its own limit of 50 rows, which the warning does not name.
    const many = fakeAdapter("db", []);
    many.catalog.tables = async () =>
      Array.from({ length: 60 }, (_, i) => ({
        schema: "public",
        name: `t_${i}`,
        kind: "table" as const,
        rows: 1,
      }));
    many.catalog.columns = async () => [];
    const searched = await run(
      opts(
        "export default async () => (await catalog.search('t_')).length",
        many,
      ),
    );
    expect(searched.exit).toBe(0);
    expect(searched.envelope.evidence[0]).toMatchObject({
      kind: "catalog",
      truncated: true,
    });
    expect(searched.envelope.warnings).toEqual([]);
  });
});

describe("a misspelled member or global", () => {
  it("lists a member's siblings", async () => {
    const { exit, envelope } = await run(
      opts(
        "export default async () => catalog.searh('x')",
        fakeAdapter("db", []),
      ),
    );
    expect(exit).toBe(1);
    expect(envelope.error!.code).toBe("SCRIPT_ERROR");
    expect(envelope.error!.message).toMatch(
      /catalog has no member searh\. Its members: .*search/,
    );
  });

  it("lists the members of sql, notes, local and budget too", async () => {
    for (const [expr, what] of [
      ["sql.idd", "sql"],
      ["notes.add", "notes"],
      ["local.tabel", "local"],
      ["budget.row", "budget"],
    ]) {
      const { envelope } = await run(
        opts(`export default async () => ${expr}`, fakeAdapter("db", [])),
      );
      expect(envelope.error!.message, expr).toMatch(
        new RegExp(`${what} has no member`),
      );
    }
  });

  it("gives an unknown global a next that lists the globals", async () => {
    const { exit, envelope } = await run(
      opts("export default async () => sqll`SELECT 1`", fakeAdapter("db", [])),
    );
    expect(exit).toBe(1);
    expect(envelope.error).toMatchObject({
      code: "SCRIPT_ERROR",
      see: "nf guide SCRIPT_ERROR",
    });
    expect(envelope.error!.message).toMatch(/^ReferenceError: .*sqll/);
    expect(envelope.error!.next).toBe(
      `Use a name the script defines or one of the globals: ${SCRIPT_GLOBALS.join(", ")}.`,
    );
  });

  it("tells a script that reads a source its run lacks to pass every source with --source", async () => {
    const { exit, envelope } = await run(
      opts(
        'export default async () => source("archive").sql`SELECT 1`',
        fakeAdapter("shop", []),
      ),
    );
    expect(exit).toBe(1);
    expect(envelope.error).toMatchObject({
      code: "SCRIPT_ERROR",
      message:
        "RangeError: source archive is not configured for this run. Configured: shop",
      next: 'A run has only the sources that --source names, or the first source in nf.yaml without it, so pass every source the script uses, the default first, such as --source shop,archive, and set meta.sources to "many". nf sources lists the sources nf.yaml configures.',
    });
  });

  it("tells nf run which sources nf.yaml has when the script names a source that nf.yaml lacks", async () => {
    // nf run passes this advice: --source only for a name that nf.yaml configures, so a misspelled name is not
    // sent to --source, where it would fail again.
    const missingSourceNext = configuredSourceNext(["shop", "archive"]);
    const lacks = async (name: string) =>
      (
        await run(
          opts(
            `export default async () => source("${name}").sql\`SELECT 1\``,
            fakeAdapter("shop", []),
            { missingSourceNext },
          ),
        )
      ).envelope.error;
    expect(await lacks("archve")).toMatchObject({
      code: "SCRIPT_ERROR",
      message:
        "RangeError: source archve is not configured for this run. Configured: shop",
      next: "nf.yaml has no source archve. Its sources: shop, archive.",
    });
    expect((await lacks("archive"))!.next).toMatch(
      /^A run has only the sources that --source names, .* --source shop,archive, /,
    );
  });

  it("keeps the generic next for a RangeError the script makes itself", async () => {
    // A field named source on the script's own error is advice only when the run lacks that source.
    const { envelope } = await run(
      opts(
        'export default async () => { const e = new RangeError("mine"); e.source = "shop"; throw e; }',
        fakeAdapter("shop", []),
      ),
    );
    expect(envelope.error!.next).toBe(
      "Fix the script at the line that at.line gives, using the exception's name and message.",
    );
  });

  it("explains a source used as a tag", async () => {
    for (const expr of ['source("shop")', "sources[0]"]) {
      const { exit, envelope } = await run(
        opts(
          `export default async () => ${expr}\`SELECT 1\``,
          fakeAdapter("shop", []),
        ),
      );
      expect(exit, expr).toBe(1);
      expect(envelope.error, expr).toMatchObject({
        code: "SCRIPT_ERROR",
        message:
          'TypeError: source("shop") is not a tag: query the source with source("shop").sql`SELECT ...`',
      });
    }
  });

  it("keeps a source's members, identity and JSON form now that it can be called", async () => {
    const { envelope } = await run(
      opts(
        `export default async () => ({
          keys: Object.keys(source("shop")),
          same: source("shop") === sources[0],
          name: source("shop").name,
          json: JSON.parse(JSON.stringify(sources[0])),
          frozen: Object.isFrozen(source("shop")),
        })`,
        fakeAdapter("shop", []),
      ),
    );
    const r = envelope.result as Record<string, unknown>;
    expect(r.keys).toEqual(["name", "card", "sql", "catalog", "notes"]);
    expect(r.same).toBe(true);
    expect(r.name).toBe("shop");
    expect(r.frozen).toBe(true);
    expect(Object.keys(r.json as object)).toEqual([
      "name",
      "card",
      "catalog",
      "notes",
    ]);
  });

  it("lists exactly the globals the prelude defines", async () => {
    const prelude = readFileSync(
      new URL("../../src/runtime/prelude.js", import.meta.url),
      "utf8",
    );
    const block = prelude.slice(
      prelude.indexOf("const globals = {"),
      prelude.indexOf("\n  };", prelude.indexOf("const globals = {")),
    );
    const defined = [...block.matchAll(/^ {4}(\w+)[:,(]/gm)].map((m) => m[1]);
    expect([...defined].sort()).toEqual([...SCRIPT_GLOBALS].sort());
    const { envelope } = await run(
      opts(
        `export default async () => ${JSON.stringify(SCRIPT_GLOBALS)}.filter((n) => typeof globalThis[n] === "undefined")`,
        fakeAdapter("db", []),
      ),
    );
    expect(envelope.result).toEqual([]);
  });
});

describe("NO_CONFIG", () => {
  const saved = process.env.NF_CONFIG;
  afterEach(() => {
    if (saved === undefined) delete process.env.NF_CONFIG;
    else process.env.NF_CONFIG = saved;
  });

  it("gives a minimal nf.yaml for one PostgreSQL source when no file was named", () => {
    delete process.env.NF_CONFIG;
    // An empty folder in the system's temporary folder, which is in no repository, so that discovery reads only
    // this folder and finds no nf.yaml, both when it walks up and when it reads one folder, as nf mcp does.
    const empty = mkdtempSync(join(tmpdir(), "nf-hints-noconfig-"));
    const cwd = process.cwd();
    for (const opts of [{}, { walk: false }]) {
      let error: unknown;
      try {
        process.chdir(empty);
        findConfig(undefined, opts);
      } catch (e) {
        error = e;
      } finally {
        process.chdir(cwd);
      }
      expect(error).toBeInstanceOf(UsageError);
      const e = error as UsageError;
      expect(e.code).toBe("NO_CONFIG");
      expect(e.next).toMatch(/^Stop and tell the person what the message says/);
      const yaml = parse(e.next!.slice(e.next!.indexOf("sources:"))) as {
        sources: Record<string, Record<string, unknown>>;
      };
      const [source] = Object.values(yaml.sources);
      expect(source).toMatchObject({
        type: "postgres",
        password: "${NF_READER_PASSWORD}",
      });
    }
  });

  it("prints that advice, with the minimal nf.yaml, in the failure document of the built nf", () => {
    const { NF_CONFIG: _, ...env } = process.env;
    const empty = mkdtempSync(join(tmpdir(), "nf-hints-noconfig-cli-"));
    const cli = fileURLToPath(
      new URL("../../dist/src/cli/main.js", import.meta.url),
    );
    const r = spawnSync(process.execPath, [cli, "run", "x.ts"], {
      cwd: empty,
      encoding: "utf8",
      env,
    });
    expect(r.status).toBe(2);
    const doc = JSON.parse(r.stdout) as {
      ok: boolean;
      error: { code: string; next: string; see: string };
    };
    expect(doc).toMatchObject({
      ok: false,
      error: { code: "NO_CONFIG", see: "nf guide NO_CONFIG" },
    });
    expect(doc.error.next).toMatch(
      /^Stop and tell the person what the message says/,
    );
    const yaml = parse(
      doc.error.next.slice(doc.error.next.indexOf("sources:")),
    ) as { sources: Record<string, Record<string, unknown>> };
    expect(Object.values(yaml.sources)[0]).toMatchObject({
      type: "postgres",
      password: "${NF_READER_PASSWORD}",
    });
  });

  it("keeps the table's advice for a file named with --config", () => {
    try {
      findConfig(join(tmp, "nope.yaml"));
      expect.unreachable();
    } catch (e) {
      expect((e as UsageError).next).toBeUndefined();
    }
  });
});
