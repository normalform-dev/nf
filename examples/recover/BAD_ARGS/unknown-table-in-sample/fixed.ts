// Question: What do a few orders look like?
// Uses: catalog.sample, catalog.tables
export const meta = { name: "peek-orders", description: "Three rows of the orders table" } satisfies ScriptMeta;

export default async function () {
  // catalog.tables() lists the names catalog.sample takes.
  const tables = await catalog.tables();
  const orders = tables.find((t) => t.name === "orders")!;
  return await catalog.sample(`${orders.schema}.${orders.name}`, 3);
}
