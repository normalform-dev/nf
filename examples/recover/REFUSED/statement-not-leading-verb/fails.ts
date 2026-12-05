// Question: Which open orders from the first week of 2024 would be marked returned?
// Uses: propose
export const meta = { name: "return-stale-orders", description: "Propose marking the open orders of the first week of 2024 as returned" } satisfies ScriptMeta;

export default async function () {
  const change = await propose(sql`
    WITH stale AS (SELECT id FROM orders WHERE status = 'open' AND order_date < ${"2024-01-08"})
    UPDATE orders SET status = 'returned' WHERE id IN (SELECT id FROM stale)`);
  return change.affected;
}
