// Question: Who was the largest customer of each region in one year, and what did they spend?
// Uses: sql, sql.decimal, sql.id, meta.args
export const meta = {
  name: "top-per-group",
  description: "The customer with the most revenue in each region, ranked in SQL with a window function",
  args: { type: "object", required: ["year"], properties: { year: { type: "integer" } } },
} satisfies ScriptMeta;

export default async function (args: { year: number }) {
  // Rank inside the database and return one row per region, rather than pull every customer into the script.
  return await sql`
    SELECT region, customer_id, ${sql.decimal(sql.id("revenue"), 2)} AS revenue FROM (
      SELECT r.name AS region, c.id AS customer_id, SUM(l.amount) AS revenue,
             ROW_NUMBER() OVER (PARTITION BY r.name ORDER BY SUM(l.amount) DESC, c.id) AS rank
      FROM order_lines l
      JOIN orders o ON o.id = l.order_id
      JOIN customers c ON c.id = o.customer_id
      JOIN regions r ON r.id = c.region_id
      WHERE o.order_date >= ${`${args.year}-01-01`} AND o.order_date < ${`${args.year + 1}-01-01`}
      GROUP BY r.name, c.id
    ) ranked
    WHERE rank = 1 ORDER BY region`;
}
