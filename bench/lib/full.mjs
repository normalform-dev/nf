// The pieces of the full benchmark of phase 3 that decide what is asked and what the results mean, kept apart
// from run.mjs so that the unit tests can call them. docs/design/phase3.md ("The full benchmark") fixes the rules:
//
//   split          for each database, the seed sets aside 30% of its usable questions as warm-up; the rest are measured.
//   reuse          in the measure phase, arms A, B and nf take a question's record from the baseline when its gold is
//                  unchanged since then, instead of asking it again.
//   policy         after the warm-up, every proposed note whose evidence refs are entries of the run that proposed it
//                  is accepted as "bench-policy".
//   kill criterion C beats B when, on the measured BEAVER questions, C answers more correctly than B and an exact
//                  one-sided McNemar test on the paired results gives p <= 0.10.

/** The share of each database's usable questions that the warm-up takes. */
export const WARMUP_SHARE = 0.3;
/** The arms whose baseline records the measure phase may reuse. Arm C did not exist in the baseline. */
export const REUSABLE_ARMS = ["A", "B", "nf"];
/** The name that the host policy accepts notes under. */
export const POLICY_BY = "bench-policy";
/** The kill criterion's significance level. */
export const ALPHA = 0.1;
/** Stops that mean the harness or the API failed, not the model: such a record is asked again, never reused. */
export const RETRY_STOPS = new Set(["harness_error", "api_error"]);

/** A small seeded generator, the same one run.mjs samples estimates with. */
export function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

/** A 32-bit FNV-1a hash of a string, so that each database's shuffle has its own seed. */
function hash(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h;
}

/**
 * Split the usable questions into warm-up and measured questions. Each database (a question's db_id: one of BIRD's
 * eleven, or BEAVER's dw) is split on its own: its questions are sorted by id, shuffled with a generator seeded by
 * the seed and the database's name, and the first round(30%) of them are the warm-up. So the split depends only on
 * the seed and the database's own questions, and adding or dropping a database leaves the others' splits as they are.
 * Returns the two lists, in the order of the input, and the counts per database.
 */
export function splitWarmup(questions, seed, share = WARMUP_SHARE) {
  const byDb = new Map();
  for (const q of questions) {
    if (!byDb.has(q.db_id)) byDb.set(q.db_id, []);
    byDb.get(q.db_id).push(q.id);
  }
  const warm = new Set();
  const counts = {};
  for (const [db, ids] of [...byDb].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const list = [...ids].sort();
    const random = rng((seed ^ hash(db)) >>> 0);
    for (let k = list.length - 1; k > 0; k--) {
      const j = Math.floor(random() * (k + 1));
      [list[k], list[j]] = [list[j], list[k]];
    }
    const n = Math.round(list.length * share);
    for (const id of list.slice(0, n)) warm.add(id);
    counts[db] = { usable: list.length, warmup: n, measure: list.length - n };
  }
  return { warmup: questions.filter((q) => warm.has(q.id)), measure: questions.filter((q) => !warm.has(q.id)), counts };
}

/** The ids of the questions whose gold query changed in the BEAVER check, from its results file. */
export function changedIds(check) {
  return new Set(Object.values(check.gold_changed ?? {}).flatMap((g) => g.ids ?? []));
}

/**
 * The record the measure phase takes from the baseline for one question and arm, or null when the question must be
 * asked again. A record is reused only when the arm is A, B or nf, the question's gold did not change after the
 * baseline, and the baseline's run of it ended in the model's own outcome (an answer, the turn limit, no answer or a
 * refusal) rather than a harness or API error.
 *
 * The baseline keeps no answer rows, only whether each answer was correct, in order and as a set. A record can
 * therefore be scored again only where the gold's rows are the same: when the gold's order is undetermined, which
 * the BEAVER check found for some golds, correct now compares as sets, so it takes the value of correct_set. A
 * question whose gold rows changed cannot be scored again, so it is never reused.
 */
