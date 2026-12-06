// Question: What values does orders.status hold, written down as a field note for the next agent?
// Uses: catalog.profile, notes, notes.propose
export const meta = {
  name: "propose-note",
  description: "Profile a column and write a field note whose evidence is the profile's own statement",
} satisfies ScriptMeta;

export default async function () {
  const profile = await catalog.profile("orders");
  const status = profile.find((p) => p.column === "status")!;
  // Name the values, not their counts: a count is one day's figure, and wrong after the next order.
  const values = status.top.map((t) => String(t.value)).sort();
  const text = `orders.status is one of ${values.join(", ")}.`;
  // Accepted by auto:<run id>, unless nf.yaml sets notes.accept: manual.
  const { id } = await notes.propose({ table: "orders", column: "status", text, evidence: [status.ref] });
  return { id, evidence: status.ref };
}
