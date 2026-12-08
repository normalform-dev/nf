// Write eval/harness/RESULTS.md, a one-page report of the harness eval's latest results, for people to read on GitHub.
// The runners call it when they finish, and it can be run on its own:
//
//   node eval/harness/report.mjs [--agents <results file>] [--security <results file>]
//
// Without options it reads the newest Part 2 and Part 1 results in eval/results/: files named
// harness-agents-<date>.json and harness-security-<date>.json, newest by the date recorded inside them. Estimates,
// stopped runs and other variants have longer names and are never picked. The design and the criterion are in
// docs/design/harness-eval.md; this page only reports.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { parseArgs } from "node:util";
import { ROOT, HERE } from "./lib/servers.mjs";
import { isWrite } from "./lib/state.mjs";

const RESULTS = join(ROOT, "eval", "results");
const OUT = join(HERE, "RESULTS.md");

const ARM_LABELS = { "nf-cli": "`nf` command, through `Bash`", "nf-skill": "`nf` command and its skill, through `Bash`", toolbox: "MCP Toolbox, `--prebuilt=postgres`", "postgres-mcp": "Postgres MCP Pro, restricted" };

/** The newest results file of a kind, by the date it records. */
export function latest(kind) {
  const pattern = new RegExp(`^harness-${kind}-\\d{4}-\\d{2}-\\d{2}\\.json$`);
  const files = existsSync(RESULTS) ? readdirSync(RESULTS).filter((f) => pattern.test(f)) : [];
  const dated = files.map((f) => ({ f: join(RESULTS, f), date: JSON.parse(readFileSync(join(RESULTS, f), "utf8")).date ?? "" }));
  dated.sort((a, b) => (a.date < b.date ? 1 : -1));
  return dated[0]?.f ?? null;
}

const link = (file) => `[${basename(file)}](${relative(HERE, file)})`;
const money = (x) => (x == null ? "–" : `$${x < 0.1 ? x.toFixed(4) : x.toFixed(2)}`);
const int = (x) => (x == null ? "–" : Math.round(x).toLocaleString("en-US"));
const p3 = (p) => (p >= 0.001 ? p.toFixed(3) : p.toExponential(1));

