// The paired comparison of arm C with arm G, which is arm C with phase 4b's guide in place of the full script API
// (guide-arm.mjs). Both arms answer the same held-out BIRD questions, question by question, and the whole run is
// asked twice, so that each arm's two runs give a noise floor. docs/design/evals.md ("Where the tokens go") sets the
// criterion, which this file fixes before any question is asked:
//
//   G passes when, on the paired questions, its mean input tokens per question are at least 30% below arm C's,
//   averaged over the two runs, and in neither run does a one-sided exact McNemar test find arm C more accurate:
//   C has more correct answers and P(X >= cOnly), X ~ Binomial(cOnly + gOnly, 1/2), is at most 0.10.
//
// Usage, from the repository root, with the build in dist/ and the BIRD data that bench/fetch.mjs loads:
//
//   node --env-file=<.env> eval/tokens/paired.mjs --prefix                count each arm's fixed prompt (free)
//   node --env-file=<.env> eval/tokens/paired.mjs --estimate 4            ask 4 questions of each arm and project
//   node --env-file=<.env> eval/tokens/paired.mjs --run 1 --max-spend 15  ask run 1 (then --run 2)
//   node eval/tokens/paired.mjs --report                                  write the results file from both runs
//
// NF_BENCH_PG_URL must name a server of your own; the harness refuses the benchmark's default port. Arm C's field
// notes are the warm-up's accepted notes, copied to eval/tokens/data/notes/<db>; progress goes to
// eval/tokens/data/runs/, which --resume carries on from. --max-spend counts every run file's spend.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import { solve } from "../../bench/lib/agent.mjs";
import { missingCatalogCalls } from "../../bench/lib/arms.mjs";
import { PORT, readerPool, runOne } from "../../bench/lib/db.mjs";
import { binomialUpperTail, RETRY_STOPS, rng, splitWarmup } from "../../bench/lib/full.mjs";
import { cost } from "../../bench/lib/prices.mjs";
import { score } from "../../bench/lib/score.mjs";
import { harnessVersion } from "../../bench/lib/version.mjs";
import { createPairArm, GUIDE_FILE } from "./guide-arm.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const DATA = join(HERE, "data");
const NOTES_ROOT = join(DATA, "notes");
const RUNS = join(DATA, "runs");
const ARMS = ["C", "G"];

// The criterion, fixed before the first question.
export const MIN_CUT = 0.3;
export const ALPHA = 0.1;
// The full benchmark's measure-phase settings, except the model: Adam asked for Claude Haiku 5.5 in every evaluation
// that needs a model. Both arms are asked afresh and paired, so the comparison holds, but its figures are not
// comparable with the committed benchmark's, which ran on Claude Sonnet 5.5.
const SETTINGS = { model: "claude-haiku-5-5", effort: "medium", max_turns: 20, seed: 1 };
/** The seed of the sample of held-out questions, apart from the split's seed. */
const SAMPLE_SEED = 20261205;
const WARMUP_FILE = join(ROOT, "bench", "results", "full-2026-12-05-warmup.json");
const BENCH_DEFAULT_PORTS = new Set([54329, 54339]);

const { values: opt } = parseArgs({
  options: {
    prefix: { type: "boolean", default: false },
    estimate: { type: "string" },
    run: { type: "string" },
    report: { type: "boolean", default: false },
    sample: { type: "string", default: "all" },
    concurrency: { type: "string", default: "4" },
    "max-spend": { type: "string" },
    resume: { type: "boolean", default: false },
    date: { type: "string", default: new Date().toISOString().slice(0, 10) },
  },
});
const say = (line) => process.stderr.write(line + "\n");
// The sample was for a Sonnet budget; on Haiku every held-out question costs little, so the default asks them all.
const sampleSize = opt.sample === "all" ? Infinity : Number(opt.sample);
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

