// Question: Which five customers spent the most?
// Uses: sql, sql.decimal, sql.limit
export const meta = { name: "top-spenders", description: "The five customers with the largest spend" } satisfies ScriptMeta;

export default async function () {
  return await sql`
    SELECT c.id, (SELECT ${sql.decimal(sql`SUM(l.amount)`, 2)} FROM order_lines l JOIN orders o ON o.id = l.order_id WHERE o.customer_id = c.id) AS spent
    FROM customers c ORDER BY 2 DESC NULLS LAST, c.id ${sql.limit(5)}`;
}
