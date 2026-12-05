// Question: Which tables and columns mention orders?
// Uses: catalog.search
export const meta = { name: "find-orders", description: "Search the catalog for orders" } satisfies ScriptMeta;

export default async function () {
  // The members of catalog are schemas, tables, columns, keys, notes, search, sample and profile.
  return await catalog.search("order");
}