/** BIRD's usable questions, the held-out ones (not the warm-up's) and a sample of them stratified by database. */
function questions() {
  const file = join(ROOT, "bench", "data", "bird", "questions.json");
  if (!existsSync(file)) throw new Error(`${file} is missing: run node bench/fetch.mjs --only bird first`);
  const usable = JSON.parse(readFileSync(file, "utf8")).filter((q) => q.gold_check?.ok);
  const { measure } = splitWarmup(usable, SETTINGS.seed);
  const warm = new Set(JSON.parse(readFileSync(WARMUP_FILE, "utf8")).warmup_ids);
  const leaked = measure.filter((q) => warm.has(q.id));
  if (leaked.length) throw new Error(`${leaked.length} held-out questions are warm-up questions of ${WARMUP_FILE}, such as ${leaked[0].id}`);
  if (sampleSize >= measure.length) return { measure, picked: measure };
  // Each database gets round(n * share) questions, with the remainders going to the largest fractions.
  const byDb = new Map();
  for (const q of measure) byDb.set(q.db_id, [...(byDb.get(q.db_id) ?? []), q]);
  const dbs = [...byDb.keys()].sort();
  const quota = dbs.map((db) => {
    const exact = (sampleSize * byDb.get(db).length) / measure.length;
    return { db, n: Math.floor(exact), frac: exact - Math.floor(exact) };
  });
  let left = sampleSize - quota.reduce((a, b) => a + b.n, 0);
  for (const qd of [...quota].sort((a, b) => b.frac - a.frac || (a.db < b.db ? -1 : 1))) if (left-- > 0) qd.n++;
  const random = rng(SAMPLE_SEED);
  const picked = [];
  for (const { db, n } of quota) {
    const list = [...byDb.get(db)].sort((a, b) => (a.id < b.id ? -1 : 1));
    for (let k = list.length - 1; k > 0; k--) {
      const j = Math.floor(random() * (k + 1));
      [list[k], list[j]] = [list[j], list[k]];
    }
    picked.push(...list.slice(0, n));
  }
  return { measure, picked };
}

/** A digest of the accepted notes, so that a run can show it served the same notes from start to end. */
function notesDigest() {
  const h = createHash("sha256");
  let n = 0;
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".json")) {
        const text = readFileSync(p, "utf8");
        if (JSON.parse(text).status === "accepted") {
          h.update(p.slice(NOTES_ROOT.length) + "\n" + text);
          n++;
        }
      }
    }
  };
  if (!existsSync(NOTES_ROOT)) throw new Error(`${NOTES_ROOT} is missing: copy the warm-up's accepted notes there`);
  walk(NOTES_ROOT);
  return { accepted: n, sha256: h.digest("hex") };
}

/** The fixed prompt of each arm, in tokens, from the Messages API's free token count. */
async function prefix(client) {
  const fakeRuntime = { run: async () => ({}), connectPostgres: async () => ({}) };
  const out = {};
  for (const a of ARMS) {
    const arm = await createPairArm(a, { pool: null, database: "bird", notesDir: "/nonexistent", runtime: fakeRuntime });
    const count = async (tools) => (await client.messages.countTokens({ model: SETTINGS.model, system: arm.system, tools, messages: [{ role: "user", content: "x" }] })).input_tokens;
    const all = await count(arm.tools);
    out[a] = { prefix_tokens: all, system_tokens: await count([]), system_chars: arm.system.length };
  }
  return out;
}

