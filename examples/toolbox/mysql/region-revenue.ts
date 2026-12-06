// Call the Toolbox file's region-revenue tool, and check its answer with SQL on the same MySQL source.
export const meta = {
  name: "region-revenue-mysql",
  description: "Revenue of the Central region, from a Toolbox tool and from SQL",
} satisfies ScriptMeta;

export default async () => {
  const [fromTool] = await tools["region-revenue"]({ region: "Central" });
  const [fromSql] = await sql`SELECT SUM(l.amount) AS revenue
    FROM order_lines l
    JOIN orders o ON o.id = l.order_id
    JOIN customers c ON c.id = o.customer_id
    JOIN regions r ON r.id = c.region_id
    WHERE r.name = ${"Central"}`;
  return { tool: Number(fromTool?.revenue), sql: Number(fromSql?.revenue) };
};
