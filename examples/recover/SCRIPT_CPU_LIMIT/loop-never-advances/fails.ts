// Question: What do the first hundred order lines come to?
// Uses: sql, query.opts
export const meta = { name: "first-lines-total", description: "The total of the first hundred order lines" } satisfies ScriptMeta;

export default async function () {
  const rows = await sql`SELECT amount FROM order_lines ORDER BY id`.opts({ limit: 100 });
  let cents = 0;
  let i = 0;
  while (i < rows.length) cents += Math.round(Number(rows[i]!.amount) * 100);
  return (cents / 100).toFixed(2);
}
