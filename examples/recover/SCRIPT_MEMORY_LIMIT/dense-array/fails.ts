// Question: How many orders hold the same product on more than one line?
// Uses: sql, query.opts
export const meta = { name: "repeated-skus", description: "Orders with a SKU on more than one line" } satisfies ScriptMeta;

export default async function () {
  const lines = await sql`SELECT order_id, sku FROM order_lines`.opts({ limit: 60000 });
  // One counter for every possible pair of order id and SKU number.
  const counts = new Array(20001 * 1000).fill(0);
  const orders = new Set<number>();
  for (const l of lines) {
    const k = (l.order_id as number) * 1000 + Number((l.sku as string).slice(4));
    if (++counts[k] === 2) orders.add(l.order_id as number);
  }
  return orders.size;
}
