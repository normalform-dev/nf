// Question: For each region, who was its largest customer in 2025, and which product did that customer buy most?
// Uses: pipeline, sql, sql.decimal, sql.limit, phase
export const meta = {
  name: "fan-out",
  description: "One small query per region, then one per region's top customer, run as a pipeline",
} satisfies ScriptMeta;

const YEAR = { from: "2025-01-01", to: "2026-01-01" };

export default async function () {
  phase("Regions");
  const regions = await sql`SELECT id, name FROM regions ORDER BY id`;
  phase("Per region");
  // Each region goes through both stages as soon as its first stage is done; a failed call becomes null.
  const found = await pipeline(
    regions,
    async (region) => {
      const [top] = await sql`
        SELECT c.id, ${sql.decimal(sql`SUM(l.amount)`, 2)} AS revenue
        FROM order_lines l JOIN orders o ON o.id = l.order_id JOIN customers c ON c.id = o.customer_id
        WHERE c.region_id = ${region.id as number} AND o.order_date >= ${YEAR.from} AND o.order_date < ${YEAR.to}
        GROUP BY c.id ORDER BY SUM(l.amount) DESC, c.id ${sql.limit(1)}`.opts({ label: `top customer of ${region.name}` });
      return top!;
    },
    async (top, region) => {
      const [sku] = await sql`
        SELECT l.sku, SUM(l.quantity) AS units
        FROM order_lines l JOIN orders o ON o.id = l.order_id
        WHERE o.customer_id = ${top.id as number} AND o.order_date >= ${YEAR.from} AND o.order_date < ${YEAR.to}
        GROUP BY l.sku ORDER BY SUM(l.quantity) DESC, l.sku ${sql.limit(1)}`.opts({ label: `top product of customer ${top.id}` });
      return { region: region.name, customer: top.id, revenue: top.revenue, sku: sku!.sku, units: Number(sku!.units) };
    },
  );
  return found;
}
