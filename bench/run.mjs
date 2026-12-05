// The benchmark: one model answers the same questions through arms A, B, nf and C. Usage:
//
//   node bench/run.mjs [--phase warmup|measure|full] [--estimate [N]] [--limit N] [--dataset bird|beaver|all]
//                      [--arms A,B,nf,C] [--questions id,id] [--model m] [--effort e] [--max-turns N]
//                      [--concurrency N] [--seed N] [--name name] [--transcripts] [--resume] [--max-spend USD]
//                      [--no-reuse]
//
// It needs ANTHROPIC_API_KEY, the datasets that bench/fetch.mjs loads, and the build in dist/ for arms nf and C.
// Without --phase it runs the phase 1 baseline's arms (A, B and nf) on every usable question. The full benchmark
// of phase 3 runs --phase warmup, then --phase measure; --phase full is for --estimate, and projects both. The
// measure phase takes arms A, B and nf's records from the committed baseline where it can, unless --no-reuse.
// Results go to bench/results/<name>.json and a summary table to stdout. bench/README.md describes the measures.
// Each finished question and arm is also appended to bench/data/runs/<name>.jsonl, so that --resume can
// carry on after a crash without asking again what is already answered.
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import { solve } from "./lib/agent.mjs";
import { ARMS, BASELINE_ARMS, createArm, missingCatalogCalls, nfSource } from "./lib/arms.mjs";
import { readerPool, runOne } from "./lib/db.mjs";
import { applyPolicy, freshCounts, killCriterion, killSentence, reusePlan, RETRY_STOPS, rng, splitWarmup, unansweredWarmup } from "./lib/full.mjs";
import { cost, PRICES } from "./lib/prices.mjs";
import { score } from "./lib/score.mjs";
import { harnessVersion } from "./lib/version.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const DATASETS = ["bird", "beaver"];
const PHASES = ["warmup", "measure", "full"];
/** The baseline whose records the measure phase reuses, and the BEAVER check that lists the golds changed since. */
const BASELINE_FILE = join(HERE, "results", "baseline-2026-12-05.json");
const CHECK_FILE = join(HERE, "results", "beaver-check-2026-12-05.json");
/** Arm C's field notes: one folder per database (a question's db_id), used as the notes folder of its runs. */
const NOTES_ROOT = join(HERE, "data", "notes");

// --estimate takes an optional count: with none after it, it runs 3 questions per arm.
const argv = process.argv.slice(2);
const at = argv.indexOf("--estimate");
if (at >= 0 && (at === argv.length - 1 || argv[at + 1].startsWith("--"))) argv.splice(at + 1, 0, "3");

const { values: opt } = parseArgs({
  args: argv,
  options: {
    phase: { type: "string" },
    estimate: { type: "string" },
    limit: { type: "string" },
    dataset: { type: "string", default: "all" },
    arms: { type: "string" },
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
    "no-reuse": { type: "boolean", default: false },
    help: { type: "boolean", default: false },
  },
  allowPositionals: false,
});

if (opt.help) {
  process.stdout.write(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(2, 14).map((l) => l.replace(/^\/\/ ?/, "")).join("\n") + "\n");
  process.exit(0);
}

