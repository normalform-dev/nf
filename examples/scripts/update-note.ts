// Question: Do the field notes about orders.status still describe the data, and which ones does this run fix or delete?
// Uses: catalog.notes, catalog.profile, notes.update, notes.delete
export const meta = {
  name: "update-note",
  description: "Check the notes about a column against the data, rewrite the first that is out of date and delete its copies",
} satisfies ScriptMeta;

export default async function () {
  const about = (await catalog.notes("orders")).filter((n) => n.column === "status");
  const profile = await catalog.profile("orders");
  const status = profile.find((p) => p.column === "status")!;
  const values = status.top.map((t) => String(t.value)).sort();
  // Describe what the data looks like and how to query it, not counts that change with every order.
  const text = `orders.status is one of ${values.join(", ")}, in lower case; filter on these exact strings.`;
  const kept: string[] = [];
  const updated: string[] = [];
  const deleted: string[] = [];
  for (const n of about) {
    // A note that a person accepted is theirs: a run that updates or deletes it ends with REFUSED.
    if (!n.accepted_by.startsWith("auto:") || n.text === text) kept.push(n.id);
    else if (!updated.length) {
      await notes.update(n.id, { text, evidence: [status.ref] });
      updated.push(n.id);
    } else {
      await notes.delete(n.id);
      deleted.push(n.id);
    }
  }
  return { kept, updated, deleted };
}
