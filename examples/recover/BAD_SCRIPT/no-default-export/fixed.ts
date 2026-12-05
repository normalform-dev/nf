// Question: How many customers are there?
// Uses: sql
export const meta = { name: "customer-count", description: "The number of customers" } satisfies ScriptMeta;

export default async function () {
  const [row] = await sql`SELECT COUNT(*) AS n FROM customers`;
  return row!.n;
}
