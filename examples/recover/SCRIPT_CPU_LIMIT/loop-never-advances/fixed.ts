// Question: What do the first hundred order lines come to?
// Uses: sql, sql.decimal
export const meta = { name: "first-lines-total", description: "The total of the first hundred order lines" } satisfies ScriptMeta;

export default async function () {
  // Add up in SQL; a loop in the script that never awaits a call may run for at most 2 seconds.
  const [row] = await sql`SELECT ${sql.decimal(sql`SUM(amount)`, 2)} AS total FROM (SELECT amount FROM order_lines ORDER BY id ${sql.limit(100)}) first_lines`;
  return row!.total;
}
