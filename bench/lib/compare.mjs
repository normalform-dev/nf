// The comparison of two results files of bench/run.mjs, such as the committed original and a rerun, which
// bench/compare.mjs prints. It is kept apart from that script so that the unit tests can call it.
//
// Accuracy is computed from the records, not taken from the files' summaries, because two files can hold different
// questions: the 2026-12-05 baseline asked 81 BEAVER questions, and the harness has asked 99 since the BEAVER check.
// For each arm, the comparison pairs the two files' records by question and scores both files on the questions they
// share. A question whose run ended in a harness or API error in either file is left out of the pairs and counted
// apart, because it measures the harness, not the model.
import { RETRY_STOPS } from "./full.mjs";

const DATASETS = ["bird", "beaver"];

/** The settings a rerun should match, as [label, value of a file]. A value the file does not record is null. */
const SETTINGS = [
  ["mode", (d) => (d.phase ? `${d.mode}, phase ${d.phase}` : d.mode)],
  ["model", (d) => d.model],
  ["effort", (d) => d.effort],
  ["max_turns", (d) => d.max_turns],
  ["seed", (d) => d.seed],
  ["harness commit", (d) => d.harness?.commit],
  ["harness modified", (d) => d.harness?.modified],
  ["node", (d) => d.node],
  ["postgres", (d) => d.postgres],
];

/** The verdict of a kill_criterion entry: "C beats B", "C does not beat B", "partial", or null when none is recorded. */
export function verdict(k) {
  if (!k) return null;
  if (!k.complete) return "partial";
  return k.c_beats_b ? "C beats B" : "C does not beat B";
}

/** Whether a verdict is a decision, which a missing or partial one is not. */
const decided = (v) => v === "C beats B" || v === "C does not beat B";

/** The accuracy of one file's records on a list of question ids, in order and as a set, and how many were reused. */
function accuracy(byId, ids) {
  if (!ids.length) return { accuracy: null, accuracy_set: null, reused: 0 };
  const rs = ids.map((id) => byId.get(id));
  return {
    accuracy: rs.filter((r) => r.correct).length / ids.length,
    accuracy_set: rs.filter((r) => r.correct_set).length / ids.length,
    reused: rs.filter((r) => r.reused).length,
  };
}

/** One row of the comparison: an arm on one dataset, or on all of them with dataset "all". */
function compareArm(a, b, arm, dataset) {
  const pick = (doc) => new Map((doc.results ?? []).filter((r) => r.arm === arm && (dataset === "all" || r.dataset === dataset)).map((r) => [r.id, r]));
  const ra = pick(a);
  const rb = pick(b);
  const common = [];
  let errors = 0;
  for (const [id, x] of ra) {
    const y = rb.get(id);
    if (!y) continue;
    if (RETRY_STOPS.has(x.stop) || RETRY_STOPS.has(y.stop)) errors++;
    else common.push(id);
  }
  const shared = common.length + errors;
  const first = accuracy(ra, common);
  const second = accuracy(rb, common);
  const diff = (k) => (first[k] === null || second[k] === null ? null : second[k] - first[k]);
  return {
    arm,
    dataset,
    questions: common.length,
    only_first: ra.size - shared,
    only_second: rb.size - shared,
    errors,
    first,
    second,
    diff: diff("accuracy"),
    diff_set: diff("accuracy_set"),
  };
}

/**
 * Compare two results files, `first` (such as the original) and `second` (such as a rerun). Returns the settings
 * side by side, one accuracy row per arm and dataset (dataset "all" first), with the second file's accuracy minus
 * the first's, and the kill-criterion verdict of each file per dataset, with whether the two agree. `agrees` is
 * null when either file records no verdict for the dataset or records a partial one, because a partial run reached no
 * decision: neither a missing nor a partial verdict ever counts as agreement or disagreement.
 */
