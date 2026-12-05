// Question: What would the unit targets be after a rise of ten percent?
// Uses: local.table, local.sql
export const meta = { name: "raise-targets", description: "Raise a list of unit targets by ten percent" } satisfies ScriptMeta;

export default async function () {
  await local.table("targets", [{ sku: "SKU-0001", units: 400 }, { sku: "SKU-0002", units: 250 }]);
  // The workspace is read-only: compute the new values with a SELECT, or keep them with local.table(name, local.sql`...`).
  return await local.sql`SELECT sku, CAST(ROUND(units * 1.1) AS INTEGER) AS units FROM targets ORDER BY sku`;
}
