// Question: Can orders 14070 and 15137 both be marked returned?
// Uses: propose, parallel
export const meta = { name: "return-orders", description: "Propose marking two orders as returned" } satisfies ScriptMeta;

export default async function () {
  // One statement can do it: each proposal is one INSERT, UPDATE or DELETE.
  const change = await propose(sql`UPDATE orders SET status = 'returned' WHERE id IN ${[14070, 15137]}`);
  return change.affected;
}
