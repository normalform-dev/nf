// Question: Which customers placed the most orders, on a source where customer names are restricted?
// Uses: local.table, local.sql, sql.limit
export const meta = {
  name: "restricted-tokens",
  description: "Count orders per restricted name in the workspace, where each name is a keyed token",
} satisfies ScriptMeta;

export default async function () {
  // On the archive, customers.name is restricted. A statement may return it only as a plain column, and each
  // value arrives as a token (the same token for the same name), so the counting happens in the workspace.
  await local.table("orders_by_name", sql`SELECT o.id, c.name FROM orders o JOIN customers c ON c.id = o.customer_id`);
  const top = await local.sql`
    SELECT name, COUNT(*) AS orders FROM orders_by_name
    GROUP BY name ORDER BY COUNT(*) DESC, name ${local.sql.limit(3)}`;
  return top.map((r) => ({ customer: r.name, orders: Number(r.orders) }));
}
