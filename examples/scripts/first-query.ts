// Question: How many regions, customers, orders and order lines does the shop hold?
// Uses: sql, meta.name, meta.description
export const meta = {
  name: "first-query",
  description: "Count the rows of the shop's four tables in one statement",
} satisfies ScriptMeta;

export default async function () {
  const [counts] = await sql`
    SELECT (SELECT COUNT(*) FROM regions) AS regions,
           (SELECT COUNT(*) FROM customers) AS customers,
           (SELECT COUNT(*) FROM orders) AS orders,
           (SELECT COUNT(*) FROM order_lines) AS order_lines`;
  return counts;
}
