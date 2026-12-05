// Question: Up to which day does the shop hold orders, written down as a field note?
// Uses: sql, notes.propose
export const meta = { name: "last-order-day", description: "Measure the last order day and propose a note about it" } satisfies ScriptMeta;

export default async function () {
  const span = await sql`SELECT MAX(order_date) AS last_day FROM orders`;
  const { last_day } = span[0]!;
  await notes.propose({ table: "orders", column: "order_date", text: `The shop holds orders up to ${last_day}.`, evidence: [span.ref] });
  return { lastDay: last_day };
}
