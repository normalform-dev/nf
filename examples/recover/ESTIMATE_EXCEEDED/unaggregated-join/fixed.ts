// Question: What was each region's revenue?
// Uses: sql, sql.decimal
export const meta = { name: "region-revenue", description: "Revenue per region over all orders" } satisfies ScriptMeta;

export default async function () {
  // Grouped in SQL, the optimizer expects five rows rather than 60,000.
  return await sql`
    SELECT r.name AS region, ${sql.decimal(sql`SUM(l.amount)`, 2)} AS revenue
    FROM order_lines l JOIN orders o ON o.id = l.order_id JOIN customers c ON c.id = o.customer_id JOIN regions r ON r.id = c.region_id
    GROUP BY r.name ORDER BY r.name`;
}
