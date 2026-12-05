// Question: How many orders were placed in the 30 days up to a given day?
// Uses: sql
export const meta = { name: "recent-orders", description: "Orders in the 30 days up to a day", args: { type: "object", required: ["day"], properties: { day: { type: "string" } } } } satisfies ScriptMeta;

export default async function () {
  const today = new Date();
  const from = new Date(today.getTime() - 30 * 86400000).toISOString().slice(0, 10);
  const [row] = await sql`SELECT COUNT(*) AS n FROM orders WHERE order_date > ${from}`;
  return row!.n;
}
