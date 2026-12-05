// Question: Which five customers spent the most?
// Uses: sql, sql.decimal, sql.limit
export const meta = { name: "top-spenders", description: "The five customers with the largest spend" } satisfies ScriptMeta;

export default async function () {
  // One join and one GROUP BY instead of a subquery per customer.
  return await sql`
    SELECT o.customer_id AS id, ${sql.decimal(sql`SUM(l.amount)`, 2)} AS spent
    FROM order_lines l JOIN orders o ON o.id = l.order_id
    GROUP BY o.customer_id ORDER BY SUM(l.amount) DESC, o.customer_id ${sql.limit(5)}`;
}