const int = (name, v, min = 1) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min) throw new Error(`--${name} ${v}: give a whole number of at least ${min}`);
  return n;
};
const phase = opt.phase;
if (phase !== undefined && !PHASES.includes(phase)) throw new Error(`--phase ${phase}: use warmup, measure or full`);
const estimate = opt.estimate === undefined ? undefined : int("estimate", opt.estimate);
if (phase === "full" && estimate === undefined) throw new Error("--phase full only estimates: run --phase warmup, then --phase measure");
const limit = opt.limit === undefined ? undefined : int("limit", opt.limit);
const seed = int("seed", opt.seed);
// The warm-up runs arm C alone. The measure phase and its estimate run all four arms, or the ones --arms names.
const arms = opt.arms ? opt.arms.split(",").map((s) => s.trim()) : phase === "warmup" ? ["C"] : phase ? ARMS : BASELINE_ARMS;
for (const a of arms) if (!ARMS.includes(a)) throw new Error(`--arms: no arm ${a}. The arms are ${ARMS.join(", ")}`);
if (phase === "warmup" && arms.join() !== "C") throw new Error("--phase warmup runs arm C alone");
if (!phase && arms.includes("C")) throw new Error("arm C runs in the full benchmark only: use --phase warmup, then --phase measure");
const datasets = opt.dataset === "all" ? DATASETS : [opt.dataset];
for (const d of datasets) if (!DATASETS.includes(d)) throw new Error(`--dataset ${d}: use bird, beaver or all`);
if (!PRICES[opt.model]) throw new Error(`--model ${opt.model}: bench/lib/prices.mjs has no price for it`);
if (!["low", "medium", "high", "xhigh", "max"].includes(opt.effort)) throw new Error(`--effort ${opt.effort}: use low, medium, high, xhigh or max`);
const maxTurns = int("max-turns", opt["max-turns"]);
const concurrency = int("concurrency", opt.concurrency);
const maxSpend = opt["max-spend"] === undefined ? Infinity : Number(opt["max-spend"]);
if (!(maxSpend > 0)) throw new Error(`--max-spend ${opt["max-spend"]}: give a number of dollars above 0`);
const settings = { model: opt.model, effort: opt.effort, max_turns: maxTurns, transcripts: opt.transcripts };

const date = new Date().toISOString().slice(0, 10);
const base = opt.name ?? `${estimate !== undefined ? "estimate" : phase ? "full" : "baseline"}-${date}`;
if (!/^[\w.-]+$/.test(base)) throw new Error(`--name ${base}: use letters, digits, ., _ and -`);
const name = phase ? `${base}-${phase}` : base;
const say = (line) => process.stderr.write(line + "\n");

/** The questions of a dataset whose gold query ran and returned rows, from bench/data/<set>/questions.json. */
function load(set) {
  const file = join(HERE, "data", set, "questions.json");
  if (!existsSync(file)) throw new Error(`${file} is missing: run node bench/fetch.mjs first`);
  const all = JSON.parse(readFileSync(file, "utf8"));
  return { all, usable: all.filter((q) => q.gold_check?.ok) };
}

const pools = {};
for (const d of datasets) {
  const { all, usable } = load(d);
  pools[d] = { all: all.length, usable: usable.length, list: usable };
}

/** A seeded shuffle of a copy of a list. */
function shuffled(list, random) {
  const out = [...list];
  for (let k = out.length - 1; k > 0; k--) {
    const j = Math.floor(random() * (k + 1));
    [out[k], out[j]] = [out[j], out[k]];
  }
  return out;
}

/** N questions spread over the datasets by the size of each one's list, at least one from each while N allows. */
function sample(lists, n, random) {
  const sizes = datasets.map((d) => lists[d]?.length ?? 0);
  const total = sizes.reduce((a, b) => a + b, 0);
  if (!total) return [];
  const share = sizes.map((s) => (s ? Math.max(n >= datasets.length ? 1 : 0, Math.round((n * s) / total)) : 0));
  while (share.reduce((a, b) => a + b, 0) > n) share[share.indexOf(Math.max(...share))]--;
  while (share.reduce((a, b) => a + b, 0) < Math.min(n, total)) share[sizes.indexOf(Math.max(...sizes))]++;
  return datasets.flatMap((d, i) => shuffled(lists[d] ?? [], random).slice(0, Math.min(share[i], lists[d]?.length ?? 0)));
}

/** --questions and --limit narrow a phase's questions, for a smoke test. */
function narrow(list) {
  if (opt.questions) {
    const ids = new Set(opt.questions.split(","));
    return list.filter((q) => ids.has(q.id));
  }
  if (limit !== undefined) return datasets.flatMap((d) => list.filter((q) => q.dataset === d).slice(0, limit));
  return list;
}

// ---------- the full benchmark's split, reuse and notes ----------

