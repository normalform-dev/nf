// Question: How many customers are there?
// Uses: sql
export const meta = { name: "customer-count", description: "The number of customers" } satisfies ScriptMeta;

export async function main() {
  const [row] = await sql`SELECT COUNT(*) AS n FROM customers`;
  return row!.n;
}
