// Question: What did all order lines come to?
// Uses: sql, sql.decimal
export const meta = { name: "all-lines-total", description: "The total of every order line" } satisfies ScriptMeta;

export default async function () {
  // Add up in SQL: one row comes back instead of 60,000, and sql.decimal keeps the sum exact.
  const [row] = await sql`SELECT ${sql.decimal(sql`SUM(amount)`, 2)} AS total FROM order_lines`;
  return row!.total;
}
