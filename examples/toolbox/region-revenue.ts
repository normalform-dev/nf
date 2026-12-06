// Question: What is the Central region's revenue, asked through a Toolbox tool and checked with a sql call?
// Uses: tools, sql
export const meta = {
  name: "toolbox-region-revenue",
  description: "Call a Toolbox tool attached to a type: toolbox source, then check its answer with SQL",
} satisfies ScriptMeta;

export default async function () {
  const [fromTool] = await tools["region-revenue"]({ region: "Central" });
  const [fromSql] = await sql`
    SELECT SUM(l.amount)::float AS revenue
    FROM order_lines l
    JOIN orders o ON o.id = l.order_id
    JOIN customers c ON c.id = o.customer_id
    JOIN regions r ON r.id = c.region_id
    WHERE r.name = 'Central'`;
  return { tool: fromTool!.revenue, sql: fromSql!.revenue };
}
