// Question: How many orders do the shop and the archive each hold?
// Uses: source, parallel, meta.sources
// The script is right; the run named a source nf.yaml does not have. nf sources lists them: use archive.
export const meta = { name: "order-counts", description: "The orders of the shop and of the archive", sources: "many" } satisfies ScriptMeta;

export default async function () {
  const [shop, archive] = await parallel([
    () => sql`SELECT COUNT(*) AS n FROM orders`,
    () => source("archive").sql`SELECT COUNT(*) AS n FROM orders`,
  ]);
  return { shop: shop?.[0]?.n ?? null, archive: archive?.[0]?.n ?? null };
}
