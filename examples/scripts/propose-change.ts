// Question: Can one customer's open 2024 orders be marked shipped, once a person approves the change?
// Uses: propose, apply, meta.args
export const meta = {
  name: "propose-change",
  description: "Propose an UPDATE in propose mode; commit it in a later apply run that holds the approved token",
  args: { type: "object", required: ["customer"], properties: { customer: { type: "integer" } } },
} satisfies ScriptMeta;

export default async function (args: { customer: number }) {
  // In propose mode the UPDATE runs in a transaction that is rolled back, and the envelope reports its token.
  const change = await propose(sql`
    UPDATE orders SET status = 'shipped'
    WHERE customer_id = ${args.customer} AND status = 'open' AND order_date < ${"2025-01-01"}`);
  // A person approves the token; only a run in apply mode with --approve <token> may commit it.
  if (!change.approved) return { token: change.token, affected: change.affected, sample: change.sample.after };
  const done = await apply(change);
  return { committed: done.committed, affected: done.affected };
}