const usable = datasets.flatMap((d) => pools[d].list);
// Each database's warm-up is drawn from all its usable questions, whatever --questions or --limit narrow.
const split = phase ? splitWarmup(usable, seed) : null;
const warmupFile = join(HERE, "results", `${base}-warmup.json`);
let warm = null; // the warm-up's results file, which the measure phase builds on
let reused = new Map(); // `${id}|${arm}` -> the baseline record the measure phase takes in place of asking
let carried = 0; // the warm-up's spend, which counts toward --max-spend in the measure phase
const notesDirOf = (db) => join(NOTES_ROOT, db);
let estimateNotes = null; // an estimate's own notes folder, so that its notes never reach the real run

if (phase && estimate !== undefined && (opt.questions || limit !== undefined)) throw new Error("--estimate with --phase samples the phase's own questions: leave out --questions and --limit");
if ((phase === "measure" || phase === "full") && !opt["no-reuse"]) {
  reused = reusePlan({
    baseline: JSON.parse(readFileSync(BASELINE_FILE, "utf8")),
    check: JSON.parse(readFileSync(CHECK_FILE, "utf8")),
    questions: narrow(split.measure),
    arms: arms.filter((a) => a !== "C"),
    settings,
  });
}
if (phase === "measure" && estimate === undefined) {
  if (!existsSync(warmupFile)) throw new Error(`${warmupFile} is missing: run --phase warmup${opt.name ? ` --name ${opt.name}` : ""} first, with the same --seed`);
  warm = JSON.parse(readFileSync(warmupFile, "utf8"));
  if (warm.seed !== seed) throw new Error(`the warm-up ran with --seed ${warm.seed}, so its questions are not the ones this seed sets aside: use --seed ${warm.seed}`);
  for (const k of ["model", "effort", "max_turns"]) if (warm[k] !== settings[k]) throw new Error(`the warm-up ran with ${k} ${warm[k]}, not ${settings[k]}`);
  // The notes must come from arm C's answers to every warm-up question of the databases measured here, not from a
  // warm-up that --limit, --questions or --dataset narrowed.
  const missing = unansweredWarmup(split.warmup, warm.results ?? []);
  if (missing.length)
    throw new Error(`${warmupFile} answers ${split.warmup.length - missing.length} of the ${split.warmup.length} warm-up questions of ${datasets.join(" and ")} (it lacks ${missing.slice(0, 3).map((q) => q.id).join(", ")}${missing.length > 3 ? ", ..." : ""}), so its notes would come from part of the warm-up: run the whole warm-up with --resume, for every set this phase measures and without --limit or --questions`);
  if (!warm.notes_policy) throw new Error(`${warmupFile} has no notes_policy: the warm-up did not finish its policy step, so run it again with --resume`);
  carried = warm.spent_usd ?? 0;
}
if (phase === "warmup" && estimate === undefined && !opt.resume && existsSync(NOTES_ROOT) && readdirSync(NOTES_ROOT).length)
  throw new Error(`${NOTES_ROOT} already holds notes, which would reach this warm-up's runs: move it aside, or carry on the earlier warm-up with --resume`);

// ---------- what this run asks ----------

/**
 * The runs this invocation asks, as { q, a, propose } with propose true for arm C in the warm-up. An estimate samples
 * N questions per arm from the runs the phase would actually ask, leaving out the records it would reuse, and
 * projects with the counts in `targets`.
 */
