// Question: How many SKUs does the shop sell?
// Uses: sql, meta.name
// meta.name is kebab-case: lower-case words joined by hyphens.
export const meta = { name: "sku-count", description: "The number of distinct SKUs" } satisfies ScriptMeta;

export default async function () {
  const [row] = await sql`SELECT COUNT(DISTINCT sku) AS n FROM order_lines`;
  return row!.n;
}
