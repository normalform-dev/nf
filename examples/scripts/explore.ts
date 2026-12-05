// Question: What is in the order_lines table, and which of its columns hold money?
// Uses: catalog.search, catalog.sample, catalog.profile
export const meta = {
  name: "explore",
  description: "Find the tables about orders, look at a few order lines, and profile each column",
} satisfies ScriptMeta;

export default async function () {
  const hits = await catalog.search("order");
  const sample = await catalog.sample("order_lines", 3);
  const profile = await catalog.profile("order_lines");
  // A compact summary: the agent reads this, not every row of the profile.
  return {
    tables: [...new Set(hits.filter((h) => h.kind === "table").map((h) => h.table))].sort(),
    sampleColumns: sample.columns.map((c) => c.name),
    columns: profile.map((p) => ({
      column: p.column, type: p.type, nulls: p.nullShare, distinct: p.distinct, min: p.min, max: p.max,
    })),
    money: profile.filter((p) => p.type === "decimal").map((p) => p.column),
  };
}