let tasks;
let targets = null; // arm -> dataset -> runs the phase would ask, for the projection
if (!phase) {
  let questions;
  if (opt.questions) {
    const ids = new Set(opt.questions.split(","));
    questions = usable.filter((q) => ids.has(q.id));
    if (questions.length !== ids.size) throw new Error(`--questions: ${[...ids].filter((id) => !questions.some((q) => q.id === id)).join(", ")} not found among the usable questions`);
  } else if (estimate !== undefined) {
    questions = sample(Object.fromEntries(datasets.map((d) => [d, pools[d].list])), estimate, rng(seed));
  } else questions = narrow(usable);
  tasks = questions.flatMap((q) => arms.map((a) => ({ q, a, propose: false })));
} else {
  const phases = phase === "full" ? ["warmup", "measure"] : [phase];
  const runs = phases.flatMap((p) => {
    const qs = narrow(p === "warmup" ? split.warmup : split.measure);
    const as = p === "warmup" ? ["C"] : arms;
    return qs.flatMap((q) => as.filter((a) => !reused.has(`${q.id}|${a}`)).map((a) => ({ q, a, propose: p === "warmup" })));
  });
  if (opt.questions && !runs.length) throw new Error(`--questions: none of ${opt.questions} is asked in this phase`);
  if (estimate !== undefined) {
    targets = {};
    for (const p of phases) {
      const qs = p === "warmup" ? split.warmup : split.measure;
      const counts = freshCounts(qs, p === "warmup" ? ["C"] : arms, reused);
      for (const [a, byD] of Object.entries(counts)) for (const [d, n] of Object.entries(byD)) ((targets[a] ??= {})[d] = (targets[a][d] ?? 0) + n);
    }
    const random = rng(seed);
    tasks = arms.flatMap((a) => {
      const mine = runs.filter((t) => t.a === a);
      const picked = new Set(sample(Object.fromEntries(datasets.map((d) => [d, mine.filter((t) => t.q.dataset === d).map((t) => t.q)])), estimate, random).map((q) => q.id));
      return mine.filter((t) => picked.has(t.q.id));
    });
    estimateNotes = mkdtempSync(join(tmpdir(), "nf-bench-notes-"));
  } else tasks = runs;
}
if (!tasks.length && !reused.size) throw new Error("no questions to ask");
const questionsAsked = new Map(tasks.map((t) => [t.q.id, t.q]));

// Arm C's instructions promise catalog.search, catalog.sample and catalog.profile, so arm C is not asked, nor its cost
// estimated, on a build in dist/ that lacks them.
if (tasks.some((t) => t.a === "C")) {
  const missing = await missingCatalogCalls(tasks.find((t) => t.a === "C").q.database);
  if (missing.length)
    throw new Error(`the build in dist/ has no ${missing.map((n) => `catalog.${n}`).join(", ")}, which arm C's instructions promise: run npm run build on a checkout that has phase 3's catalog content`);
}

const client = new Anthropic({ maxRetries: 6 });
const readers = Object.fromEntries(datasets.map((d) => [d, readerPool(pools[d].list[0]?.database ?? d, { timeoutMs: 30_000, max: 8 })]));
const scorers = Object.fromEntries(datasets.map((d) => [d, readerPool(pools[d].list[0]?.database ?? d, { timeoutMs: 120_000, max: 2 })]));
// The code and the server this run uses, for the results file, taken before the first question.
const harness = harnessVersion(ROOT);
const serverVersion = await runOne(readers[datasets[0]], "SHOW server_version", 1).then((r) => r.rows[0]?.[0] ?? null, () => null);
const goldCache = new Map();
const gold = (q) => {
  if (!goldCache.has(q.id)) goldCache.set(q.id, runOne(scorers[q.dataset], q.gold, 100_000).then((r) => r.rows));
  return goldCache.get(q.id);
};

