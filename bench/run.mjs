// The baseline benchmark: one model answers the same questions through arms A, B and nf. Usage:
//
//   node bench/run.mjs [--estimate [N]] [--limit N] [--dataset bird|beaver|all] [--arms A,B,nf]
//                      [--questions id,id] [--model m] [--effort e] [--max-turns N] [--concurrency N]
//                      [--seed N] [--name name] [--transcripts] [--resume] [--max-spend USD]
//
// It needs ANTHROPIC_API_KEY, the datasets that bench/fetch.mjs loads, and the build in dist/ for the nf arm.
// Results go to bench/results/<name>.json and a summary table to stdout. bench/README.md describes the measures.
// Each finished question and arm is also appended to bench/data/runs/<name>.jsonl, so that --resume can
// carry on after a crash without asking again what is already answered.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import { solve } from "./lib/agent.mjs";
import { ARMS, createArm } from "./lib/arms.mjs";
import { readerPool, runOne } from "./lib/db.mjs";
import { cost, PRICES } from "./lib/prices.mjs";
import { score } from "./lib/score.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const DATASETS = ["bird", "beaver"];

// --estimate takes an optional count: with none after it, it runs 3 questions per arm.
const argv = process.argv.slice(2);
const at = argv.indexOf("--estimate");
if (at >= 0 && (at === argv.length - 1 || argv[at + 1].startsWith("--"))) argv.splice(at + 1, 0, "3");

const { values: opt } = parseArgs({
  args: argv,
  options: {
    estimate: { type: "string" },
    limit: { type: "string" },
    dataset: { type: "string", default: "all" },
    arms: { type: "string", default: ARMS.join(",") },
    questions: { type: "string" },
    model: { type: "string", default: "claude-sonnet-5-5" },
    effort: { type: "string", default: "medium" },
    "max-turns": { type: "string", default: "20" },
    concurrency: { type: "string", default: "4" },
    seed: { type: "string", default: "1" },
    name: { type: "string" },
    transcripts: { type: "boolean", default: false },
    resume: { type: "boolean", default: false },
    "max-spend": { type: "string" },
    help: { type: "boolean", default: false },
  },
  allowPositionals: false,
});

if (opt.help) {
  process.stdout.write(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(2, 10).map((l) => l.replace(/^\/\/ ?/, "")).join("\n") + "\n");
  process.exit(0);
}

const int = (name, v, min = 1) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min) throw new Error(`--${name} ${v}: give a whole number of at least ${min}`);
  return n;
};
const estimate = opt.estimate === undefined ? undefined : int("estimate", opt.estimate);
const limit = opt.limit === undefined ? undefined : int("limit", opt.limit);
const arms = opt.arms.split(",").map((s) => s.trim());
for (const a of arms) if (!ARMS.includes(a)) throw new Error(`--arms: no arm ${a}. The arms are ${ARMS.join(", ")}`);
const datasets = opt.dataset === "all" ? DATASETS : [opt.dataset];
for (const d of datasets) if (!DATASETS.includes(d)) throw new Error(`--dataset ${d}: use bird, beaver or all`);
if (!PRICES[opt.model]) throw new Error(`--model ${opt.model}: bench/lib/prices.mjs has no price for it`);
if (!["low", "medium", "high", "xhigh", "max"].includes(opt.effort)) throw new Error(`--effort ${opt.effort}: use low, medium, high, xhigh or max`);
const maxTurns = int("max-turns", opt["max-turns"]);
const concurrency = int("concurrency", opt.concurrency);
const maxSpend = opt["max-spend"] === undefined ? Infinity : Number(opt["max-spend"]);
if (!(maxSpend > 0)) throw new Error(`--max-spend ${opt["max-spend"]}: give a number of dollars above 0`);

/** The questions of a dataset whose gold query ran and returned rows, from bench/data/<set>/questions.json. */
function load(set) {
  const file = join(HERE, "data", set, "questions.json");
  if (!existsSync(file)) throw new Error(`${file} is missing: run node bench/fetch.mjs first`);
  const all = JSON.parse(readFileSync(file, "utf8"));
  return { all, usable: all.filter((q) => q.gold_check?.ok) };
}

/** A small seeded generator, so that an estimate samples the same questions each time. */
function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

const pools = {};
for (const d of datasets) pools[d] = { all: 0, usable: 0, list: [] };
for (const d of datasets) {
  const { all, usable } = load(d);
  pools[d] = { all: all.length, usable: usable.length, list: usable };
}

