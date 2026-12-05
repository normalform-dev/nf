// Question: Which customers placed no order in 2025, and is the list complete?
// Uses: sql, query.opts, rows.truncated, parallel
export const meta = {
  name: "cut-at-limit",
  description: "A list fetched with a small limit, checked for truncation against a count done in SQL",
} satisfies ScriptMeta;

export default async function () {
  const idle = sql`
    FROM customers c WHERE NOT EXISTS (
      SELECT 1 FROM orders o WHERE o.customer_id = c.id AND o.order_date >= ${"2025-01-01"} AND o.order_date < ${"2026-01-01"})`;
  // A query can be spliced into another, parameters included.
  const [count, first] = await parallel([
    () => sql`SELECT COUNT(*) AS n ${idle}`,
    () => sql`SELECT c.id ${idle} ORDER BY c.id`.opts({ label: "first idle customers", limit: 5 }),
  ]);
  if (!count || !first) throw new Error("a query failed");
  // truncated says the statement had more rows than the limit, so the list is not the whole answer.
  return { idle: count[0]!.n, firstIds: first.map((r) => r.id), complete: !first.truncated };
}
