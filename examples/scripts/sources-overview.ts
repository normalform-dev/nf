// Question: Which sources does this run have, on which engines, and how many tables does each hold?
// Uses: sources, source.name, source.card, source.catalog, meta.sources
export const meta = {
  name: "sources-overview",
  description: "Read each configured source's dialect card and count its tables",
  sources: "many",
} satisfies ScriptMeta;

export default async function () {
  const out = [];
  for (const s of sources) {
    const tables = await s.catalog.tables();
    out.push({
      source: s.name,
      engine: s.card.engine,
      level: s.card.level,
      limitClause: s.card.limit,
      tables: tables.length,
    });
  }
  return out;
}
