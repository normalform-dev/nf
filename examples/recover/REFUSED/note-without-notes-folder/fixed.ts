// Question: Up to which day does the shop hold orders, written down as a field note?
// Uses: sql
export const meta = { name: "last-order-day", description: "Measure the last order day and report it" } satisfies ScriptMeta;

// A run configured by MCP Toolbox files alone, with no nf.yaml, has no notes folder to keep a note in. Leave
// notes.propose out and put what was learned in the result, where the person can read it and its evidence.
export default async function () {
  const span = await sql`SELECT MAX(order_date) AS last_day FROM orders`;
  const { last_day } = span[0]!;
  return { lastDay: last_day, evidence: span.ref };
}