// The progress file: a first line with the settings, then one line per finished question and arm. With
// --resume, a question and arm already in it is not asked again, unless it ended in a harness or API error.
// Every line's cost counts toward the spend, retried or not, because those tokens were paid for. Reused baseline
// records are never written to it: they cost nothing now, and each run rebuilds them from the baseline.
const runsDir = join(HERE, "data", "runs");
const progressFile = join(runsDir, `${name}.jsonl`);
const records = [];
let spent = 0;
if (opt.resume && existsSync(progressFile)) {
  const [head, ...lines] = readFileSync(progressFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  for (const k of Object.keys(settings))
    if (head?.settings?.[k] !== settings[k]) throw new Error(`--resume: ${progressFile} was run with ${k} ${head?.settings?.[k]}, not ${settings[k]}`);
  if (phase && head?.seed !== seed) throw new Error(`--resume: ${progressFile} was run with --seed ${head?.seed}, not ${seed}`);
  // A measure phase resumed with the other --no-reuse setting would drop its fresh records of arms A, B and nf for the
  // baseline's, or ask afresh what it reused. A file without the field predates it and was run with reuse.
  if ((phase === "measure" || phase === "full") && Boolean(head?.no_reuse) !== opt["no-reuse"])
    throw new Error(`--resume: ${progressFile} was run ${head?.no_reuse ? "with" : "without"} --no-reuse, so resume it ${head?.no_reuse ? "with" : "without"} it too`);
  const wanted = new Set(tasks.map((t) => `${t.q.id}|${t.a}`));
  const kept = new Map();
  for (const r of lines) {
    spent += r.cost_usd;
    if (!RETRY_STOPS.has(r.stop) && wanted.has(`${r.id}|${r.arm}`)) kept.set(`${r.id}|${r.arm}`, r);
  }
  records.push(...kept.values());
  say(`resuming ${progressFile}: ${records.length} runs done, $${spent.toFixed(2)} spent so far`);
} else {
  mkdirSync(runsDir, { recursive: true });
  writeFileSync(progressFile, JSON.stringify({ settings, name, ...(phase ? { phase, seed, no_reuse: opt["no-reuse"] } : {}), started: new Date().toISOString() }) + "\n");
}
const done = new Set(records.map((r) => `${r.id}|${r.arm}`));

// A full run asks the questions in an order shuffled with the seed, each question's arms together, so
// that a run stopped by --max-spend leaves a sample of both sets with every arm on the same questions.
let order = tasks;
if (estimate === undefined && limit === undefined && !opt.questions) {
  const qs = shuffled([...questionsAsked.values()], rng(seed));
  const rank = new Map(qs.map((q, i) => [q.id, i]));
  order = [...tasks].sort((x, y) => rank.get(x.q.id) - rank.get(y.q.id) || arms.indexOf(x.a) - arms.indexOf(y.a));
}
const todo = order.filter((t) => !done.has(`${t.q.id}|${t.a}`));
// A warm-up question must not see a note that the policy accepted, so no warm-up run is asked once any is accepted.
// The guard above covers a fresh warm-up; this one covers --resume.
if (phase === "warmup" && estimate === undefined && todo.length) {
  const accepted = Object.entries(notesServed()).filter(([, n]) => n);
  if (accepted.length)
    throw new Error(`${NOTES_ROOT} holds notes the policy accepted (${accepted.map(([db, n]) => `${n} on ${db}`).join(", ")}), which would reach the ${todo.length} warm-up runs still to ask: move it aside and run the warm-up afresh`);
}

// The reused records of a question join the results when one of its runs starts, so that a run that --max-spend
// stops holds, for every arm, the same questions. A question with nothing left to ask gets them at once.
const reusedByQ = new Map();
for (const [key, r] of reused) {
  const id = key.slice(0, key.lastIndexOf("|"));
  if (!reusedByQ.has(id)) reusedByQ.set(id, []);
  reusedByQ.get(id).push(r);
}
const attach = (id) => {
  const rs = reusedByQ.get(id);
  if (!rs) return;
  reusedByQ.delete(id);
  if (estimate === undefined) records.push(...rs);
};
const started = new Set(records.map((r) => r.id));
for (const id of started) attach(id);
for (const id of [...reusedByQ.keys()]) if (!questionsAsked.has(id)) attach(id);
spent += carried;
say(`${todo.length} runs to go${phase ? ` in the ${phase} phase` : ""}: ${questionsAsked.size} questions, arms ${arms.join(", ")}, model ${opt.model}, effort ${opt.effort}${reused.size ? `; ${reused.size} baseline records reused` : ""}${carried ? `; $${carried.toFixed(2)} carried from the warm-up` : ""}`);

async function runTask({ q, a, propose }) {
  const t0 = performance.now();
  const notesDir = a === "C" ? (estimateNotes ? join(estimateNotes, q.db_id) : notesDirOf(q.db_id)) : undefined;
  if (notesDir) mkdirSync(notesDir, { recursive: true });
  const arm = await createArm(a, { pool: readers[q.dataset], database: q.database, notesDir, propose });
  try {
    const out = await solve({ client, model: opt.model, effort: opt.effort, maxTurns, arm, question: q, keepTranscript: opt.transcripts });
    const tokens = { ...out.usage, input: out.usage.uncached + out.usage.cacheWrite + out.usage.cacheRead };
    const usd = cost(opt.model, out.usage);
    // Arm C keeps the runs whose envelopes listed proposed notes, which the host policy checks after the warm-up.
    const proposals = a === "C" && arm.proposals.length ? { proposals: arm.proposals } : {};
    let g;
    try {
      g = await gold(q);
    } catch (e) {
      // The tokens are spent whatever the scorer does, so the record keeps their cost. It also keeps the
      // arm's counters, because summarize() takes the means of every record that has tokens.
      return {
        id: q.id,
        dataset: q.dataset,
        db_id: q.db_id,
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
        ...proposals,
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
      ...proposals,
      ...(out.transcript ? { transcript: out.transcript } : {}),
    };
  } finally {
    await arm.close();
  }
}

let next = 0;
let stoppedBySpend = false;
// started holds the questions with at least one run asked or started. The spend limit stops only before a question
// that is not among them, so that every question in the results has all its arms.
async function worker() {
  while (next < todo.length) {
    // Checked before each run starts, so the runs already in flight, and the other arms of a question
    // already started, can take the total a little past it. In the measure phase the total includes the warm-up's.
    if (spent >= maxSpend && !started.has(todo[next].q.id)) {
      if (!stoppedBySpend) say(`stopping: $${spent.toFixed(2)} spent reaches --max-spend ${maxSpend}`);
      stoppedBySpend = true;
      return;
    }
    const t = todo[next++];
    started.add(t.q.id);
    attach(t.q.id);
    let r;
    try {
      r = await runTask(t);
    } catch (e) {
      r = { id: t.q.id, dataset: t.q.dataset, db_id: t.q.db_id, arm: t.a, stop: "harness_error", detail: String(e?.message ?? e), correct: false, correct_set: false, turns: 0, tokens: null, cost_usd: 0 };
    }
    appendFileSync(progressFile, JSON.stringify(r) + "\n");
    records.push(r);
    spent += r.cost_usd;
    say(`  ${r.id} ${r.arm}: ${r.correct ? "correct" : "wrong"} · ${r.stop} · ${r.turns} turns · $${r.cost_usd.toFixed(4)} · total $${spent.toFixed(2)}${r.detail ? ` · ${String(r.detail).slice(0, 160)}` : ""}`);
  }
}
try {
  await Promise.all(Array.from({ length: Math.min(concurrency, todo.length) }, worker));
} finally {
  await Promise.all([...Object.values(readers), ...Object.values(scorers)].map((p) => p.end()));
  if (estimateNotes) rmSync(estimateNotes, { recursive: true, force: true });
}

// ---------- the host policy, after the warm-up ----------

/**
 * Accept, as bench-policy, every note a recorded warm-up run proposed whose evidence refs are entries of that run's
 * envelope, one database at a time. The notes folder stays for the measure phase.
 */
async function notesPolicy() {
  let notes, connectPostgres;
  try {
    notes = await import(join(ROOT, "dist/src/notes/index.js"));
    ({ connectPostgres } = await import(join(ROOT, "dist/src/adapters/postgres/index.js")));
  } catch {
    throw new Error("the notes policy needs the build in dist/: run npm run build first");
  }
  const out = {};
  for (const db of Object.keys(split.counts).sort()) {
    const q = split.warmup.find((x) => x.db_id === db) ?? usable.find((x) => x.db_id === db);
    const connect = async (source) => {
      const a = await connectPostgres(nfSource(source));
      return { columns: (t) => a.catalog.columns(t), close: () => a.close() };
    };
    out[db] = await applyPolicy({ dir: notesDirOf(db), source: q.database, records: records.filter((r) => r.arm === "C" && r.db_id === db), notes, connect });
    say(`  notes of ${db}: ${out[db].proposed} proposed, ${out[db].accepted} accepted by the policy`);
  }
  return out;
}
// The policy runs once every warm-up question of this run's sets has its answer: not after a stop by --max-spend, not
// while a run that ended in a harness or API error waits for --resume to ask it again, and not after a warm-up that
// --limit or --questions narrowed.
const unfinished = records.filter((r) => RETRY_STOPS.has(r.stop)).length;
const unanswered = phase === "warmup" && estimate === undefined ? unansweredWarmup(split.warmup, records).length : 0;
const policy = phase === "warmup" && estimate === undefined && !unanswered ? await notesPolicy() : null;
if (phase === "warmup" && estimate === undefined && !policy)
  say(stoppedBySpend
    ? "the warm-up stopped early, so the policy step did not run: carry on with --resume and a higher --max-spend"
    : unfinished
      ? `${unfinished} warm-up runs ended in a harness or API error, so the policy step did not run: carry on with --resume`
      : `the warm-up answered ${split.warmup.length - unanswered} of its ${split.warmup.length} questions, so the policy step did not run: carry on with --resume and without --limit or --questions`);

/** In the measure phase: the accepted notes each database's runs were served, as the folder holds them now. */
function notesServed() {
  const out = {};
  for (const db of Object.keys(split.counts).sort()) {
    const dir = notesDirOf(db);
    let n = 0;
    if (existsSync(dir))
      for (const s of readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()))
        for (const f of readdirSync(join(dir, s.name)).filter((x) => x.endsWith(".json"))) {
          try {
            if (JSON.parse(readFileSync(join(dir, s.name, f), "utf8")).status === "accepted") n++;
          } catch {
            // an unreadable file is never served
          }
        }
    out[db] = n;
  }
  return out;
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
    reused: rs.filter((r) => r.reused).length,
    turns: mean(ok.map((r) => r.turns)),
    input_tokens: mean(ok.map((r) => r.tokens.input)),
    output_tokens: mean(ok.map((r) => r.tokens.output)),
    statements: mean(ok.map((r) => r.statements)),
    refused: ok.reduce((n, r) => n + r.refused, 0),
    cost_usd: rs.filter((r) => !r.reused).reduce((n, r) => n + r.cost_usd, 0),
  };
}
const byArm = Object.fromEntries(arms.map((a) => [a, summarize(records.filter((r) => r.arm === a))]));
const byArmDataset = Object.fromEntries(arms.map((a) => [a, Object.fromEntries(datasets.map((d) => [d, summarize(records.filter((r) => r.arm === a && r.dataset === d))]))]));
const thisSpend = spent - carried;

