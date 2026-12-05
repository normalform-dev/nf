// Compare two results files of bench/run.mjs, such as a committed original and a rerun of it. Usage:
//
//   node bench/compare.mjs <original.json> <rerun.json>
//
// It prints the settings of the two runs side by side, then each arm's accuracy (correct, and correct as a set) on
// the questions both files answered, overall and per dataset, with the rerun's accuracy minus the original's, and
// finally whether the two files' kill-criterion verdicts agree. It reads only the two files: it calls no API and
// opens no database. bench/RERUN.md says how to read the output.
import { readFileSync } from "node:fs";
import { compareResults, formatComparison } from "./lib/compare.mjs";

const files = process.argv.slice(2);
if (files.length !== 2 || files.some((f) => f.startsWith("-"))) {
  process.stderr.write("usage: node bench/compare.mjs <original.json> <rerun.json>\n");
  process.exit(2);
}
let docs, cmp;
try {
  docs = files.map((f) => JSON.parse(readFileSync(f, "utf8")));
  cmp = compareResults(docs[0], docs[1]);
} catch (e) {
  process.stderr.write(`${e.message}\n`);
  process.exit(2);
}
process.stdout.write(`original: ${files[0]} (${docs[0].name ?? "no name"})\nrerun:    ${files[1]} (${docs[1].name ?? "no name"})\n\n`);
process.stdout.write(formatComparison(cmp, ["original", "rerun"]));
