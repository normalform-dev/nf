// Question: Which order lines did the Central region sell in December 2025, as a file?
// Uses: save, sql
export const meta = { name: "central-december-lines", description: "Write the Central region's December 2025 order lines to a file" } satisfies ScriptMeta;

// The script is right; the run was not. save() writes into the run folder, which --no-journal leaves out, so run
// the script without --no-journal. When no file is needed, return the rows instead of saving them.
export default async function () {
  const lines = await sql`
    SELECT l.id, o.order_date, l.sku, l.quantity, l.amount
    FROM order_lines l
    JOIN orders o ON o.id = l.order_id
    JOIN customers c ON c.id = o.customer_id
    JOIN regions r ON r.id = c.region_id
    WHERE r.name = ${"Central"} AND o.order_date >= ${"2025-12-01"} AND o.order_date < ${"2026-01-01"}
    ORDER BY l.id`;
  const file = await save("central-december-lines", lines);
  return { file: file.path, rows: file.rows };
}
