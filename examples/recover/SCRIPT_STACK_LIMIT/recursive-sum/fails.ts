// Question: What do all orders' line counts add up to?
// Uses: sql, query.opts
export const meta = { name: "line-count", description: "The number of order lines, added order by order" } satisfies ScriptMeta;

export default async function () {
  const perOrder = await sql`SELECT order_id, COUNT(*) AS n FROM order_lines GROUP BY order_id ORDER BY order_id`.opts({ limit: 20000 });
  const add = (i: number): number => (i === perOrder.length ? 0 : Number(perOrder[i]!.n) + add(i + 1));
  return add(0);
}
