// Revenue and share of returned orders for each region in one year, from the sample shop: the TypeScript twin
// of region-report.sh. Two statements run at once, and the script joins their rows by region.
//   node examples/scripts/region-report.ts 2025      (in a project that depends on normalform)
import { source } from "normalform";

const year = Number(process.argv[2]);
if (!Number.isInteger(year)) throw new Error("usage: region-report.ts <year>");
const from = `${year}-01-01`;
const to = `${year + 1}-01-01`;
const shop = source("shop");

const [revenue, returns] = await Promise.all([
  shop.sql<{ region: string; revenue: string }>`
    SELECT r.name AS region, SUM(l.amount)::numeric(14,2) AS revenue
    FROM order_lines l JOIN orders o ON o.id = l.order_id
    JOIN customers c ON c.id = o.customer_id JOIN regions r ON r.id = c.region_id
    WHERE o.order_date >= ${from}::date AND o.order_date < ${to}::date
    GROUP BY r.name ORDER BY r.name`,
  shop.sql<{ region: string; returned: number; orders: number }>`
    SELECT r.name AS region, COUNT(*) FILTER (WHERE o.status = 'returned') AS returned, COUNT(*) AS orders
    FROM orders o JOIN customers c ON c.id = o.customer_id JOIN regions r ON r.id = c.region_id
    WHERE o.order_date >= ${from}::date AND o.order_date < ${to}::date
    GROUP BY r.name`,
]);

const byRegion = new Map(returns.map((r) => [r.region, r]));
const report = revenue.map(({ region, revenue }) => {
  const r = byRegion.get(region);
  return { region, revenue, returnedPct: r ? Math.round((100 * r.returned) / r.orders) : null };
});
console.log(JSON.stringify(report, null, 2));
