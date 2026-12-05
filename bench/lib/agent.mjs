// The agent loop every arm shares: a manual Messages API loop that runs the arm's tools until the model
// calls submit_answer, stops without a tool call twice, or reaches the turn limit. Each request is one
// model turn. The loop appends each response's content unchanged and returns all of a turn's tool results
// in one user message.

/** The question as the model reads it. */
export function prompt(q) {
  const where =
    q.dataset === "bird"
      ? `The question is about BIRD's \`${q.db_id}\` database. Its tables are ${q.tables.map((t) => `\`${t}\``).join(", ")}; they are in the schema public, which also holds the tables of other, unrelated databases.`
      : "The question is about a university's data warehouse. Its tables are in the schema public.";
  return `${where}\n\nQuestion: ${q.question}${q.evidence ? `\n\nHint: ${q.evidence}` : ""}`;
}

const NUDGE = "Call submit_answer with the id of the tool result that holds your answer.";

/**
 * Solve one question with one arm. Returns the answer rows (or null), why the loop stopped, the turns,
 * the token usage and, with keepTranscript, the messages.
 */
export async function solve({ client, model, effort, maxTurns, arm, question, keepTranscript = false }) {
  const messages = [{ role: "user", content: prompt(question) }];
  const usage = { uncached: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
  let turns = 0;
  let nudged = false;
  let answer = null;
  let stop = "max_turns";
  let detail;
  while (turns < maxTurns) {
    let res;
    try {
      res = await client.messages.create({
        model,
        max_tokens: 16_000,
        // Two cache breakpoints. The one on the system prompt lets every question of an arm read the same
        // tools and instructions; automatic caching marks the request's last block, so each turn reads the
        // turns before it. A prefix below the model's minimum cacheable length is simply not cached.
        system: [{ type: "text", text: arm.system, cache_control: { type: "ephemeral" } }],
        tools: arm.tools,
        messages,
        output_config: { effort },
        cache_control: { type: "ephemeral" },
      });
    } catch (e) {
      stop = "api_error";
      detail = `${e?.status ?? ""} ${e?.message ?? e}`.trim();
      break;
    }
    turns++;
    usage.uncached += res.usage.input_tokens ?? 0;
    usage.cacheWrite += res.usage.cache_creation_input_tokens ?? 0;
    usage.cacheRead += res.usage.cache_read_input_tokens ?? 0;
    usage.output += res.usage.output_tokens ?? 0;
    messages.push({ role: "assistant", content: res.content });
    if (res.stop_reason === "refusal") {
      stop = "refusal";
      detail = res.stop_details?.category ?? null;
      break;
    }
    const calls = res.content.filter((b) => b.type === "tool_use");
    if (!calls.length) {
      if (nudged) {
        stop = "no_answer";
        break;
      }
      nudged = true;
      messages.push({ role: "user", content: NUDGE });
      continue;
    }
    const results = [];
    for (const call of calls) {
      const out = await arm.handle(call.name, call.input);
      if (out.answer) {
        answer = out.answer;
        results.push({ type: "tool_result", tool_use_id: call.id, content: "Answer recorded." });
      } else {
        results.push({ type: "tool_result", tool_use_id: call.id, content: out.text, ...(out.isError ? { is_error: true } : {}) });
      }
    }
    messages.push({ role: "user", content: results });
    if (answer) {
      stop = "answered";
      break;
    }
  }
  return { answer, stop, detail, turns, usage, ...(keepTranscript ? { transcript: messages } : {}) };
}
