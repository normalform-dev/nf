// Question: How many orders hold the same product on more than one line?
// Uses: sql
export const meta = { name: "repeated-skus", description: "Orders with a SKU on more than one line" } satisfies ScriptMeta;

export default async function () {
  // Count in SQL: the database groups the pairs, and the script gets one number.
  const [row] = await sql`
    SELECT COUNT(DISTINCT order_id) AS orders FROM (
      SELECT order_id, sku FROM order_lines GROUP BY order_id, sku HAVING COUNT(*) > 1) repeated`;
  return row!.orders;
}
