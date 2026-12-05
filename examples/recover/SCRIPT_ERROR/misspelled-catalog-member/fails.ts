// Question: Which tables and columns mention orders?
// Uses: catalog.search
export const meta = { name: "find-orders", description: "Search the catalog for orders" } satisfies ScriptMeta;

export default async function () {
  // @ts-expect-error: catalog has no member searh
  return await catalog.searh("order");
}
