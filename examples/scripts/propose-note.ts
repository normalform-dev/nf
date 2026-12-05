// Question: What values does orders.status hold, written down as a field note for the next agent?
// Uses: catalog.profile, notes, notes.propose
export const meta = {
  name: "propose-note",
  description: "Profile a column and propose a field note whose evidence is the profile's own statement",
} satisfies ScriptMeta;

export default async function () {
  const profile = await catalog.profile("orders");
  const status = profile.find((p) => p.column === "status")!;
  const values = status.top.map((t) => `${t.value} (${t.count})`).join(", ");
  // The note is proposed, not accepted: a person accepts it with nf notes accept before any run sees it.
  const { id } = await notes.propose({
    table: "orders",
    column: "status",
    text: `orders.status holds ${status.distinct} values: ${values}.`,
    evidence: [status.ref],
  });
  return { id, evidence: status.ref };
}
