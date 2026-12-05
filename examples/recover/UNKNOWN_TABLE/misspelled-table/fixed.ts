// Question: Which five products appear on the most order lines?
// Uses: sql, sql.limit, catalog.search
export const meta = { name: "top-skus", description: "The five SKUs with the most order lines" } satisfies ScriptMeta;

export default async function () {
  // catalog.search("order") finds the real name, order_lines, before a statement names it.
  const tables = await catalog.search("order");
  const name = tables.find((t) => t.kind === "table" && t.table.startsWith("order_line"))!.table;
  return await sql`SELECT sku, COUNT(*) AS lines FROM ${sql.id(name)} GROUP BY sku ORDER BY COUNT(*) DESC, sku ${sql.limit(5)}`;
}
