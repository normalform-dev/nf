// Question: How many orders were placed in the 30 days up to a given day?
// Uses: sql, args
export const meta = { name: "recent-orders", description: "Orders in the 30 days up to a day", args: { type: "object", required: ["day"], properties: { day: { type: "string" } } } } satisfies ScriptMeta;

export default async function () {
  // A script has no clock: the day comes in args, and the database does the date arithmetic.
  const [row] = await sql`
    SELECT COUNT(*) AS n FROM orders
    WHERE order_date > CAST(${args.day as string} AS DATE) - 30 AND order_date <= CAST(${args.day as string} AS DATE)`;
  return row!.n;
}
