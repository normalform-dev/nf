// Question: How many 2025 orders does each status have?
// Uses: sql
export const meta = { name: "status-count", description: "2025 orders per status" } satisfies ScriptMeta;

export default async function () {
  return await sql`
    SELECT status, COUNT(*) AS orders FROM orders
    WHERE order_dat >= ${"2025-01-01"} AND order_dat < ${"2026-01-01"}
    GROUP BY status ORDER BY status`;
}