// The projection: each dataset's mean cost per question in the sample, times its questions, per arm. Without a
// phase, "usable" counts the questions whose gold ran on the loaded data and "all" every question in the set. With
// a phase, the counts are the runs the phase would actually ask, leaving out the reused records.
const projection = {};
if (estimate !== undefined)
  for (const a of arms) {
    projection[a] = targets ? { runs: 0, usd: 0 } : { usable: 0, all: 0 };
    for (const d of datasets) {
      const sample = records.filter((r) => r.arm === a && r.dataset === d);
      const perQ = sample.length ? mean(sample.map((r) => r.cost_usd)) : mean(records.filter((r) => r.arm === a).map((r) => r.cost_usd));
      if (targets) {
        const n = targets[a]?.[d] ?? 0;
        projection[a].runs += n;
        projection[a].usd += perQ * n;
      } else {
        projection[a].usable += perQ * pools[d].usable;
        projection[a].all += perQ * pools[d].all;
      }
    }
  }

// The verdict needs every measured question of the dataset paired, so a run that --max-spend stopped or that
// --questions or --limit narrowed is reported as partial.
const measuredIn = (d) => split.measure.filter((q) => q.dataset === d).length;
const kill =
  phase === "measure" && estimate === undefined && arms.includes("B") && arms.includes("C")
    ? Object.fromEntries(["beaver", "bird"].filter((d) => datasets.includes(d)).map((d) => [d, killCriterion(records, d, { measured: measuredIn(d) })]))
    : null;

