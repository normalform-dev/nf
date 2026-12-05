// Question: How much did the shop sell in 2025, and which statement, source and columns does the figure come from?
// Uses: sql, sql.decimal, rows.ref, rows.columns, rows.source, rows.elapsedMs, rows.truncated, rows.cached
export const meta = {
  name: "evidence-refs",
  description: "One figure, returned with the provenance of the rows it was read from",
} satisfies ScriptMeta;

export default async function () {
  const rows = await sql`
    SELECT ${sql.decimal(sql`SUM(l.amount)`, 2)} AS revenue
    FROM order_lines l JOIN orders o ON o.id = l.order_id
    WHERE o.order_date >= ${"2025-01-01"} AND o.order_date < ${"2026-01-01"}`;
  // The provenance is not part of the rows: JSON.stringify(rows) drops it, so copy what the answer should cite.
  return {
    revenue: rows[0]!.revenue,
    ref: rows.ref,
    source: rows.source,
    columns: rows.columns.map((c) => `${c.name} ${c.nativeType}`),
    truncated: rows.truncated,
    cached: rows.cached,
    timed: rows.elapsedMs >= 0,
  };
}
