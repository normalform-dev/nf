// Question: Which 2025 orders does the shop have that the archive lacks, and what do they come to?
// Uses: source, source.sql, local.table, local.sql, meta.sources, sql.decimal
export const meta = {
  name: "two-sources",
  description: "Load order totals from two sources into the workspace and compare them there, returning totals only",
  sources: "many",
} satisfies ScriptMeta;

export default async function () {
  const archive = source("archive");
  const totals = (s: typeof sql) => s`
    SELECT o.id, o.order_date, ${s.decimal(sql`SUM(l.amount)`, 2)} AS total
    FROM orders o JOIN order_lines l ON l.order_id = o.id
    WHERE o.order_date >= ${"2025-01-01"} AND o.order_date < ${"2026-01-01"}
    GROUP BY o.id, o.order_date`;
  // Each load runs on its own source; about 9,000 rows each go straight into the workspace.
  await local.table("shop_orders", totals(sql));
  await local.table("archive_orders", totals(archive.sql));
  const [missing] = await local.sql`
    SELECT COUNT(*) AS orders, MIN(s.order_date) AS first_day, ${local.sql.decimal(local.sql`COALESCE(SUM(s.total), 0)`, 2)} AS total
    FROM shop_orders s LEFT JOIN archive_orders a ON a.id = s.id
    WHERE a.id IS NULL`;
  return { missingOrders: Number(missing!.orders), firstDay: missing!.first_day, total: missing!.total };
}
