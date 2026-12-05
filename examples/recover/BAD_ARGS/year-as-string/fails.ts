// Question: How many orders were placed in 2025?
// Uses: sql, meta.args
export const meta = { name: "orders-in-year", description: "The number of orders placed in one year", args: { type: "object", required: ["year"], properties: { year: { type: "integer" } } } } satisfies ScriptMeta;

export default async function (args: { year: number }) {
  const [row] = await sql`SELECT COUNT(*) AS n FROM orders WHERE order_date >= ${`${args.year}-01-01`} AND order_date < ${`${args.year + 1}-01-01`}`;
  return row!.n;
}