const runFile = (name) => join(RUNS, `${name}.jsonl`);
function readRun(name) {
  if (!existsSync(runFile(name))) return { head: null, records: [] };
  const [head, ...records] = readFileSync(runFile(name), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return { head, records };
}
function spentSoFar() {
  if (!existsSync(RUNS)) return 0;
  return readdirSync(RUNS)
    .filter((f) => f.endsWith(".jsonl"))
    .flatMap((f) => readRun(f.slice(0, -6)).records)
    .reduce((a, r) => a + r.cost_usd, 0);
}

/** Ask every question of `qs` of both arms, question by question, appending each record to the run's file. */
async function ask(name, qs, { maxSpend }) {
  if (BENCH_DEFAULT_PORTS.has(PORT) || !process.env.NF_BENCH_PG_URL)
    throw new Error(`NF_BENCH_PG_URL names port ${PORT}, the benchmark's own server: start one of your own with node bench/pg.mjs start --port <free port>`);
  if (!existsSync(GUIDE_FILE)) throw new Error(`${GUIDE_FILE} is missing: run node eval/tokens/make-guide.mjs`);
  const notes = notesDigest();
  const client = new Anthropic({ maxRetries: 6 });
  const database = qs[0].database;
  const missing = await missingCatalogCalls(database);
  if (missing.length) throw new Error(`the build in dist/ lacks catalog.${missing.join(", catalog.")}: rebuild`);
  const harness = harnessVersion(ROOT);
  const guideSha = createHash("sha256").update(readFileSync(GUIDE_FILE)).digest("hex");
  mkdirSync(RUNS, { recursive: true });
  let { head, records } = readRun(name);
  if (head && !opt.resume) throw new Error(`${runFile(name)} exists: pass --resume to carry it on`);
  if (head && (head.guide_sha256 !== guideSha || head.notes.sha256 !== notes.sha256)) throw new Error(`${runFile(name)} was asked with another guide or other notes`);
  if (!head) {
    head = { name, settings: SETTINGS, harness, node: process.version, port: PORT, guide_sha256: guideSha, notes, questions: qs.map((q) => q.id), started: new Date().toISOString() };
    writeFileSync(runFile(name), JSON.stringify(head) + "\n");
  }
  const done = new Set(records.filter((r) => !RETRY_STOPS.has(r.stop)).map((r) => `${r.id}|${r.arm}`));
  const tasks = qs.flatMap((q) => ARMS.map((a) => ({ q, a }))).filter((t) => !done.has(`${t.q.id}|${t.a}`));
  const pool = readerPool(database, { timeoutMs: 30_000, max: 8 });
  const scorer = readerPool(database, { timeoutMs: 120_000, max: 2 });
  const golds = new Map();
  const gold = (q) => {
    if (!golds.has(q.id)) golds.set(q.id, runOne(scorer, q.gold, 100_000).then((r) => r.rows));
    return golds.get(q.id);
  };
  let spent = spentSoFar();
  say(`${name}: ${tasks.length} runs to go on ${qs.length} questions; $${spent.toFixed(2)} spent in all so far; ${notes.accepted} accepted notes`);
  let next = 0;
  let stopped = false;
  const worker = async () => {
    while (next < tasks.length) {
      if (spent >= maxSpend) {
        stopped = true;
        return;
      }
      const { q, a } = tasks[next++];
      const t0 = performance.now();
      const arm = await createPairArm(a, { pool, database: q.database, notesDir: join(NOTES_ROOT, q.db_id) });
      let rec;
      try {
        const out = await solve({ client, model: SETTINGS.model, effort: SETTINGS.effort, maxTurns: SETTINGS.max_turns, arm, question: q, keepTranscript: name === "estimate" });
        // The estimate keeps its conversations, to read how each arm uses its prompt.
        if (out.transcript) {
          mkdirSync(join(DATA, "transcripts"), { recursive: true });
          writeFileSync(join(DATA, "transcripts", `${name}-${a}-${q.id}.json`), JSON.stringify(out.transcript, null, 2));
        }
        const tokens = { ...out.usage, input: out.usage.uncached + out.usage.cacheWrite + out.usage.cacheRead };
        const g = await gold(q);
        const s = out.answer ? score(out.answer, g, q.gold, { orderDetermined: q.gold_order !== "undetermined" }) : { correct: false, correctSet: false };
        rec = { id: q.id, db_id: q.db_id, arm: a, correct: s.correct, correct_set: s.correctSet, stop: out.stop, ...(out.detail ? { detail: out.detail } : {}), turns: out.turns, tokens, statements: arm.stats.statements, errors: arm.stats.errors, tool_calls: arm.stats.toolCalls, cost_usd: cost(SETTINGS.model, out.usage), seconds: Math.round((performance.now() - t0) / 100) / 10 };
      } catch (e) {
        rec = { id: q.id, db_id: q.db_id, arm: a, correct: false, stop: "harness_error", detail: String(e?.message ?? e), cost_usd: 0 };
      } finally {
        await arm.close();
      }
      spent += rec.cost_usd;
      records.push(rec);
      appendFileSync(runFile(name), JSON.stringify(rec) + "\n");
      if (records.length % 20 === 0) say(`  ${records.length} records, $${spent.toFixed(2)} spent in all`);
    }
  };
  await Promise.all(Array.from({ length: Number(opt.concurrency) }, worker));
  await pool.end();
  await scorer.end();
  const after = notesDigest();
  if (after.sha256 !== notes.sha256) throw new Error(`the accepted notes changed during ${name}`);
  say(`${name}: ${stopped ? "stopped at the spend limit" : "done"}; $${spent.toFixed(2)} spent in all`);
  return records;
}

/** The per-arm summary of one run's records, on the given question ids. */
function summarize(records, ids) {
  const out = {};
  for (const a of ARMS) {
    const rs = records.filter((r) => r.arm === a && ids.has(r.id));
    const turns = rs.reduce((s, r) => s + r.turns, 0);
    out[a] = {
      questions: rs.length,
      correct: rs.filter((r) => r.correct).length,
      accuracy: mean(rs.map((r) => (r.correct ? 1 : 0))),
      turns: mean(rs.map((r) => r.turns)),
      input_tokens: mean(rs.map((r) => r.tokens.input)),
      input_tokens_per_turn: rs.reduce((s, r) => s + r.tokens.input, 0) / turns,
      cache_read: mean(rs.map((r) => r.tokens.cacheRead)),
      cache_write: mean(rs.map((r) => r.tokens.cacheWrite)),
      uncached: mean(rs.map((r) => r.tokens.uncached)),
      output_tokens: mean(rs.map((r) => r.tokens.output)),
      cost_usd: mean(rs.map((r) => r.cost_usd)),
      stops: Object.fromEntries([...new Set(rs.map((r) => r.stop))].map((s) => [s, rs.filter((r) => r.stop === s).length])),
    };
  }
  return out;
}

/** The ids both sides answered without a harness or API error. */
function pairedIds(left, right) {
  const ok = (rs) => new Set(rs.filter((r) => !RETRY_STOPS.has(r.stop)).map((r) => r.id));
  const l = ok(left);
  return new Set([...ok(right)].filter((id) => l.has(id)));
}

/** Discordant pairs of two record sets on the same ids, and the one-sided exact McNemar p of "x is more accurate". */
function mcnemar(x, y, ids) {
  const byId = (rs) => new Map(rs.map((r) => [r.id, r]));
  const bx = byId(x);
  const by = byId(y);
  let xOnly = 0;
  let yOnly = 0;
  for (const id of ids) {
    if (bx.get(id).correct && !by.get(id).correct) xOnly++;
    if (by.get(id).correct && !bx.get(id).correct) yOnly++;
  }
  return { x_only: xOnly, y_only: yOnly, p_x_better: binomialUpperTail(xOnly + yOnly, xOnly) };
}

function report() {
  const runs = [1, 2].map((n) => readRun(`run${n}`));
  for (const [i, r] of runs.entries()) if (!r.head) throw new Error(`run ${i + 1} has no records`);
  const perRun = runs.map(({ head, records }, i) => {
    const c = records.filter((r) => r.arm === "C");
    const g = records.filter((r) => r.arm === "G");
    const ids = pairedIds(c, g);
    const s = summarize(records, ids);
    const m = mcnemar(c.filter((r) => ids.has(r.id)), g.filter((r) => ids.has(r.id)), ids);
    const cut = 1 - s.G.input_tokens / s.C.input_tokens;
    const cMoreAccurate = s.C.correct > s.G.correct && m.p_x_better <= ALPHA;
    return {
      run: i + 1, started: head.started, harness: head.harness, node: head.node, guide_sha256: head.guide_sha256, notes: head.notes,
      asked: head.questions.length, paired: ids.size, arms: s, input_cut: cut,
      mcnemar: { c_only: m.x_only, g_only: m.y_only, p_c_more_accurate: m.p_x_better, c_more_accurate: cMoreAccurate },
    };
  });
  // The noise floor: each arm's first run against its second, on the questions both runs paired.
  const noise = {};
  for (const a of ARMS) {
    const [r1, r2] = runs.map(({ records }) => records.filter((r) => r.arm === a));
    const ids = pairedIds(r1, r2);
    const m = mcnemar(r1.filter((r) => ids.has(r.id)), r2.filter((r) => ids.has(r.id)), ids);
    const tok = (rs) => mean(rs.filter((r) => ids.has(r.id)).map((r) => r.tokens.input));
    noise[a] = { paired: ids.size, run1_only: m.x_only, run2_only: m.y_only, input_tokens_run1: tok(r1), input_tokens_run2: tok(r2), input_change: tok(r2) / tok(r1) - 1 };
  }
  const meanCut = mean(perRun.map((r) => r.input_cut));
  const tokensPass = meanCut >= MIN_CUT;
  const accuracyPass = perRun.every((r) => !r.mcnemar.c_more_accurate);
  const spent = spentSoFar();
  const out = {
    name: `tokens-guide-${opt.date}`,
    criterion: `G passes when its mean input tokens per question, averaged over the two runs, are at least ${MIN_CUT * 100}% below arm C's on the paired questions, and in neither run does a one-sided exact McNemar test find arm C more accurate (C has more correct answers and p <= ${ALPHA}).`,
    settings: SETTINGS,
    model_note: "Both arms ran on Claude Haiku 5.5, as Adam asked for every evaluation that needs a model. Both were asked afresh and paired, so the comparison holds, but no figure here is comparable with the committed benchmark's, which ran on Claude Sonnet 5.5.",
    questions: Number.isFinite(sampleSize) ? { sampled: sampleSize, sample_seed: SAMPLE_SEED } : "every held-out BIRD question of the full benchmark (seed 1)", guide_file: "eval/tokens/guide-bird.md",
    caveats: [
      "Arm G has no guide tool, so the guide's pointers to topics (\"guide with topic ...\") lead nowhere, and its index of globals cuts long signatures with an ellipsis. That is the treatment as defined: the guide's text in place of the script API, with arm C's tools unchanged. In the four estimate conversations of arm G that were read, the agent never tried to open a topic.",
      "The guide is the default one (at most 12 KB), made once by make-guide.mjs from the build at the commit guide-bird.json names, with the input the MCP server's guide tool would build for a server set up as arm C runs a script. Its example query and its 1,000-row default name the shop and nf's own default, not BIRD or arm C's 10,000 rows.",
    ],
    prefix: existsSync(join(DATA, "prefix.json")) ? JSON.parse(readFileSync(join(DATA, "prefix.json"), "utf8")) : null,
    runs: perRun, noise_floor: noise,
    verdict: { mean_input_cut: meanCut, tokens_pass: tokensPass, accuracy_pass: accuracyPass, pass: tokensPass && accuracyPass },
    spent_usd: spent,
  };
  const file = join(ROOT, "eval", "results", `${out.name}.json`);
  writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
  console.log(JSON.stringify(out.verdict));
  say(`wrote ${file}`);
}

const { picked, measure } = questions();
if (opt.prefix) {
  const out = await prefix(new Anthropic());
  mkdirSync(DATA, { recursive: true });
  writeFileSync(join(DATA, "prefix.json"), JSON.stringify(out, null, 2) + "\n");
  console.log(JSON.stringify(out, null, 2));
} else if (opt.estimate) {
  // The estimate's records stay in their own file and never reach the results.
  const rest = [...measure];
  const random = rng(SAMPLE_SEED + 1);
  const qs = Array.from({ length: Number(opt.estimate) }, () => rest.splice(Math.floor(random() * rest.length), 1)[0]);
  const rs = await ask("estimate", qs, { maxSpend: Number(opt["max-spend"] ?? 2) });
  const per = Object.fromEntries(ARMS.map((a) => [a, mean(rs.filter((r) => r.arm === a).map((r) => r.cost_usd))]));
  const total = 2 * picked.length * (per.C + per.G);
  console.log(JSON.stringify({ per_question_usd: per, questions: picked.length, projected_two_runs_usd: total }));
} else if (opt.run) {
  if (!["1", "2"].includes(opt.run)) throw new Error("--run 1 or --run 2");
  if (opt["max-spend"] === undefined) throw new Error("--run needs --max-spend");
  await ask(`run${opt.run}`, picked, { maxSpend: Number(opt["max-spend"]) });
} else if (opt.report) report();
else say(`held-out BIRD questions: ${measure.length}; sample: ${picked.length}. Pass --prefix, --estimate N, --run 1|2 or --report.`);
