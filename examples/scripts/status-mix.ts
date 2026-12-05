// Question: What share of each year's orders was returned?
// Uses: sql, sql.bucket, sql.decimal, meta.returns
export const meta = {
  name: "status-mix",
  description: "Orders and returned orders per year, with the returned share as an exact decimal",
  returns: {
    type: "array",
    items: {
      type: "object",
      required: ["year", "orders", "returned", "share"],
      properties: { year: { type: "string" }, orders: { type: "integer" }, returned: { type: "integer" }, share: { type: "string" } },
    },
  },
} satisfies ScriptMeta;

export default async function () {
  const year = sql.bucket("year", sql.id("order_date"));
  const rows = await sql`
    SELECT ${year} AS year, COUNT(*) AS orders,
           SUM(CASE WHEN status = 'returned' THEN 1 ELSE 0 END) AS returned,
           ${sql.decimal(sql`SUM(CASE WHEN status = 'returned' THEN 1 ELSE 0 END) * 1.0 / COUNT(*)`, 4)} AS share
    FROM orders GROUP BY ${year} ORDER BY 1`;
  // meta.returns checks this value before the envelope is printed; a mismatch ends the run with RESULT_INVALID.
  return rows.map((r) => ({ year: r.year, orders: r.orders, returned: Number(r.returned), share: r.share }));
}
