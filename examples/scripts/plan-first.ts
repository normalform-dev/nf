// Question: What columns would an export of every order line hold, and how many rows, before running it?
// Uses: sql, query.describe, query.explain, budget.rows
export const meta = {
  name: "plan-first",
  description: "Describe and explain a large query without running it, and compare its estimate with the rows budget",
} satisfies ScriptMeta;

export default async function () {
  const lines = sql`
    SELECT l.id, o.order_date, l.sku, l.quantity, l.amount
    FROM order_lines l JOIN orders o ON o.id = l.order_id`;
  // Neither call runs the statement: describe asks the parser, explain asks the optimizer.
  const columns = await lines.describe();
  const { estimatedRows } = await lines.explain();
  return {
    columns: columns.map((c) => `${c.name} ${c.type}`),
    estimatedRows,
    fitsRowsBudget: estimatedRows !== null && estimatedRows <= budget.rows.remaining(),
  };
}
