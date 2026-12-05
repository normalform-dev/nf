// Question: How many 2025 orders does each status have?
// Uses: sql
export const meta = { name: "status-count", description: "2025 orders per status" } satisfies ScriptMeta;

export default async function () {
  // The error listed the real columns: the column is order_date. catalog.columns("orders") lists them too.
  return await sql`
    SELECT status, COUNT(*) AS orders FROM orders
    WHERE order_date >= ${"2025-01-01"} AND order_date < ${"2026-01-01"}
    GROUP BY status ORDER BY status`;
}
