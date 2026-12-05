// Question: Which of the caller's products missed their 2025 unit target, and by how much?
// Uses: local, local.table, local.sql, meta.args
export const meta = {
  name: "sku-targets",
  description: "Join a list the caller holds with sales from the shop, in the run's workspace",
  args: {
    type: "object",
    required: ["targets"],
    properties: {
      targets: {
        type: "array",
        items: { type: "object", required: ["sku", "units"], properties: { sku: { type: "string" }, units: { type: "integer" } } },
      },
    },
  },
} satisfies ScriptMeta;

export default async function (args: { targets: { sku: string; units: number }[] }) {
  // Rows the script holds become a workspace table.
  await local.table("targets", args.targets);
  // A query that is not awaited loads straight into the workspace; its rows never enter the script.
  await local.table("sold", sql`
    SELECT l.sku, SUM(l.quantity) AS units
    FROM order_lines l JOIN orders o ON o.id = l.order_id
    WHERE o.order_date >= ${"2025-01-01"} AND o.order_date < ${"2026-01-01"}
    GROUP BY l.sku`);
  return await local.sql`
    SELECT t.sku, t.units AS target, COALESCE(s.units, 0) AS sold, t.units - COALESCE(s.units, 0) AS short
    FROM targets t LEFT JOIN sold s ON s.sku = t.sku
    WHERE COALESCE(s.units, 0) < t.units
    ORDER BY short DESC, t.sku`;
}
