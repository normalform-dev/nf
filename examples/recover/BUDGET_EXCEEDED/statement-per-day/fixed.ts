// Question: What was the revenue of each month of 2025?
// Uses: sql, sql.decimal, sql.bucket
export const meta = { name: "monthly-revenue", description: "2025 revenue per month" } satisfies ScriptMeta;

export default async function () {
  // One statement grouped by month, instead of one statement per day.
  const month = sql.bucket("month", sql.id("o", "order_date"));
  return await sql`
    SELECT ${month} AS month, ${sql.decimal(sql`SUM(l.amount)`, 2)} AS revenue
    FROM order_lines l JOIN orders o ON o.id = l.order_id
    WHERE o.order_date >= ${"2025-01-01"} AND o.order_date < ${"2026-01-01"}
    GROUP BY ${month} ORDER BY 1`;
}
