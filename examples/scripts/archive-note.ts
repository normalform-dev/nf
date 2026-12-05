// Question: Up to which day does the archive hold orders, recorded as a field note on the archive?
// Uses: source, source.sql, source.notes, meta.sources
export const meta = {
  name: "archive-note",
  description: "Measure a fact on a second source and propose a note about it on that source",
  sources: "many",
} satisfies ScriptMeta;

export default async function () {
  const archive = source("archive");
  const span = await archive.sql`SELECT MIN(order_date) AS first_day, MAX(order_date) AS last_day FROM orders`;
  const { first_day, last_day } = span[0]!;
  // A note's evidence must be a statement on the source the note is about, so this uses the archive's own notes.
  const { id } = await archive.notes.propose({
    table: "orders",
    column: "order_date",
    text: `The archive holds orders from ${first_day} to ${last_day}; newer orders are only in the shop.`,
    evidence: [span.ref],
  });
  return { id, lastDay: last_day };
}