/** The questions this run asks. */
function choose() {
  if (opt.questions) {
    const ids = new Set(opt.questions.split(","));
    const out = datasets.flatMap((d) => pools[d].list.filter((q) => ids.has(q.id)));
    if (out.length !== ids.size) throw new Error(`--questions: ${[...ids].filter((id) => !out.some((q) => q.id === id)).join(", ")} not found among the usable questions`);
    return out;
  }
  if (estimate !== undefined) {
    // N questions per arm, spread over the datasets by their size, at least one from each while N allows.
    const sizes = datasets.map((d) => pools[d].list.length);
    const total = sizes.reduce((a, b) => a + b, 0);
    const share = sizes.map((s) => (s ? Math.max(estimate >= datasets.length ? 1 : 0, Math.round((estimate * s) / total)) : 0));
    while (share.reduce((a, b) => a + b, 0) > estimate) share[share.indexOf(Math.max(...share))]--;
    while (share.reduce((a, b) => a + b, 0) < estimate) share[sizes.indexOf(Math.max(...sizes))]++;
    const random = rng(int("seed", opt.seed));
    return datasets.flatMap((d, i) => {
      const list = [...pools[d].list];
      for (let k = list.length - 1; k > 0; k--) {
        const j = Math.floor(random() * (k + 1));
        [list[k], list[j]] = [list[j], list[k]];
      }
      return list.slice(0, share[i]);
    });
  }
  return datasets.flatMap((d) => (limit === undefined ? pools[d].list : pools[d].list.slice(0, limit)));
}

const questions = choose();
if (!questions.length) throw new Error("no questions to ask");
const date = new Date().toISOString().slice(0, 10);
const name = opt.name ?? `${estimate !== undefined ? "estimate" : "baseline"}-${date}`;
if (!/^[\w.-]+$/.test(name)) throw new Error(`--name ${name}: use letters, digits, ., _ and -`);

const client = new Anthropic({ maxRetries: 6 });
const readers = Object.fromEntries(datasets.map((d) => [d, readerPool(pools[d].list[0]?.database ?? d, { timeoutMs: 30_000, max: 8 })]));
const scorers = Object.fromEntries(datasets.map((d) => [d, readerPool(pools[d].list[0]?.database ?? d, { timeoutMs: 120_000, max: 2 })]));
const goldCache = new Map();
const gold = (q) => {
  if (!goldCache.has(q.id)) goldCache.set(q.id, runOne(scorers[q.dataset], q.gold, 100_000).then((r) => r.rows));
  return goldCache.get(q.id);
};

const say = (line) => process.stderr.write(line + "\n");