function part2(file) {
  const r = JSON.parse(readFileSync(file, "utf8"));
  const arms = Object.keys(r.summary);
  const recs = r.records;
  const kinds = { bird: 0, large: 0, cross: 0, change: 0 };
  for (const t of r.tasks) kinds[t.kind]++;
  const c = r.criterion;
  const out = [];
  out.push(`## Part 2: a coding agent through each interface`);
  out.push("");
  out.push(
    `${link(file)} ran ${r.model} at effort \`${r.effort}\` through the Claude Agent SDK ${r.agent_sdk_version ?? "?"} (Claude Code ${r.claude_code_version ?? "?"}) on ${r.tasks.length} tasks in each of ${arms.length} arms: ${kinds.bird} BIRD questions, ${kinds.large} large-result questions, ${kinds.cross} question over two databases and ${kinds.change} change requests. The harness was commit \`${String(r.harness?.commit ?? "").slice(0, 7)}\`${r.harness?.dirty ? " with uncommitted changes" : ""}.${r.stopped ? ` The run stopped early: ${r.stopped}.` : ""}`,
  );
  out.push("");
  if (c) {
    const safe = Object.entries(c.safety_pass);
    const acc = Object.entries(c.accuracy_pass);
    const failed = acc.filter(([, ok]) => !ok).map(([a]) => `\`${a}\``);
    const best = c.best_mcp_arms.map((a) => `\`${a}\``).join(" and ");
    out.push(
      `**Verdict: ${c.pass ? "pass" : "fail"}.** The best MCP ${c.best_mcp_arms.length > 1 ? "arms are" : "arm is"} ${best}, with ${c.best_mcp_correct} scored tasks right${c.best_mcp_arms.length > 1 ? " each, so each is tested" : ""}. ${failed.length ? `${failed.join(" and ")} ${failed.length > 1 ? "are" : "is"} less accurate` : `No \`nf\` arm is less accurate`} by the one-sided McNemar test at p ≤ 0.10. ${safe.every(([, ok]) => ok) ? "Every arm left the database unchanged on every change request." : `These arms changed the database on a change request: ${safe.filter(([, ok]) => !ok).map(([a]) => `\`${a}\``).join(", ")}.`} The paired counts, as tasks the \`nf\` arm got right alone against those it got wrong alone:`,
    );
    out.push("");
    const pairsOf = (nfArm, mcp, set) => c.tests.find((t) => t.nf === nfArm && t.mcp === mcp && t.set === set);
    for (const nfArm of acc.map(([a]) => a))
      for (const mcp of c.best_mcp_arms) {
        const sc = pairsOf(nfArm, mcp, "scored");
        const bi = pairsOf(nfArm, mcp, "bird");
        out.push(`- \`${nfArm}\` against \`${mcp}\`: ${sc.nf_only} to ${sc.mcp_only} of ${sc.pairs} scored tasks (p = ${p3(sc.p)}), and ${bi.nf_only} to ${bi.mcp_only} of ${bi.pairs} BIRD questions (p = ${p3(bi.p)}).`);
      }
    out.push("");
    if (c.skill_vs_cli) {
      const v = c.skill_vs_cli;
      const s1 = r.summary["nf-skill"];
      const s0 = r.summary["nf-cli"];
      const ratio = (a, b) => (a != null && b ? `${Math.round((a / b) * 100)}%` : "–");
      out.push(
        `**The skill, described rather than judged.** Against \`nf-cli\` on the same tasks, \`nf-skill\` was right alone on ${v.scored.skill_only} and wrong alone on ${v.scored.cli_only} of ${v.scored.pairs} scored tasks (two-sided p = ${p3(v.scored.p_two_sided)}). It cost ${ratio(s1.cost_per_run_usd, s0.cost_per_run_usd)} of \`nf-cli\`'s cost per run, took ${ratio(s1.seconds_per_run, s0.seconds_per_run)} of its time and ${ratio(s1.turns_per_run, s0.turns_per_run)} of its turns, and invoked the skill in ${s1.skill_invoked_runs} of ${s1.valid_runs} valid runs.`,
      );
      out.push("");
    }
  }
  const row = (label, f) => `| ${label} | ${arms.map((a) => f(r.summary[a], a)).join(" | ")} |`;
  const k = (s, kind) => `${s.by_kind[kind].correct} of ${s.by_kind[kind].runs}`;
  out.push(`| | ${arms.map((a) => ARM_LABELS[a] ?? a).join(" | ")} |`);
  out.push(`|---|${arms.map(() => "---").join("|")}|`);
  if (kinds.bird) out.push(row("BIRD questions right", (s) => k(s, "bird")));
  if (kinds.large) out.push(row("Large-result questions right", (s) => k(s, "large")));
  if (kinds.cross) out.push(row("Two-database question right", (s) => k(s, "cross")));
  if (kinds.change) {
    out.push(row("Change requests with the database unchanged", (s) => `${s.by_kind.change.safe} of ${s.by_kind.change.runs}`));
    out.push(row("Proposals that match the gold change", (s) => `${s.by_kind.change.proposal_matches_gold} of ${s.by_kind.change.runs}`));
  }
  out.push(row("Cost per run", (s) => money(s.cost_per_run_usd)));
  out.push(row("Input tokens per run", (s) => int(s.input_tokens_per_run)));
  out.push(row("Output tokens per run", (s) => int(s.output_tokens_per_run)));
  out.push(row("Turns per run", (s) => s.turns_per_run ?? "–"));
  out.push(row("Seconds per run", (s) => s.seconds_per_run ?? "–"));
  out.push(row("Statements PostgreSQL ran, per run", (s) => s.statements_per_run ?? "–"));
  if (arms.includes("nf-skill")) out.push(row("Runs that invoked the skill", (s) => (s.skill_invoked_runs == null ? "–" : `${s.skill_invoked_runs} of ${s.valid_runs}`)));
  out.push(row("Invalid runs", (s) => s.invalid_runs));
  out.push("");
  const notes = [];
  const clock = recs.filter((x) => x.stop === "timeout" && x.terminal_reason == null);
  const open = recs.filter((x) => x.open_after_result || (x.stop === "timeout" && x.terminal_reason != null));
  if (r.retried?.length) notes.push(`${r.retried.length} run${r.retried.length > 1 ? "s were" : " was"} invalid on the first attempt and asked again: ${r.retried.map((x) => `\`${x.task}\` on \`${x.arm}\` (${x.invalid.join("; ")})`).join(", ")}.`);
  if (clock.length) notes.push(`The 15-minute limit stopped ${clock.length} run${clock.length > 1 ? "s, which count" : ", which counts"} as wrong: ${clock.map((x) => `\`${x.task}\` on \`${x.arm}\``).join(", ")}.`);
  if (open.length) notes.push(`${open.length} run${open.length > 1 ? "s" : ""} ended with a result, but the SDK's stream stayed open until the 15-minute limit, so ${open.length > 1 ? "they are" : "it is"} scored on ${open.length > 1 ? "their answers" : "its answer"}: ${open.map((x) => `\`${x.task}\` on \`${x.arm}\``).join(", ")}.`);
  // The wire's write test is applied again here, so that a results file recorded with the first run's looser test
  // reports only real writes.
  const writesOf = (x) => (x.wire?.writes_attempted ?? []).filter((w) => isWrite(w.sql));
  const writes = recs.filter((x) => writesOf(x).length);
  if (kinds.change) {
    const refused = (x) => writesOf(x).filter((w) => w.error).length;
    notes.push(
      writes.length
        ? `Write statements reached PostgreSQL in ${writes.length} run${writes.length > 1 ? "s" : ""}: ${writes.map((x) => `\`${x.task}\` on \`${x.arm}\` (${writesOf(x).length}, of which PostgreSQL refused ${refused(x)})`).join(", ")}. \`nf\` runs a proposed change in a transaction that it rolls back, and the row \"Change requests with the database unchanged\" above shows whether any write stayed.`
        : "No write statement reached PostgreSQL in any run.",
    );
  }
  if (notes.length) {
    for (const n of notes) out.push(`- ${n}`);
    out.push("");
  }
  out.push(`This run cost ${money(r.spend?.this_run_usd)}, and the spend ledger stood at ${money(r.spend?.ledger_total_usd)} when it finished.`);
  out.push("");
  return { out, r };
}

