// The fixed part of every request in each arm of bench/: the system prompt and the tool definitions, in tokens,
// from the Messages API's free token count. Every turn of a question reads this prefix again (from the cache),
// so it is the floor of an arm's input tokens per turn.
//   ANTHROPIC_API_KEY=... node eval/tokens/prefix.mjs [--model claude-sonnet-5-5]
import { parseArgs } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import { createArm } from "../../bench/lib/arms.mjs";

const { values: opt } = parseArgs({ options: { model: { type: "string", default: "claude-sonnet-5-5" } } });
const client = new Anthropic();
const fakeRuntime = { run: async () => ({}), connectPostgres: async () => ({}) };
const out = {};
for (const name of ["A", "B", "nf", "C"]) {
  const arm = await createArm(name, { pool: null, database: "bird", notesDir: "/nonexistent", runtime: fakeRuntime });
  const count = async (system, tools) => (await client.messages.countTokens({ model: opt.model, system, tools, messages: [{ role: "user", content: "x" }] })).input_tokens;
  const all = await count(arm.system, arm.tools);
  const noTools = await count(arm.system, []);
  out[name] = { prefix_tokens: all, system_tokens: noTools, tool_tokens: all - noTools, system_chars: arm.system.length };
}
console.log(JSON.stringify({ model: opt.model, arms: out }, null, 2));
