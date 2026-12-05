// Question: Which region and month of 2025 had the highest share of returned orders, and which products drove it?
// Uses: phase, meta.phases, sql.bucket, sql.decimal, sql.limit, parallel, log
export const meta = {
  name: "investigate-returns",
  description: "Find the region-month with the highest return share, then look at its products and its region's year",
  phases: [
    { title: "Find", detail: "the return share of every region and month" },
    { title: "Explain", detail: "the products returned most in that month, and the region's share over the year" },
  ],
} satisfies ScriptMeta;

const YEAR = sql`o.order_date >= ${"2025-01-01"} AND o.order_date < ${"2026-01-01"}`;

export default async function () {
  phase("Find");
  const month = sql.bucket("month", sql.id("o", "order_date"));
  const found = await sql`
    SELECT r.name AS region, ${month} AS month, COUNT(*) AS orders,
           ${sql.decimal(sql`AVG(CASE WHEN o.status = 'returned' THEN 1.0 ELSE 0 END)`, 4)} AS share
    FROM orders o JOIN customers c ON c.id = o.customer_id JOIN regions r ON r.id = c.region_id
    WHERE ${YEAR}
    GROUP BY r.name, ${month}
    ORDER BY AVG(CASE WHEN o.status = 'returned' THEN 1.0 ELSE 0 END) DESC, 1, 2 ${sql.limit(1)}`.opts({ label: "return share by region and month" });
  const worst = found[0]!;
  const { region, month: worstMonth } = worst as { region: string; month: string };
  log(`highest return share: ${region} in ${worstMonth}`);

  phase("Explain");
  const [products, year] = await parallel([
    () => sql`
      SELECT l.sku, COUNT(*) AS returned_lines
      FROM order_lines l JOIN orders o ON o.id = l.order_id JOIN customers c ON c.id = o.customer_id JOIN regions r ON r.id = c.region_id
      WHERE r.name = ${region} AND ${month} = ${worstMonth} AND o.status = 'returned' AND ${YEAR}
      GROUP BY l.sku ORDER BY COUNT(*) DESC, l.sku ${sql.limit(3)}`.opts({ label: "products returned most" }),
    () => sql`
      SELECT ${sql.decimal(sql`AVG(CASE WHEN o.status = 'returned' THEN 1.0 ELSE 0 END)`, 4)} AS share
      FROM orders o JOIN customers c ON c.id = o.customer_id JOIN regions r ON r.id = c.region_id
      WHERE r.name = ${region} AND ${YEAR}`.opts({ label: "the region's share over the year" }),
  ]);
  if (!products || !year) throw new Error("a query failed");
  return {
    region,
    month: worstMonth,
    share: worst.share,
    orders: worst.orders,
    regionYearShare: year[0]!.share,
    topProducts: products.map((p) => ({ sku: p.sku, lines: Number(p.returned_lines) })),
    evidence: { find: found.ref, products: products.ref, year: year.ref },
  };
}