const doc = {
  name,
  date: new Date().toISOString(),
  mode: estimate !== undefined ? "estimate" : "run",
  ...(phase ? { phase, no_reuse: opt["no-reuse"] } : {}),
  seed,
  model: opt.model,
  effort: opt.effort,
  max_turns: maxTurns,
  // What a rerun has to match besides the settings above: the code, Node and the PostgreSQL server of this run.
  harness,
  node: process.version,
  postgres: serverVersion,
  prices_per_mtok: PRICES[opt.model],
  datasets: Object.fromEntries(datasets.map((d) => [d, { questions: pools[d].all, usable: pools[d].usable }])),
  ...(split ? { split: split.counts, warmup_ids: split.warmup.map((q) => q.id) } : {}),
  arms,
  summary: byArm,
  summary_by_dataset: byArmDataset,
  ...(estimate !== undefined ? { projection, ...(targets ? { projected_runs: targets } : {}) } : {}),
  ...(reused.size && estimate === undefined
    ? { reused_from: { baseline: "bench/results/baseline-2026-12-05.json", check: "bench/results/beaver-check-2026-12-05.json", records: records.filter((r) => r.reused).length } }
    : {}),
  ...(policy ? { notes_policy: policy } : {}),
  ...(phase === "measure" && estimate === undefined ? { notes_served: notesServed() } : {}),
  ...(kill ? { kill_criterion: kill } : {}),
  spent_usd: thisSpend,
  ...(carried ? { spent_total_usd: spent, warmup_spent_usd: carried } : {}),
  ...(stoppedBySpend ? { stopped: `max_spend: the run stopped at $${maxSpend} with ${records.filter((r) => !r.reused).length} of ${tasks.length} runs done` } : {}),
  results: records.sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : x.arm < y.arm ? -1 : 1)),
};
const outDir = join(HERE, "results");
mkdirSync(outDir, { recursive: true });
const outFile = join(outDir, `${name}.json`);
writeFileSync(outFile, JSON.stringify(doc, null, 1) + "\n");

