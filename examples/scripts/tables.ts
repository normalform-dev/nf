// Question: Which schemas and tables does the shop have, and about how many rows does each table hold?
// Uses: catalog, catalog.schemas, catalog.tables, parallel
export const meta = {
  name: "tables",
  description: "The shop's schemas, and its tables with the optimizer's row estimates",
} satisfies ScriptMeta;

export default async function () {
  const [schemas, tables] = await parallel([() => catalog.schemas(), () => catalog.tables()]);
  if (!schemas || !tables) throw new Error("a catalog call failed");
  return {
    defaultSchema: schemas.find((s) => s.default)?.schema ?? null,
    tables: tables.map((t) => ({ table: `${t.schema}.${t.name}`, kind: t.kind, rows: t.rows })),
  };
}