export function reuseRecord(record, question, changed, from) {
  if (!record || !REUSABLE_ARMS.includes(record.arm) || record.id !== question.id) return null;
  if (changed.has(question.id) || RETRY_STOPS.has(record.stop)) return null;
  const correct = question.gold_order === "undetermined" ? Boolean(record.correct_set) : record.correct;
  const { transcript: _t, ...rest } = record;
  return { ...rest, correct, reused: from, ...(correct !== record.correct ? { baseline_correct: record.correct } : {}) };
}

/**
 * The baseline records the measure phase reuses, keyed `${id}|${arm}`. The baseline must have run with the same
 * model, effort and turn limit, or its records measure something else, so a mismatch throws.
 */
export function reusePlan({ baseline, check, questions, arms, settings }) {
  for (const k of ["model", "effort", "max_turns"])
    if (baseline[k] !== settings[k])
      throw new Error(`the baseline ${baseline.name} ran with ${k} ${baseline[k]}, and this run with ${settings[k]}, so its records cannot be reused`);
  const changed = changedIds(check);
  const byKey = new Map(baseline.results.map((r) => [`${r.id}|${r.arm}`, r]));
  const plan = new Map();
  for (const q of questions)
    for (const a of arms) {
      const r = reuseRecord(byKey.get(`${q.id}|${a}`), q, changed, baseline.name);
      if (r) plan.set(`${q.id}|${a}`, r);
    }
  return plan;
}

/**
 * Whether the host policy accepts a note. It accepts a proposed note when the run that proposed it is among the
 * warm-up's recorded runs and every one of its evidence refs is an entry of that run's envelope. `runs` maps a run
 * id to the refs of its envelope's evidence.
 */
export function policyDecision(note, runs) {
  if (note.status !== "proposed") return { accept: false, reason: `its status is ${note.status}` };
  const refs = runs.get(note.run);
  if (!refs) return { accept: false, reason: `no recorded warm-up run ${note.run} proposed it` };
  if (!note.evidence.length) return { accept: false, reason: "it names no evidence" };
  const missing = note.evidence.filter((r) => !refs.has(r));
  if (missing.length) return { accept: false, reason: `its evidence ${missing.join(", ")} is not in the envelope of run ${note.run}` };
  return { accept: true };
}

/**
 * The runs that warm-up records hold, as a map from run id to the set of its envelope's evidence refs. Arm C keeps
 * one entry in `proposals` for each run_script call whose envelope listed notes.
 */
export function proposalRuns(records) {
  const runs = new Map();
  for (const r of records) for (const p of r.proposals ?? []) runs.set(p.run, new Set(p.refs));
  return runs;
}

/**
 * Apply the host policy to one database's notes folder. `notes` holds the functions of src/notes (from the build in
 * run.mjs, from the source in the tests): readNotes and acceptNote. `connect(source)` opens the catalog reader that
 * acceptNote checks staleness with. Notes already accepted stay accepted and count as accepted. Returns the counts
 * and every note the policy declined, with its reason.
 */
export async function applyPolicy({ dir, source, records, notes, connect }) {
  const runs = proposalRuns(records);
  const { notes: files, invalid } = notes.readNotes(dir, source);
  const out = { proposed: 0, accepted: 0, declined: [], invalid: invalid.map((i) => i.path) };
  for (const { note } of files) {
    if (note.status === "accepted") {
      if (note.accepted_by === POLICY_BY && runs.has(note.run)) {
        out.proposed++;
        out.accepted++;
      }
      continue;
    }
    if (!runs.has(note.run)) continue; // not proposed by a recorded warm-up run
    out.proposed++;
    const d = policyDecision(note, runs);
    if (!d.accept) {
      out.declined.push({ id: note.id, reason: d.reason });
      continue;
    }
    try {
      await notes.acceptNote(dir, note.id, POLICY_BY, [source], connect);
      out.accepted++;
    } catch (e) {
      out.declined.push({ id: note.id, reason: String(e?.message ?? e) });
    }
  }
  return out;
}

/**
 * P(X >= k) for X ~ Binomial(n, 1/2), exactly: the sum of C(n, i) for i >= k, over 2^n, in integers until the
 * last division.
 */
