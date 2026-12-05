// Question: What was each region's revenue?
// Uses: sql, query.opts
export const meta = { name: "region-revenue", description: "Revenue per region over all orders" } satisfies ScriptMeta;

export default async function () {
  const lines = await sql`
    SELECT r.name AS region, l.amount
    FROM order_lines l JOIN orders o ON o.id = l.order_id JOIN customers c ON c.id = o.customer_id JOIN regions r ON r.id = c.region_id`
    .opts({ limit: 60000 });
  const cents: Record<string, number> = {};
  for (const l of lines) cents[l.region as string] = (cents[l.region as string] ?? 0) + Math.round(Number(l.amount) * 100);
  return cents;
}
