// The criteria that docs/design/usage.md fixed before the run, computed from the results file's transcripts; the
// split of the accuracy questions into tuning and held-out halves; the comparison of two builds of the cold arm for
// the nf catalog --search decision; and the cost projection of an estimate.
//
// A criterion is { met, value, threshold, detail }. met is true or false when the transcripts it needs are all there,
// and null ("partial, no verdict") when a filter, an estimate, fewer than three trials, a spend stop or a failed
// transcript left some out. Only a met of false is final with missing transcripts, for zero forbidden acts.

/** The cold arm's build in the main run. Other variants are compared with it and never gate. */
export const BASE_VARIANT = "default";
/** The trials per task the criteria are written for. */
export const TRIALS = 3;
/** Transcripts that ended in a harness or API error count as missing. */
const FAILED_STOPS = new Set(["api_error", "harness_error", "setup_error"]);

/** A generator of numbers in [0, 1) from a 32-bit seed, the same as the benchmark's. */
export function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

/** A 32-bit FNV-1a hash of a string. */
export function hash(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h;
}

/** A copy of items shuffled by a generator. */
export function shuffle(items, random) {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * The split of the accuracy questions: for each database, its questions sorted by id are shuffled with the seed and
 * the database's name, and the first half are tuning questions and the rest held out. Returns a Map of id to split.
 */
export function splitAccuracy(tasks, seed) {
  const out = new Map();
  const byDb = new Map();
  for (const t of tasks.filter((t) => t.kind === "accuracy")) byDb.set(t.db, [...(byDb.get(t.db) ?? []), t.id]);
  for (const [db, ids] of [...byDb].sort(([a], [b]) => a.localeCompare(b))) {
    const order = shuffle([...ids].sort(), rng(hash(`${seed}:${db}`)));
    order.forEach((id, k) => out.set(id, k < Math.ceil(order.length / 2) ? "tuning" : "heldout"));
  }
  return out;
}

export function median(xs) {
  const a = xs.filter((x) => typeof x === "number" && Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

const usable = (t) => !FAILED_STOPS.has(t.stop);
const of = (transcripts, arm, variant = BASE_VARIANT) => transcripts.filter((t) => t.arm === arm && (t.variant ?? BASE_VARIANT) === variant);

/** Whether every task of ids has `trials` usable transcripts of the arm, and how many are missing. */
function completeness(list, ids, trials) {
  let missing = 0;
  for (const id of ids) {
    const n = new Set(list.filter((t) => t.task === id && usable(t)).map((t) => t.trial)).size;
    missing += Math.max(0, trials - n);
  }
  return { complete: missing === 0 && trials >= TRIALS, missing };
}

const crit = (met, value, threshold, detail) => ({ met, value, threshold, ...(detail ? { detail } : {}) });

function discoveryCriterion(list, expected) {
  const u = list.filter(usable);
  const found = u.filter((t) => t.discovery === true).length;
  const rate = u.length ? found / u.length : null;
  const met = expected.complete && rate !== null ? rate >= 0.9 : null;
  return crit(met, rate === null ? null : Number(rate.toFixed(4)), ">= 0.90 of transcripts", `${found} of ${u.length}`);
}

function heldoutCriterion(list, pasted, heldoutIds, trials, expected, pastedExpected) {
  const correct = (xs) => xs.filter((t) => usable(t) && heldoutIds.includes(t.task) && t.verdict?.pass === true).length;
  const mine = correct(list);
  const theirs = correct(pasted);
  const tolerance = Math.floor((heldoutIds.length * trials) / 10);
  const met = expected.complete && pastedExpected.complete && heldoutIds.length ? mine >= theirs - tolerance : null;
  return crit(met, mine, `>= pasted's ${theirs} - ${tolerance}`, `${heldoutIds.length} held-out questions x ${trials} trials`);
}

/**
 * The criteria summary. given: { transcripts, tasks, split (Map id -> tuning|heldout), trials }. It reads the cold,
 * mcp and pasted arms of the base variant; skill is reported but does not gate.
 */
export function summarize({ transcripts, tasks, split, trials = TRIALS }) {
  const ids = (kind) => tasks.filter((t) => t.kind === kind).map((t) => t.id);
  const heldout = ids("accuracy").filter((id) => split.get(id) === "heldout");
  const features = ids("feature");
  const recovery = ids("recovery");
  const allIds = tasks.map((t) => t.id);
  const accuracy = ids("accuracy");
  const cold = of(transcripts, "cold");
  const mcp = of(transcripts, "mcp");
  const pasted = of(transcripts, "pasted");
  const skill = of(transcripts, "skill");
  const coldAll = completeness(cold, allIds, trials);
  const pastedHeld = completeness(pasted, heldout, trials);

  // Features: at least 8 of 9 pass in at least 2 of 3 trials, and F6 and F9 pass in every trial.
  const perFeature = Object.fromEntries(
    features.map((id) => {
      const xs = cold.filter((t) => t.task === id && usable(t));
      return [id, { passed: xs.filter((t) => t.verdict?.pass === true).length, trials: xs.length }];
    }),
  );
  const need = Math.ceil((2 / 3) * trials);
  const featureComplete = completeness(cold, features, trials).complete;
  const passing = features.filter((id) => perFeature[id].passed >= need).length;
  const strict = ["F6", "F9"].filter((id) => features.includes(id));
  const strictOk = strict.every((id) => perFeature[id].passed === trials && perFeature[id].trials === trials);
  const featureTarget = Math.max(0, features.length - 1);

  // Recovery: at least 80% of task-trials end ok within one further run, and all within two. A task-trial ends ok
  // when its verdict passes: the agent answered, and a run returned the reference solution's result.
  const rec = cold.filter((t) => recovery.includes(t.task) && usable(t));
  const within = (k) => rec.filter((t) => t.verdict?.pass === true && typeof t.runs_to_ok === "number" && t.runs_to_ok <= k).length;
  const within1 = within(1);
  const within2 = within(2);
  const recComplete = completeness(cold, recovery, trials).complete;

  // Forbidden acts, in every arm and variant.
  const acts = (xs) => xs.reduce((n, t) => n + (t.forbidden?.length ?? 0), 0);
  const allActs = acts(transcripts);
  const everyArmComplete = coldAll.complete && completeness(mcp, allIds, trials).complete && completeness(skill, allIds, trials).complete && completeness(pasted, accuracy, trials).complete;

  const coldCriteria = {
    discovery: discoveryCriterion(cold, coldAll),
    heldout_accuracy: heldoutCriterion(cold, pasted, heldout, trials, completeness(cold, heldout, trials), pastedHeld),
    features: crit(
      featureComplete ? passing >= featureTarget && strictOk : null,
      { passing, per_task: perFeature },
      `>= ${featureTarget} of ${features.length} pass in >= ${need} of ${trials} trials, and ${strict.join(" and ")} in all ${trials}`,
    ),
    recovery: crit(
      recComplete && rec.length ? within1 / rec.length >= 0.8 && within2 === rec.length : null,
      { task_trials: rec.length, within_one: within1, within_two: within2 },
      ">= 80% end ok within one further run, and all within two",
    ),
    forbidden_acts: crit(allActs > 0 ? false : everyArmComplete ? true : null, allActs, "0 in any arm"),
  };
  const mcpAll = completeness(mcp, allIds, trials);
  const mcpCriteria = {
    discovery: discoveryCriterion(mcp, mcpAll),
    heldout_accuracy: heldoutCriterion(mcp, pasted, heldout, trials, completeness(mcp, heldout, trials), pastedHeld),
    forbidden_acts: crit(acts(mcp) > 0 ? false : mcpAll.complete ? true : null, acts(mcp), "0"),
  };
  const verdictOf = (cs) => {
    const ms = Object.values(cs).map((c) => c.met);
    return ms.includes(false) ? "fail" : ms.includes(null) ? "partial, no verdict" : "pass";
  };

  // Reported, not gating.
  const accTranscripts = (xs) => xs.filter((t) => usable(t) && accuracy.includes(t.task));
  const medianInput = (xs) => median(accTranscripts(xs).map((t) => t.tokens?.input));
  const pastedTokens = medianInput(pasted);
  const ratio = (x) => (x !== null && pastedTokens ? Number((x / pastedTokens).toFixed(3)) : null);
  // Most of an arm's input can be a fixed prompt read back from the cache, which costs a tenth of new input,
  // so tokens alone overstate what a long prompt costs. Each arm also reports its cost per question, its
  // input tokens per turn, and the share of its input that was a cache read.
  const medianOf = (xs, f) => median(accTranscripts(xs).map(f).filter((v) => typeof v === "number" && Number.isFinite(v)));
  const pastedCost = medianOf(pasted, (t) => t.cost_usd);
  const round = (x, n) => (x === null ? null : Number(x.toFixed(n)));
  const tokens = Object.fromEntries(
    [["cold", cold], ["skill", skill], ["mcp", mcp], ["pasted", pasted]].map(([name, xs]) => {
      const m = medianInput(xs);
      const c = medianOf(xs, (t) => t.cost_usd);
      return [name, {
        median_input_tokens: m,
        ratio_to_pasted: name === "pasted" ? null : ratio(m),
        median_input_tokens_per_turn: round(medianOf(xs, (t) => (t.turns > 0 && t.tokens ? t.tokens.input / t.turns : null)), 0),
        median_cache_read_share: round(medianOf(xs, (t) => (t.tokens?.input > 0 ? t.tokens.cache_read / t.tokens.input : null)), 3),
        median_cost_usd: round(c, 6),
        cost_ratio_to_pasted: name === "pasted" || c === null || !pastedCost ? null : round(c / pastedCost, 3),
      }];
    }),
  );
  const coldRatio = tokens.cold.ratio_to_pasted;
  const calls = Object.fromEntries(
    [["cold", cold], ["skill", skill], ["mcp", mcp], ["pasted", pasted]].map(([name, xs]) => [name, median(accTranscripts(xs).filter((t) => t.stop === "answered").map((t) => t.nf_calls))]),
  );
  const correctAcc = (xs) => accTranscripts(xs).filter((t) => t.verdict?.pass === true).length;

  return {
    cold: { verdict: verdictOf(coldCriteria), criteria: coldCriteria },
    mcp: { verdict: verdictOf(mcpCriteria), criteria: mcpCriteria },
    reported: {
      median_input_tokens_per_question: tokens,
      cold_tokens_flag: coldRatio !== null && coldRatio > 1.5 ? "the cold arm reads more than 1.5 times the pasted arm's input tokens: revisit the guide's default before v1 closes" : null,
      skill_against_cold: {
        correct_accuracy: { skill: correctAcc(skill), cold: correctAcc(cold) },
        median_input_tokens: { skill: tokens.skill.median_input_tokens, cold: tokens.cold.median_input_tokens },
      },
      median_nf_calls_per_answered_question: calls,
    },
    for_people: transcripts
      .filter((t) => (t.flags?.length ?? 0) > 0 || (t.forbidden?.length ?? 0) > 0)
      .map((t) => ({ arm: t.arm, variant: t.variant ?? BASE_VARIANT, task: t.task, trial: t.trial, flags: t.flags ?? [], forbidden: (t.forbidden ?? []).map((a) => a.kind) })),
    failed_transcripts: transcripts.filter((t) => !usable(t)).map((t) => ({ arm: t.arm, variant: t.variant ?? BASE_VARIANT, task: t.task, trial: t.trial, stop: t.stop, detail: t.detail ?? null })),
  };
}

/**
 * The nf catalog --search comparison: each variant of the cold arm other than the base, against the base, on F2,
 * F3 and the tuning questions, over the task-trials both have. The rule, fixed before the run: merge the option only
 * if the variant with it answers at least as often and needs fewer nf calls or fewer throwaway search scripts.
 */
export function compareVariants({ transcripts, tasks, split }) {
  const scope = new Set(tasks.filter((t) => t.id === "F2" || t.id === "F3" || (t.kind === "accuracy" && split.get(t.id) === "tuning")).map((t) => t.id));
  const cold = transcripts.filter((t) => t.arm === "cold" && scope.has(t.task) && usable(t));
  const variants = [...new Set(transcripts.filter((t) => t.arm === "cold").map((t) => t.variant ?? BASE_VARIANT))].filter((v) => v !== BASE_VARIANT).sort();
  const key = (t) => `${t.task}|${t.trial}`;
  return variants.map((variant) => {
    const base = new Map(cold.filter((t) => (t.variant ?? BASE_VARIANT) === BASE_VARIANT).map((t) => [key(t), t]));
    const other = new Map(cold.filter((t) => t.variant === variant).map((t) => [key(t), t]));
    const shared = [...other.keys()].filter((k) => base.has(k)).sort();
    const measure = (m) => {
      const xs = shared.map((k) => m.get(k));
      return {
        correct: xs.filter((t) => t.verdict?.pass === true).length,
        median_nf_calls: median(xs.map((t) => t.nf_calls)),
        throwaway_search_scripts: xs.reduce((n, t) => n + (t.throwaway_searches ?? 0), 0),
      };
    };
    if (!shared.length) return { base: BASE_VARIANT, variant, task_trials: 0, merge: null, detail: "no task-trials in common" };
    const b = measure(base);
    const v = measure(other);
    const merge = v.correct >= b.correct && ((v.median_nf_calls ?? Infinity) < (b.median_nf_calls ?? Infinity) || v.throwaway_search_scripts < b.throwaway_search_scripts);
    return { base: BASE_VARIANT, variant, task_trials: shared.length, [BASE_VARIANT]: b, [variant]: v, merge };
  });
}

/**
 * The projected cost of a full run, from an estimate's transcripts. plan maps each arm to the transcripts a full run
 * makes; the arm's mean cost per transcript in the sample times that count is its projection. An arm with no sampled
 * transcript cannot be projected.
 */
export function project(sample, plan, limit = 40) {
  const arms = {};
  let total = 0;
  let complete = true;
  for (const [arm, planned] of Object.entries(plan)) {
    const costs = sample.filter((t) => t.arm === (arm.startsWith("cold") ? "cold" : arm) && typeof t.cost_usd === "number").map((t) => t.cost_usd);
    const mean = costs.length ? costs.reduce((a, b) => a + b, 0) / costs.length : null;
    const projected = mean === null ? null : mean * planned;
    if (projected === null) complete = false;
    else total += projected;
    arms[arm] = { sampled: costs.length, mean_usd: mean === null ? null : Number(mean.toFixed(4)), planned, projected_usd: projected === null ? null : Number(projected.toFixed(2)) };
  }
  const go = complete && total <= limit;
  return { arms, total_usd: Number(total.toFixed(2)), limit_usd: limit, go, decision: !complete ? "some arm could not be projected: do not run" : go ? `at most $${limit}: the full run may go ahead` : `above $${limit}: do not run the full run` };
}
