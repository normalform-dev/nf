// Question: When was the newest order of each status placed?
// Uses: sql
export const meta = { name: "newest-by-status", description: "The newest order date of each status" } satisfies ScriptMeta;

export default async function () {
  return await sql`SELECT status, MAX(order_date) AS newest, FROM orders GROUP BY status ORDER BY status`;
}
