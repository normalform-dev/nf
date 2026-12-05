// Question: What did all order lines come to?
// Uses: sql, query.opts
export const meta = { name: "all-lines-total", description: "The total of every order line" } satisfies ScriptMeta;

export default async function () {
  const lines = await sql`SELECT amount FROM order_lines`.opts({ limit: 60000 });
  let cents = 0;
  for (const l of lines) cents += Math.round(Number(l.amount) * 100);
  return (cents / 100).toFixed(2);
}
