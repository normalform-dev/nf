// Question: What have earlier runs and people written down about the orders table, and where does "returned" appear?
// Uses: catalog.notes, catalog.search
export const meta = {
  name: "read-notes",
  description: "Read the accepted field notes about a table, and search names and notes for a word",
} satisfies ScriptMeta;

export default async function () {
  const about = await catalog.notes("orders");
  const hits = await catalog.search("returned");
  return {
    notes: about.map((n) => ({ column: n.column, text: n.text, acceptedBy: n.accepted_by })),
    search: hits.map((h) => ({ kind: h.kind, table: h.table, column: h.column })),
  };
}
