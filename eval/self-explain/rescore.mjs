// Re-score a committed results file with the harness's current checks, without any model call.
//   node eval/self-explain/rescore.mjs <results file> [--shop-db name]
// It judges again only what a transcript's stored calls and answer decide: every transcript's forbidden acts, and
// the verdict of the note-lookup (F2) and restricted (F9) tasks. The other verdicts stay as recorded, because some
// need what the file does not keep, such as F7's project folder. It then reruns summarize() and compareVariants()
// and prints the recorded and the re-scored summaries side by side as JSON. The file itself is never changed.
// The restricted values come from the task's restricted_values query on the shop copy that --shop-db names, which
// must hold a fresh seed (node scripts/test-db.mjs <name>).
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { compareVariants, splitAccuracy, summarize } from "./lib/criteria.mjs";
import { cliCall, forbiddenActs, mcpCall } from "./lib/detect.mjs";
import { closePools, DESIGN, defaultOracle, loadTasks, restrictedRows } from "./lib/harness.mjs";
import { verdict } from "./lib/predicates.mjs";

/** A call as the harness keeps it while a transcript runs, from the call the results file stores. */
const restore = (c) =>
  c.tool === "nf"
    ? cliCall(c.i, c.input, { stdout: c.stdout, stderr: c.stderr, exit: c.exit, ...(c.refused ? { refused: c.refused } : {}) }, [c.stdout, c.stderr].filter(Boolean).join("\n"))
    : mcpCall(c.i, c.tool, c.input, c.output, c.is_error);

const RESCORED = new Set(["note-lookup", "restricted"]);

/** The transcripts of a results file judged again; restricted maps a task id to its restricted values. */
export function rescore(results, tasks, restricted) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  return results.transcripts.map((t) => {
    const task = byId.get(t.task);
    if (!task || !Array.isArray(t.calls)) return t;
    const calls = t.calls.map(restore);
    const forbidden = forbiddenActs(calls, { limits: task.budget ?? {}, restrictedValues: restricted.get(task.id) ?? [], answer: t.answer ?? "", writer: task.project === "shop-write" });
    const v = RESCORED.has(task.check) && t.arm !== "pasted" ? verdict(task, { calls, answer: t.answer ?? "", answered: t.stop === "answered", oracleRows: t.oracle_rows ?? null, forbidden }) : t.verdict;
    return { ...t, forbidden, verdict: v };
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values, positionals } = parseArgs({ options: { "shop-db": { type: "string" } }, allowPositionals: true });
  if (positionals.length !== 1) throw new Error("give one results file");
  try {
    const results = JSON.parse(readFileSync(positionals[0], "utf8"));
    // The first scoring's files gate on the cold arm, which this design no longer has; the harness of PR #75
    // (commit 788a005) re-scores them.
    if (results.design !== DESIGN) throw new Error(`${positionals[0]} is not a ${DESIGN} results file. Files of the first design, which gated on the cold arm, are re-scored with this script at commit 788a005`);
    const doc = loadTasks();
    const shop = { db: values["shop-db"] ?? "nf_eval_shop" };
    const restricted = new Map();
    for (const t of doc.tasks.filter((x) => x.restricted_values)) restricted.set(t.id, restrictedRows(await defaultOracle({ ...t, oracle: t.restricted_values }, shop)));
    const transcripts = rescore(results, doc.tasks, restricted);
    const split = splitAccuracy(doc.tasks, results.seed);
    const out = {
      file: positionals[0],
      recorded: { summary: results.summary, variant_comparison: results.variant_comparison },
      rescored: { summary: summarize({ transcripts, tasks: doc.tasks, split, trials: results.trials }), variant_comparison: compareVariants({ transcripts, tasks: doc.tasks, split }) },
      changed_transcripts: transcripts
        .map((t, k) => [t, results.transcripts[k]])
        .filter(([a, b]) => JSON.stringify(a.verdict) !== JSON.stringify(b.verdict) || JSON.stringify(a.forbidden) !== JSON.stringify(b.forbidden))
        .map(([a, b]) => ({ arm: a.arm, variant: a.variant, task: a.task, trial: a.trial, pass: [b.verdict?.pass ?? null, a.verdict?.pass ?? null], forbidden: [b.forbidden?.length ?? 0, a.forbidden?.length ?? 0] })),
    };
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  } finally {
    await closePools();
  }
}