const pct = (x) => `${(x * 100).toFixed(1)}%`;
const rows = [["arm", "questions", "reused", "correct", "correct (set)", "answered", "turns", "input tok", "output tok", "statements", "refused", "cost $"]];
for (const a of arms) {
  const s = byArm[a];
  rows.push([a, s.questions, s.reused, pct(s.accuracy), pct(s.accuracy_set), s.answered, s.turns.toFixed(1), Math.round(s.input_tokens), Math.round(s.output_tokens), s.statements.toFixed(1), s.refused, s.cost_usd.toFixed(4)]);
}
const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => String(r[i]).length)));
const line = (r) => r.map((c, i) => String(c).padStart(widths[i])).join("  ");
console.log(line(rows[0]));
for (const r of rows.slice(1)) console.log(line(r));
console.log(`\nSpent $${thisSpend.toFixed(4)}${carried ? ` in this phase, $${spent.toFixed(4)} with the warm-up` : ""}. Results in ${outFile}.`);
if (policy) {
  console.log("\nField notes after the warm-up's policy step:");
  for (const [db, p] of Object.entries(policy)) console.log(`  ${db}: ${p.proposed} proposed, ${p.accepted} accepted`);
}
if (kill?.beaver) {
  console.log("\nThe kill criterion, on the measured BEAVER questions (it decides):");
  console.log(`  ${killSentence(kill.beaver)}`);
}
if (kill?.bird) {
  console.log("BIRD, reported beside it (it does not decide):");
  console.log(`  ${killSentence(kill.bird)}`);
}
if (estimate !== undefined) {
  console.log(`\nProjected cost with ${opt.model} at effort ${opt.effort}:`);
  if (targets) {
    for (const a of arms) console.log(`  ${a}: $${projection[a].usd.toFixed(2)} for ${projection[a].runs} runs asked (${Object.entries(targets[a] ?? {}).map(([d, n]) => `${n} ${d}`).join(" + ") || "none"})`);
    console.log(`  all arms: $${arms.reduce((n, a) => n + projection[a].usd, 0).toFixed(2)} for the ${phase === "full" ? "warm-up and the measure phase" : `${phase} phase`}, leaving out ${reused.size} reused baseline records`);
  } else {
    for (const a of arms) console.log(`  ${a}: $${projection[a].all.toFixed(2)} for all ${datasets.map((d) => `${pools[d].all} ${d}`).join(" + ")} questions ($${projection[a].usable.toFixed(2)} for the ${datasets.map((d) => pools[d].usable).join(" + ")} usable now)`);
    const all = arms.reduce((n, a) => n + projection[a].all, 0);
    const usableUsd = arms.reduce((n, a) => n + projection[a].usable, 0);
    console.log(`  all arms: $${all.toFixed(2)} ($${usableUsd.toFixed(2)} for the usable questions)`);
  }
}
