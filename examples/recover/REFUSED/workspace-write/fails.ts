// Question: What would the unit targets be after a rise of ten percent?
// Uses: local.table, local.sql, propose
export const meta = { name: "raise-targets", description: "Raise a list of unit targets by ten percent" } satisfies ScriptMeta;

export default async function () {
  await local.table("targets", [{ sku: "SKU-0001", units: 400 }, { sku: "SKU-0002", units: 250 }]);
  await propose(local.sql`UPDATE targets SET units = units * 1.1`);
  return await local.sql`SELECT sku, units FROM targets ORDER BY sku`;
}
