// Question: How many SKUs does the shop sell?
// Uses: sql, meta.name
export const meta = { name: "SKU Count", description: "The number of distinct SKUs" } satisfies ScriptMeta;

export default async function () {
  const [row] = await sql`SELECT COUNT(DISTINCT sku) AS n FROM order_lines`;
  return row!.n;
}
