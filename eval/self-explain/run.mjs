// The evaluation of phase 4b, of a database agent that has nf and the normalform skill. README.md beside this file says how to prepare, estimate and run it.
//   node eval/self-explain/run.mjs [--estimate N] [--arms skill,mcp,pasted] [--trials 3] [--split tuning|heldout|all]
//     [--seed 1] [--max-spend 50] [--tasks ids] [--nf-bin path] [--variant name] [--check] [--resume]
//     [--model m] [--effort e] [--max-turns N] [--concurrency N] [--shop-db name] [--round N]
import Anthropic from "@anthropic-ai/sdk";
import { closePools, main } from "./lib/harness.mjs";

const argv = process.argv.slice(2);
try {
  // --check asks no model, so it needs no API key.
  const client = argv.includes("--check") ? undefined : new Anthropic({ maxRetries: 6 });
  const out = await main(argv, { client });
  if (out.checks) process.exitCode = out.checks.every((c) => c.pass) ? 0 : 1;
  else process.stdout.write(`${out.file}\n`);
} catch (e) {
  process.stderr.write(`${e?.message ?? e}\n`);
  process.exitCode = 2;
} finally {
  await closePools();
}