export function binomialUpperTail(n, k) {
  if (k <= 0) return 1;
  if (k > n) return 0;
  let c = 1n; // C(n, 0)
  let sum = 0n;
  for (let i = 0; i <= n; i++) {
    if (i >= k) sum += c;
    c = (c * BigInt(n - i)) / BigInt(i + 1);
  }
  return Number(sum) / Number(2n ** BigInt(n));
}

/**
 * The kill criterion on one dataset's measured questions. It pairs C's and B's records by question, leaving out a
 * question that either arm lacks or whose run ended in a harness or API error, and counts the discordant pairs:
 * cOnly (C correct, B wrong) and bOnly (B correct, C wrong). The exact one-sided McNemar test of "C is better" is
 * the binomial tail P(X >= cOnly) with X ~ Binomial(cOnly + bOnly, 1/2), and 1 with no discordant pair.
 * C beats B only when C has more correct answers and p <= ALPHA. With `measured`, the number of questions the
 * phase measures on the dataset, the verdict also needs every one of them paired: a run that --max-spend stopped
 * or --questions narrowed is marked partial and never says that C beats B.
 */
export function killCriterion(records, dataset, { alpha = ALPHA, measured } = {}) {
  const of = (arm) => new Map(records.filter((r) => r.arm === arm && r.dataset === dataset).map((r) => [r.id, r]));
  const c = of("C");
  const b = of("B");
  let pairs = 0;
  let excluded = 0;
  let cCorrect = 0;
  let bCorrect = 0;
  let cOnly = 0;
  let bOnly = 0;
  for (const id of new Set([...c.keys(), ...b.keys()])) {
    const rc = c.get(id);
    const rb = b.get(id);
    if (!rc || !rb || RETRY_STOPS.has(rc.stop) || RETRY_STOPS.has(rb.stop)) {
      excluded++;
      continue;
    }
    pairs++;
    if (rc.correct) cCorrect++;
    if (rb.correct) bCorrect++;
    if (rc.correct && !rb.correct) cOnly++;
    if (rb.correct && !rc.correct) bOnly++;
  }
  const p = binomialUpperTail(cOnly + bOnly, cOnly);
  const complete = measured === undefined || pairs === measured;
  return {
    dataset, pairs, ...(measured !== undefined ? { measured } : {}), complete, excluded,
    c_correct: cCorrect, b_correct: bCorrect, c_only: cOnly, b_only: bOnly, p, alpha,
    c_beats_b: complete && cCorrect > bCorrect && p <= alpha,
  };
}

/** The kill criterion's verdict as a sentence for the summary. */
export function killSentence(k) {
  const head = `${k.dataset}: C ${k.c_correct} correct, B ${k.b_correct} correct of ${k.pairs} paired questions; ${k.c_only} answered only by C and ${k.b_only} only by B; one-sided exact McNemar p = ${k.p.toPrecision(3)}`;
  if (!k.complete) return `${head}. Partial: only ${k.pairs} of the ${k.measured} measured questions are paired, so there is no verdict.`;
  return k.c_beats_b ? `${head}. C beats B.` : `${head}. C does not beat B (that needs C > B and p <= ${k.alpha}).`;
}

/**
 * The runs a phase will actually ask, per arm and dataset: every question for an arm with nothing to reuse, and only
 * the questions without a reused record for the others. The estimate multiplies these counts by its sampled cost.
 */
export function freshCounts(questions, arms, reused) {
  const out = {};
  for (const a of arms) {
    out[a] = {};
    for (const q of questions) if (!reused.has(`${q.id}|${a}`)) out[a][q.dataset] = (out[a][q.dataset] ?? 0) + 1;
  }
  return out;
}

/**
 * The warm-up questions that have no finished arm C record among `records`: none at all, or only one that ended in a
 * harness or API error. The policy step runs only when this list is empty, and the measure phase refuses a warm-up
 * results file for which it is not, so that a warm-up that --limit, --questions or --max-spend cut short never
 * supplies the notes that the measured runs are served.
 */
export function unansweredWarmup(warmup, records) {
  const finished = new Set(records.filter((r) => r.arm === "C" && !RETRY_STOPS.has(r.stop)).map((r) => r.id));
  return warmup.filter((q) => !finished.has(q.id));
}
