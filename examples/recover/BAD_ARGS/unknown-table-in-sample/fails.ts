// Question: What do a few orders look like?
// Uses: catalog.sample
export const meta = { name: "peek-orders", description: "Three rows of the orders table" } satisfies ScriptMeta;

export default async function () {
  return await catalog.sample("order", 3);
}
