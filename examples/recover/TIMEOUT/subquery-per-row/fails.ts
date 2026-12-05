// Question: What did each of the ten largest orders come to?
// Uses: sql, sql.decimal, sql.limit
export const meta = { name: "largest-orders", description: "The ten orders with the largest totals" } satisfies ScriptMeta;

export default async function () {
  // A subquery per order scans every order line once for each of 20,000 orders.
  return await sql`
    SELECT o.id, (SELECT ${sql.decimal(sql`SUM(l.amount)`, 2)} FROM order_lines l WHERE l.order_id = o.id) AS total
    FROM orders o ORDER BY 2 DESC NULLS LAST, o.id ${sql.limit(10)}`;
}