export function compareResults(first, second) {
  for (const [label, doc] of [["first", first], ["second", second]])
    if (!Array.isArray(doc?.results)) throw new Error(`the ${label} file has no results: give a results file that bench/run.mjs wrote`);
  const settings = SETTINGS.map(([key, get]) => {
    const x = get(first) ?? null;
    const y = get(second) ?? null;
    return { key, first: x, second: y, same: x !== null && y !== null && x === y };
  });
  const arms = [...new Set([...first.results, ...second.results].map((r) => r.arm))];
  const datasets = DATASETS.filter((d) => [...first.results, ...second.results].some((r) => r.dataset === d));
  const rows = arms.flatMap((arm) => ["all", ...datasets].map((d) => compareArm(first, second, arm, d)));
  const killSets = [...new Set([...Object.keys(first.kill_criterion ?? {}), ...Object.keys(second.kill_criterion ?? {})])].sort((x, y) => DATASETS.indexOf(y) - DATASETS.indexOf(x));
  const kill = killSets.map((dataset) => {
    const kf = first.kill_criterion?.[dataset];
    const ks = second.kill_criterion?.[dataset];
    const vf = verdict(kf);
    const vs = verdict(ks);
    return { dataset, first: vf, second: vs, p_first: kf?.p ?? null, p_second: ks?.p ?? null, agrees: decided(vf) && decided(vs) ? vf === vs : null };
  });
  return { settings, rows, kill };
}

const pct = (x) => (x === null ? "-" : `${(x * 100).toFixed(1)}%`);
const points = (x) => (x === null ? "-" : `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)}`);
const show = (v) => (v === null ? "not recorded" : String(v));

function table(rows) {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => String(r[i]).length)));
  return rows.map((r) => r.map((c, i) => (i < 2 ? String(c).padEnd(widths[i]) : String(c).padStart(widths[i]))).join("  ").trimEnd()).join("\n");
}

/** The comparison as text, with the two files called by the labels given, such as "original" and "rerun". */
export function formatComparison(cmp, labels = ["first", "second"]) {
  const [l1, l2] = labels;
  const out = [];
  out.push("Settings (* marks a value that differs or that a file does not record):");
  out.push(table([["", "", l1, l2], ...cmp.settings.map((s) => [s.same ? " " : "*", s.key, show(s.first), show(s.second)])]));
  out.push("");
  out.push(`Accuracy on the questions both files answered without a harness or API error. The difference is ${l2} minus ${l1}, in percentage points.`);
  const head = ["arm", "dataset", "questions", `only ${l1}`, `only ${l2}`, "errors", l1, l2, "diff", `${l1} (set)`, `${l2} (set)`, "diff (set)", `reused ${l1}`, `reused ${l2}`];
  out.push(
    table([
      head,
      ...cmp.rows.map((r) => [r.arm, r.dataset, r.questions, r.only_first, r.only_second, r.errors, pct(r.first.accuracy), pct(r.second.accuracy), points(r.diff), pct(r.first.accuracy_set), pct(r.second.accuracy_set), points(r.diff_set), r.first.reused, r.second.reused]),
    ]),
  );
  out.push("");
  if (!cmp.kill.length) out.push("The kill criterion: neither file records one. Only a measure phase of the full benchmark does.");
  else {
    out.push("The kill criterion (BEAVER decides; BIRD is reported beside it):");
    for (const k of cmp.kill) {
      const side = (v, p) => (v === null ? "not recorded" : `${v}${p === null ? "" : ` (p = ${p.toPrecision(3)})`}`);
      const agree =
        k.agrees !== null
          ? k.agrees
            ? "the verdicts agree"
            : "the verdicts DISAGREE"
          : k.first === null || k.second === null
            ? "cannot compare, because a file records no verdict"
            : "cannot compare, because a partial run gives no verdict";
      out.push(`  ${k.dataset}: ${l1} ${side(k.first, k.p_first)}; ${l2} ${side(k.second, k.p_second)}; ${agree}.`);
    }
  }
  return out.join("\n") + "\n";
}
