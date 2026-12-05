// Question: What is the earliest and the latest order date of 2025?
// Uses: sql
export const meta = { name: "order-span", description: "The first and last order date of 2025" } satisfies ScriptMeta;

export default async function () {
  // A row is an object, so each column needs its own name.
  return await sql`
    SELECT MIN(order_date) AS first_day, MAX(order_date) AS last_day FROM orders
    WHERE order_date >= ${"2025-01-01"} AND order_date < ${"2026-01-01"}`;
}
