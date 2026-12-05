// Question: Which five products appear on the most order lines?
// Uses: sql, sql.limit
export const meta = { name: "top-skus", description: "The five SKUs with the most order lines" } satisfies ScriptMeta;

export default async function () {
  return await sql`SELECT sku, COUNT(*) AS lines FROM order_line GROUP BY sku ORDER BY COUNT(*) DESC, sku ${sql.limit(5)}`;
}
