// Question: Can order 14070 be marked shipped?
// Uses: propose
export const meta = { name: "ship-order", description: "Propose marking one open order as shipped" } satisfies ScriptMeta;

// A write goes through propose() in a run started with --mode propose. A person approves its token, and only a
// later run in apply mode commits it. Never try to get a write past the read-only check another way.
export default async function () {
  const change = await propose(sql`UPDATE orders SET status = 'shipped' WHERE id = ${14070} AND status = 'open'`);
  return { token: change.token, affected: change.affected };
}
