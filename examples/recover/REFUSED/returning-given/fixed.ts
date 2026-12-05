// Question: Which rows would raising the quantity of SKU-0042's lines touch?
// Uses: propose
export const meta = { name: "raise-quantity", description: "Propose adding one unit to every line of a SKU" } satisfies ScriptMeta;

export default async function () {
  // nf adds RETURNING itself; the change reports the count and a sample of the rows before and after.
  const change = await propose(sql`UPDATE order_lines SET quantity = quantity + 1 WHERE sku = ${"SKU-0042"}`);
  return { affected: change.affected, after: change.sample.after.slice(0, 3) };
}
