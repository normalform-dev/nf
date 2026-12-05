// Question: What did each of the ten largest orders come to?
// Uses: sql, sql.decimal, sql.limit
export const meta = { name: "largest-orders", description: "The ten orders with the largest totals" } satisfies ScriptMeta;

export default async function () {
  // One join and one GROUP BY read the order lines once.
  return await sql`
    SELECT l.order_id AS id, ${sql.decimal(sql`SUM(l.amount)`, 2)} AS total
    FROM order_lines l GROUP BY l.order_id ORDER BY SUM(l.amount) DESC, l.order_id ${sql.limit(10)}`;
}
