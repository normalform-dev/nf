// Question: What was the revenue of each month of 2025?
// Uses: sql, sql.decimal
export const meta = { name: "monthly-revenue", description: "2025 revenue per month" } satisfies ScriptMeta;

export default async function () {
  const byMonth: Record<string, number> = {};
  for (let d = 0; d < 365; d++) {
    const day = new Date(Date.UTC(2025, 0, 1 + d)).toISOString().slice(0, 10);
    const [row] = await sql`SELECT ${sql.decimal(sql`COALESCE(SUM(l.amount), 0)`, 2)} AS revenue FROM order_lines l JOIN orders o ON o.id = l.order_id WHERE o.order_date = ${day}`;
    byMonth[day.slice(0, 7)] = (byMonth[day.slice(0, 7)] ?? 0) + Number(row!.revenue);
  }
  return byMonth;
}
