// Question: Which orders did one customer place in one month, and what did each come to?
// Uses: sql, sql.decimal, meta.args, query.opts, rows.truncated
export const meta = {
  name: "lookup",
  description: "One customer's orders in one month, with each order's total",
  args: {
    type: "object",
    required: ["customer", "month"],
    properties: { customer: { type: "integer" }, month: { type: "string", pattern: "^[0-9]{4}-[0-9]{2}$" } },
  },
} satisfies ScriptMeta;

export default async function (args: { customer: number; month: string }) {
  const from = `${args.month}-01`;
  const [y, m] = args.month.split("-").map(Number) as [number, number];
  const to = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
  // Every ${value} is a bound parameter, never text spliced into the statement.
  const orders = await sql`
    SELECT o.id, o.order_date, o.status, ${sql.decimal(sql`SUM(l.amount)`, 2)} AS total
    FROM orders o JOIN order_lines l ON l.order_id = o.id
    WHERE o.customer_id = ${args.customer} AND o.order_date >= ${from} AND o.order_date < ${to}
    GROUP BY o.id, o.order_date, o.status ORDER BY o.order_date, o.id`.opts({ label: "orders of the month", limit: 100 });
  return { customer: args.customer, month: args.month, complete: !orders.truncated, orders };
}
