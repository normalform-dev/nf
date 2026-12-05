// Question: What was the Central region's revenue in 2025?
// Uses: sql, sql.decimal, meta.returns
export const meta = { name: "central-revenue", description: "The Central region's 2025 revenue", returns: { type: "object", required: ["revenue"], properties: { revenue: { type: "string" } } } } satisfies ScriptMeta;

// An exact decimal arrives as a string with its scale, such as "1463915.10", so meta.returns declares a string.
export default async function () {
  const [row] = await sql`
    SELECT ${sql.decimal(sql`SUM(l.amount)`, 2)} AS revenue
    FROM order_lines l JOIN orders o ON o.id = l.order_id JOIN customers c ON c.id = o.customer_id
    WHERE c.region_id = ${5} AND o.order_date >= ${"2025-01-01"} AND o.order_date < ${"2026-01-01"}`;
  return { revenue: row!.revenue };
}
