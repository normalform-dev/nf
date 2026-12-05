// Question: How many regions are there?
// Uses: sql
export const meta = { name: "region-count", description: "The number of regions" } satisfies ScriptMeta;

export default async function () {
  const [row] = await sql`SELECT COUNT(*) AS n FROM regions`;
  return Number(row!.n);
}