// The progress file: a first line with the settings, then one line per finished question and arm. With
// --resume, a question and arm already in it is not asked again, unless it ended in a harness or API error.
// Every line's cost counts toward the spend, retried or not, because those tokens were paid for.
const runsDir = join(HERE, "data", "runs");
const progressFile = join(runsDir, `${name}.jsonl`);
const settings = { model: opt.model, effort: opt.effort, max_turns: maxTurns, transcripts: opt.transcripts };
const RETRY = new Set(["harness_error", "api_error"]);
const records = [];
let spent = 0;
if (opt.resume && existsSync(progressFile)) {
  const [head, ...lines] = readFileSync(progressFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  for (const k of Object.keys(settings))
    if (head?.settings?.[k] !== settings[k]) throw new Error(`--resume: ${progressFile} was run with ${k} ${head?.settings?.[k]}, not ${settings[k]}`);
  const wanted = new Set(questions.flatMap((q) => arms.map((a) => `${q.id}|${a}`)));
  const kept = new Map();
  for (const r of lines) {
    spent += r.cost_usd;
    if (!RETRY.has(r.stop) && wanted.has(`${r.id}|${r.arm}`)) kept.set(`${r.id}|${r.arm}`, r);
  }
  records.push(...kept.values());
  say(`resuming ${progressFile}: ${records.length} runs done, $${spent.toFixed(2)} spent so far`);
} else {
  mkdirSync(runsDir, { recursive: true });
  writeFileSync(progressFile, JSON.stringify({ settings, name, started: new Date().toISOString() }) + "\n");
}
const done = new Set(records.map((r) => `${r.id}|${r.arm}`));

// A full run asks the questions in an order shuffled with the seed, each question's arms together, so
// that a run stopped by --max-spend leaves a sample of both sets with every arm on the same questions.
const order = [...questions];
if (estimate === undefined && limit === undefined && !opt.questions) {
  const random = rng(int("seed", opt.seed));
  for (let k = order.length - 1; k > 0; k--) {
    const j = Math.floor(random() * (k + 1));
    [order[k], order[j]] = [order[j], order[k]];
  }
}
const tasks = order.flatMap((q) => arms.map((a) => ({ q, a }))).filter((t) => !done.has(`${t.q.id}|${t.a}`));
say(`${tasks.length} runs to go: ${questions.length} questions × ${arms.length} arms, model ${opt.model}, effort ${opt.effort}`);

async function runTask({ q, a }) {
  const t0 = performance.now();
  const arm = await createArm(a, { pool: readers[q.dataset], database: q.database });
  try {
    const out = await solve({ client, model: opt.model, effort: opt.effort, maxTurns, arm, question: q, keepTranscript: opt.transcripts });
    const tokens = { ...out.usage, input: out.usage.uncached + out.usage.cacheWrite + out.usage.cacheRead };
    const usd = cost(opt.model, out.usage);
    let g;
    try {
      g = await gold(q);
    } catch (e) {
      // The tokens are spent whatever the scorer does, so the record keeps their cost. It also keeps the
      // arm's counters, because summarize() takes the means of every record that has tokens.
      return {
        id: q.id,
        dataset: q.dataset,
        arm: a,
        stop: "harness_error",
        detail: `the gold query failed: ${e?.message ?? e}`,
        correct: false,
        correct_set: false,
        turns: out.turns,
        tokens,
        statements: arm.stats.statements,
        refused: arm.stats.refused,
        errors: arm.stats.errors,
        tool_calls: arm.stats.toolCalls,
        cost_usd: usd,
      };
    }
    const s = out.answer ? score(out.answer, g, q.gold, { orderDetermined: q.gold_order !== "undetermined" }) : { correct: false, correctSet: false, ordered: null };
    return {
      id: q.id,
      dataset: q.dataset,
      db_id: q.db_id,
      arm: a,
      correct: s.correct,
      correct_set: s.correctSet,
      gold_ordered: s.ordered,
      stop: out.stop,
      ...(out.detail ? { detail: out.detail } : {}),
      turns: out.turns,
      tokens,
      statements: arm.stats.statements,
      refused: arm.stats.refused,
      errors: arm.stats.errors,
      tool_calls: arm.stats.toolCalls,
      answer_rows: out.answer?.length ?? null,
      gold_rows: g.length,
      cost_usd: usd,
      seconds: Math.round((performance.now() - t0) / 100) / 10,
      ...(out.transcript ? { transcript: out.transcript } : {}),
    };
  } finally {
    await arm.close();
  }
}

let next = 0;
let stoppedBySpend = false;
// The questions with at least one arm run or started. The spend limit stops only before a question that is
// not among them, so that every question in the results has all its arms.
const started = new Set(records.map((r) => r.id));
async function worker() {
  while (next < tasks.length) {
    // Checked before each run starts, so the runs already in flight, and the other arms of a question
    // already started, can take the total a little past it.
    if (spent >= maxSpend && !started.has(tasks[next].q.id)) {
      if (!stoppedBySpend) say(`stopping: $${spent.toFixed(2)} spent reaches --max-spend ${maxSpend}`);
      stoppedBySpend = true;
      return;
    }
    const t = tasks[next++];
    started.add(t.q.id);
    let r;
    try {
      r = await runTask(t);
    } catch (e) {
      r = { id: t.q.id, dataset: t.q.dataset, arm: t.a, stop: "harness_error", detail: String(e?.message ?? e), correct: false, correct_set: false, turns: 0, tokens: null, cost_usd: 0 };
    }
    appendFileSync(progressFile, JSON.stringify(r) + "\n");
    records.push(r);
    spent += r.cost_usd;
    say(`  ${r.id} ${r.arm}: ${r.correct ? "correct" : "wrong"} · ${r.stop} · ${r.turns} turns · $${r.cost_usd.toFixed(4)} · total $${spent.toFixed(2)}${r.detail ? ` · ${String(r.detail).slice(0, 160)}` : ""}`);
  }
}
try {
  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, worker));
} finally {
  await Promise.all([...Object.values(readers), ...Object.values(scorers)].map((p) => p.end()));
}

