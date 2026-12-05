// Question: Which order lines did the Central region sell in 2025, as a file rather than in the envelope?
// Uses: save, sql, query.opts, meta.budget
export const meta = {
  name: "big-result",
  description: "Write several thousand rows to a file in the run folder and return only where they went",
  budget: { resultBytes: 10000 },
} satisfies ScriptMeta;

export default async function () {
  const lines = await sql`
    SELECT l.id, o.order_date, l.sku, l.quantity, l.amount
    FROM order_lines l
    JOIN orders o ON o.id = l.order_id
    JOIN customers c ON c.id = o.customer_id
    JOIN regions r ON r.id = c.region_id
    WHERE r.name = ${"Central"} AND o.order_date >= ${"2025-01-01"} AND o.order_date < ${"2026-01-01"}
    ORDER BY l.id`.opts({ label: "Central's 2025 lines", limit: 20000 });
  if (lines.truncated) throw new Error("more lines than the limit: raise it, or filter further");
  // The rows are far larger than the result budget of 10,000 bytes, so they go to a file.
  const file = await save("central-2025-lines", lines);
  return { file: file.path, rows: file.rows, columns: file.columns };
}
