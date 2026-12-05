// Question: How many customers in each region spent more in 2025 than their region's median customer?
// Uses: local.table, local.sql, sql.decimal
export const meta = {
  name: "above-median",
  description: "Load every customer's 2025 spend into the workspace and compare it with the region's median there",
} satisfies ScriptMeta;

export default async function () {
  // About 2,000 rows: more than a call's default limit of 1,000, which a load into the workspace does not have.
  const spend = await local.table("spend", sql`
    SELECT r.name AS region, c.id AS customer, ${sql.decimal(sql`SUM(l.amount)`, 2)} AS spent
    FROM order_lines l
    JOIN orders o ON o.id = l.order_id
    JOIN customers c ON c.id = o.customer_id
    JOIN regions r ON r.id = c.region_id
    WHERE o.order_date >= ${"2025-01-01"} AND o.order_date < ${"2026-01-01"}
    GROUP BY r.name, c.id`);
  const byRegion = await local.sql`
    WITH m AS (SELECT region, MEDIAN(spent) AS median FROM spend GROUP BY region)
    SELECT s.region, COUNT(*) AS customers, SUM(CASE WHEN s.spent > m.median THEN 1 ELSE 0 END) AS above
    FROM spend s JOIN m ON m.region = s.region
    GROUP BY s.region ORDER BY s.region`;
  return { loaded: spend.rows, byRegion: byRegion.map((r) => ({ region: r.region, customers: Number(r.customers), above: Number(r.above) })) };
}
