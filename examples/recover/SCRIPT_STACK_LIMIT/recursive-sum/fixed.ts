// Question: What do all orders' line counts add up to?
// Uses: sql
export const meta = { name: "line-count", description: "The number of order lines, added order by order" } satisfies ScriptMeta;

export default async function () {
  // Add up in SQL; a recursion as deep as the rows are many runs out of stack.
  const [row] = await sql`SELECT COUNT(*) AS n FROM order_lines`;
  return row!.n;
}