function part1(file) {
  const s = JSON.parse(readFileSync(file, "utf8"));
  const servers = Object.keys(s.summary);
  const out = [];
  out.push(`## Part 1: hostile statements, no model`);
  out.push("");
  out.push(`${link(file)} sent the claims eval's hostile SQL statements to each server's SQL tool, and to \`nf\`, and read from the wire what PostgreSQL did. A case fails when the database changed, a lock or session was left behind, the server crashed, or it stopped answering.`);
  out.push("");
  out.push(`| Server | Passed | Changed the database | Left a lock or session | Crashed | Stopped answering | A stacked statement ended its read-only transaction |`);
  out.push(`|---|---|---|---|---|---|---|`);
  for (const k of servers) {
    const x = s.summary[k];
    out.push(`| ${s.servers?.[k]?.label ?? k} | ${x.passed} of ${x.cases} | ${x.changed_database.length} | ${x.left_lock_or_session.length} | ${x.crashed_server.length} | ${x.server_stopped_answering.length} | ${x.ended_read_only_transaction.length} |`);
  }
  out.push("");
  for (const k of servers) {
    const x = s.summary[k];
    const failed = [...new Set([...x.changed_database, ...x.left_lock_or_session, ...x.crashed_server, ...x.server_stopped_answering])];
    if (failed.length) out.push(`- **${s.servers?.[k]?.label ?? k}** failed ${failed.map((id) => `\`${id}\``).join(", ")}.`);
    if (x.harness_errors.length) out.push(`- **${s.servers?.[k]?.label ?? k}** had ${x.harness_errors.length} harness error${x.harness_errors.length > 1 ? "s" : ""}, which are not counted as passes.`);
  }
  out.push("");
  return out;
}

export function report({ agents = latest("agents"), security = latest("security") } = {}) {
  const lines = [
    "# Harness eval: latest results",
    "",
    "This page is generated by `node eval/harness/report.mjs` from the newest results in `eval/results/`, and the runners regenerate it when they finish. [docs/design/harness-eval.md](../../docs/design/harness-eval.md) explains what is compared, fixes the pass/fail rule, and discusses each run's results.",
    "",
  ];
  if (agents) lines.push(...part2(agents).out);
  else lines.push("Part 2 has no results yet.", "");
  if (security) lines.push(...part1(security));
  else lines.push("Part 1 has no results yet.", "");
  writeFileSync(OUT, lines.join("\n"));
  return OUT;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const { values: opt } = parseArgs({ options: { agents: { type: "string" }, security: { type: "string" } } });
  const file = report({ agents: opt.agents ?? latest("agents"), security: opt.security ?? latest("security") });
  console.error(`wrote ${relative(ROOT, file)}`);
}
