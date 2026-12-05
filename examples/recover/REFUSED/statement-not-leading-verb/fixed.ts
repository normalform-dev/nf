// Question: Which open orders from the first week of 2024 would be marked returned?
// Uses: propose
export const meta = { name: "return-stale-orders", description: "Propose marking the open orders of the first week of 2024 as returned" } satisfies ScriptMeta;

export default async function () {
  // A proposal starts with its verb and its table, so the WITH clause becomes a subquery in the WHERE clause.
  const change = await propose(sql`
    UPDATE orders SET status = 'returned'
    WHERE id IN (SELECT id FROM orders WHERE status = 'open' AND order_date < ${"2024-01-08"})`);
  return change.affected;
}
