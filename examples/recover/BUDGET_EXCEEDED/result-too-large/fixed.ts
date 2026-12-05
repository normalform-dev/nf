// Question: Which order lines did the Central region sell in 2025?
// Uses: sql, query.opts, save
export const meta = { name: "central-lines", description: "Every 2025 order line of the Central region" } satisfies ScriptMeta;

export default async function () {
  // Thousands of rows are a file, not an answer: save() writes them to the run folder.
  const file = await save("central-lines", await sql`
    SELECT l.id, o.order_date, l.sku, l.amount
    FROM order_lines l JOIN orders o ON o.id = l.order_id JOIN customers c ON c.id = o.customer_id
    WHERE c.region_id = ${5} AND o.order_date >= ${"2025-01-01"} AND o.order_date < ${"2026-01-01"}
    ORDER BY l.id`.opts({ limit: 10000 }));
  return { file: file.path, rows: file.rows };
}
