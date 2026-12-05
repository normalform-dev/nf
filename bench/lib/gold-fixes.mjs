// The changes to BEAVER's gold SQL that bench/data-fixes/beaver-gold.json lists, applied to the questions
// fetch.mjs builds. The file keeps each original gold beside its change, so that the change can be reviewed.

/**
 * Apply the fixes to the questions built from dev_dw.json. raw is the dataset's list and questions the list
 * built from it, in the same order. An entry whose original_sql differs from the dataset's gold throws, so
 * a fix written for one revision of the dataset never lands on another. Returns new question objects:
 *
 *   port, fix   gold becomes the entry's sql, and gold_fix records the action.
 *   drop        dropped holds the reason, and the check marks the question unusable.
 *   keep        the gold stays.
 *
 * gold_order: "undetermined" passes through, and the scorer then compares the answer as a set.
 */
export function applyGoldFixes(raw, questions, fixes) {
  const byIndex = new Map();
  for (const f of fixes.questions) {
    if (byIndex.has(f.index)) throw new Error(`beaver-gold.json: question ${f.index} is listed twice`);
    if (!raw[f.index]) throw new Error(`beaver-gold.json: the dataset has no question ${f.index}`);
    if (raw[f.index].sql !== f.original_sql) throw new Error(`beaver-gold.json: the gold of question ${f.index} is not the one the fix was written for`);
    if (!["port", "fix", "drop", "keep"].includes(f.action)) throw new Error(`beaver-gold.json: question ${f.index} has an unknown action ${f.action}`);
    const needsSql = f.action === "port" || f.action === "fix";
    if (needsSql !== (typeof f.sql === "string")) throw new Error(`beaver-gold.json: question ${f.index} is a ${f.action}, so it ${needsSql ? "needs" : "takes no"} sql`);
    byIndex.set(f.index, f);
  }
  return questions.map((q, i) => {
    const f = byIndex.get(i);
    if (!f) return q;
    const out = { ...q };
    if (f.action === "port" || f.action === "fix") Object.assign(out, { gold: f.sql, gold_fix: f.action });
    if (f.action === "drop") out.dropped = f.reason;
    if (f.gold_order === "undetermined") out.gold_order = "undetermined";
    return out;
  });
}
