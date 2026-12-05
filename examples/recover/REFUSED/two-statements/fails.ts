// Question: Can orders 14070 and 15137 both be marked returned?
// Uses: propose
export const meta = { name: "return-orders", description: "Propose marking two orders as returned" } satisfies ScriptMeta;

export default async function () {
  const change = await propose(sql`
    UPDATE orders SET status = 'returned' WHERE id = ${14070};
    UPDATE orders SET status = 'returned' WHERE id = ${15137}`);
  return change.affected;
}
