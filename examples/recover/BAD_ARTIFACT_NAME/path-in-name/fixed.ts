// Question: Which order lines did the Central region sell in 2025, as a file?
// Uses: sql, query.opts, save
export const meta = { name: "central-file", description: "Save the Central region's 2025 lines to a file" } satisfies ScriptMeta;

export default async function () {
  // A plain name of letters, digits, _ and -; nf chooses the folder and the format.
  const file = await save("central-2025", await sql`
    SELECT l.id, o.order_date, l.sku, l.amount
    FROM order_lines l JOIN orders o ON o.id = l.order_id JOIN customers c ON c.id = o.customer_id
    WHERE c.region_id = ${5} AND o.order_date >= ${"2025-01-01"} AND o.order_date < ${"2026-01-01"}
    ORDER BY l.id`.opts({ limit: 10000 }));
  return file.path;
}
