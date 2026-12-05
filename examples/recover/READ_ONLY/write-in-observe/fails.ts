// Question: Can order 14070 be marked shipped?
// Uses: sql
export const meta = { name: "ship-order", description: "Mark one open order as shipped" } satisfies ScriptMeta;

export default async function () {
  return await sql`UPDATE orders SET status = 'shipped' WHERE id = ${14070} AND status = 'open'`;
}
