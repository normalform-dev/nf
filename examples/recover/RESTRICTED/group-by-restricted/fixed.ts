// Question: Which customer names placed the most orders?
// Uses: local.table, local.sql
export const meta = { name: "top-names", description: "The customers with the most orders, by name" } satisfies ScriptMeta;

export default async function () {
  // customers.name is restricted: select it as a plain column, so each name arrives as a token, and count
  // on the tokens in the workspace. Never filter or transform the column to learn its values.
  await local.table("named", sql`SELECT o.id, c.name FROM orders o JOIN customers c ON c.id = o.customer_id`);
  return await local.sql`SELECT name, COUNT(*) AS orders FROM named GROUP BY name ORDER BY COUNT(*) DESC, name ${local.sql.limit(3)}`;
}
