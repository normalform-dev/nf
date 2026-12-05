// Question: Which customer names placed the most orders?
// Uses: sql, sql.limit
export const meta = { name: "top-names", description: "The customers with the most orders, by name" } satisfies ScriptMeta;

export default async function () {
  return await sql`
    SELECT c.name, COUNT(*) AS orders FROM orders o JOIN customers c ON c.id = o.customer_id
    GROUP BY c.name ORDER BY COUNT(*) DESC ${sql.limit(3)}`;
}
