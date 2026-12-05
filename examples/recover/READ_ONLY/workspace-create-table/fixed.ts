// Question: How many 2025 orders did each region place, from a workspace table?
// Uses: local.table, local.sql
export const meta = { name: "region-orders", description: "Count 2025 orders per region in the workspace" } satisfies ScriptMeta;

export default async function () {
  await local.table("orders_2025", sql`
    SELECT o.id, r.name AS region FROM orders o JOIN customers c ON c.id = o.customer_id JOIN regions r ON r.id = c.region_id
    WHERE o.order_date >= ${"2025-01-01"} AND o.order_date < ${"2026-01-01"}`);
  // A derived table is made with local.table and a workspace query, not with CREATE TABLE.
  await local.table("per_region", local.sql`SELECT region, COUNT(*) AS orders FROM orders_2025 GROUP BY region`);
  return await local.sql`SELECT region, orders FROM per_region ORDER BY region`;
}