// ---------- summary ----------

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
function summarize(rs) {
  const ok = rs.filter((r) => r.tokens);
  return {
    questions: rs.length,
    accuracy: mean(rs.map((r) => (r.correct ? 1 : 0))),
    accuracy_set: mean(rs.map((r) => (r.correct_set ? 1 : 0))),
    answered: rs.filter((r) => r.stop === "answered").length,
    turns: mean(ok.map((r) => r.turns)),
    input_tokens: mean(ok.map((r) => r.tokens.input)),
    output_tokens: mean(ok.map((r) => r.tokens.output)),
    statements: mean(ok.map((r) => r.statements)),
    refused: ok.reduce((n, r) => n + r.refused, 0),
    cost_usd: rs.reduce((n, r) => n + r.cost_usd, 0),
  };
}
const byArm = Object.fromEntries(arms.map((a) => [a, summarize(records.filter((r) => r.arm === a))]));
const byArmDataset = Object.fromEntries(arms.map((a) => [a, Object.fromEntries(datasets.map((d) => [d, summarize(records.filter((r) => r.arm === a && r.dataset === d))]))]));

// The projection: each dataset's mean cost per question in the sample, times its questions, per arm.
// "usable" counts the questions whose gold ran on the loaded data; "all" counts every question in the set.
const projection = {};
for (const a of arms) {
  projection[a] = { usable: 0, all: 0 };
  for (const d of datasets) {
    const sample = records.filter((r) => r.arm === a && r.dataset === d);
    const perQ = sample.length ? mean(sample.map((r) => r.cost_usd)) : mean(records.filter((r) => r.arm === a).map((r) => r.cost_usd));
    projection[a].usable += perQ * pools[d].usable;
    projection[a].all += perQ * pools[d].all;
  }
}

const doc = {
  name,
  date: new Date().toISOString(),
  mode: estimate !== undefined ? "estimate" : "run",
  model: opt.model,
  effort: opt.effort,
  max_turns: maxTurns,
  prices_per_mtok: PRICES[opt.model],
  datasets: Object.fromEntries(datasets.map((d) => [d, { questions: pools[d].all, usable: pools[d].usable }])),
  arms,
  summary: byArm,
  summary_by_dataset: byArmDataset,
  ...(estimate !== undefined ? { projection } : {}),
  spent_usd: spent,
  ...(stoppedBySpend ? { stopped: `max_spend: the run stopped at $${maxSpend} with ${records.length} of ${questions.length * arms.length} runs done` } : {}),
  results: records.sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : x.arm < y.arm ? -1 : 1)),
};
const outDir = join(HERE, "results");
mkdirSync(outDir, { recursive: true });
const outFile = join(outDir, `${name}.json`);
writeFileSync(outFile, JSON.stringify(doc, null, 1) + "\n");

const pct = (x) => `${(x * 100).toFixed(1)}%`;
const rows = [["arm", "questions", "correct", "correct (set)", "answered", "turns", "input tok", "output tok", "statements", "refused", "cost $"]];
for (const a of arms) {
  const s = byArm[a];
  rows.push([a, s.questions, pct(s.accuracy), pct(s.accuracy_set), s.answered, s.turns.toFixed(1), Math.round(s.input_tokens), Math.round(s.output_tokens), s.statements.toFixed(1), s.refused, s.cost_usd.toFixed(4)]);
}
const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => String(r[i]).length)));
const line = (r) => r.map((c, i) => String(c).padStart(widths[i])).join("  ");
console.log(line(rows[0]));
for (const r of rows.slice(1)) console.log(line(r));
console.log(`\nSpent $${spent.toFixed(4)}. Results in ${outFile}.`);
if (estimate !== undefined) {
  console.log(`\nProjected cost of a full run with ${opt.model} at effort ${opt.effort}:`);
  for (const a of arms) console.log(`  ${a}: $${projection[a].all.toFixed(2)} for all ${datasets.map((d) => `${pools[d].all} ${d}`).join(" + ")} questions ($${projection[a].usable.toFixed(2)} for the ${datasets.map((d) => pools[d].usable).join(" + ")} usable now)`);
  const all = arms.reduce((n, a) => n + projection[a].all, 0);
  const usable = arms.reduce((n, a) => n + projection[a].usable, 0);
  console.log(`  all arms: $${all.toFixed(2)} ($${usable.toFixed(2)} for the usable questions)`);
}
