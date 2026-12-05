// Question: Does the shop hold orphan rows or impossible values?
// Uses: parallel, phase, log, meta.phases
export const meta = {
  name: "integrity-checks",
  description: "Five independent checks run at once; each returns the number of rows that break a rule",
  phases: [{ title: "Checks", detail: "orphans, impossible values and orders with no lines" }],
} satisfies ScriptMeta;

export default async function () {
  phase("Checks");
  const checks = {
    linesWithoutOrder: sql`SELECT COUNT(*) AS n FROM order_lines l LEFT JOIN orders o ON o.id = l.order_id WHERE o.id IS NULL`,
    ordersWithoutCustomer: sql`SELECT COUNT(*) AS n FROM orders o LEFT JOIN customers c ON c.id = o.customer_id WHERE c.id IS NULL`,
    nonPositiveAmounts: sql`SELECT COUNT(*) AS n FROM order_lines WHERE amount <= 0 OR quantity <= 0`,
    unknownStatuses: sql`SELECT COUNT(*) AS n FROM orders WHERE status NOT IN ('open', 'shipped', 'returned')`,
    ordersWithoutLines: sql`SELECT COUNT(*) AS n FROM orders o WHERE NOT EXISTS (SELECT 1 FROM order_lines l WHERE l.order_id = o.id)`,
  };
  const names = Object.keys(checks) as (keyof typeof checks)[];
  // parallel takes functions, so each check starts only when parallel calls it.
  const results = await parallel(names.map((k) => () => checks[k].opts({ label: k })));
  const found: Record<string, number | null> = {};
  names.forEach((k, i) => {
    const rows = results[i];
    found[k] = rows ? Number(rows[0]!.n) : null;
    if (found[k]) log(`${k}: ${found[k]} rows`);
  });
  return found;
}
