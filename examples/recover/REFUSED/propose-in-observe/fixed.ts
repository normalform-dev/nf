// Question: Can order 14070 be marked shipped?
// Uses: propose
export const meta = { name: "ship-order", description: "Propose marking one open order as shipped" } satisfies ScriptMeta;

// The script is right; the run was not. Run it with --mode propose: the change is made, reported and rolled back.
export default async function () {
  const change = await propose(sql`UPDATE orders SET status = 'shipped' WHERE id = ${14070} AND status = 'open'`);
  return { token: change.token, affected: change.affected };
}
