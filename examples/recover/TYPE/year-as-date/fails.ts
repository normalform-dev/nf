// Question: How many orders were placed in 2025?
// Uses: sql
export const meta = { name: "orders-2025", description: "The number of orders placed in 2025" } satisfies ScriptMeta;

export default async function () {
  const [row] = await sql`SELECT COUNT(*) AS n FROM orders WHERE order_date >= ${"2025"} AND order_date < ${"2026"}`;
  return row!.n;
}
