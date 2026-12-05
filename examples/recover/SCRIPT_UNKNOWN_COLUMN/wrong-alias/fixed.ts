// Question: What was the revenue of 2025?
// Uses: sql, sql.decimal
export const meta = { name: "revenue-2025", description: "Total revenue of 2025" } satisfies ScriptMeta;

export default async function () {
  const rows = await sql`
    SELECT ${sql.decimal(sql`SUM(l.amount)`, 2)} AS revenue
    FROM order_lines l JOIN orders o ON o.id = l.order_id WHERE o.order_date >= ${"2025-01-01"} AND o.order_date < ${"2026-01-01"}`;
  // Read the column by the alias the statement gives it; the error listed the real columns.
  return rows[0]!.revenue;
}
