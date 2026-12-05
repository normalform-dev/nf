// Question: What was the revenue of each month, for as many months as the statement budget allows?
// Uses: budget, budget.statements, budget.rows, budget.seconds, meta.budget, sql.decimal, log
export const meta = {
  name: "budget-aware",
  description: "One statement per month, stopping cleanly before the statement budget runs out",
  budget: { statements: 6, rows: 1000 },
} satisfies ScriptMeta;

export default async function () {
  const months: { month: string; revenue: string }[] = [];
  for (let m = 1; m <= 12; m++) {
    // Leave the budget unspent rather than let the next call end the run with BUDGET_EXCEEDED.
    if (budget.statements.remaining() === 0) {
      log(`stopping after ${months.length} months: the statement budget is spent`);
      break;
    }
    const from = `2025-${String(m).padStart(2, "0")}-01`;
    const to = m === 12 ? "2026-01-01" : `2025-${String(m + 1).padStart(2, "0")}-01`;
    const [row] = await sql`
      SELECT ${sql.decimal(sql`SUM(l.amount)`, 2)} AS revenue
      FROM order_lines l JOIN orders o ON o.id = l.order_id
      WHERE o.order_date >= ${from} AND o.order_date < ${to}`;
    months.push({ month: from.slice(0, 7), revenue: row!.revenue as string });
  }
  return {
    months,
    complete: months.length === 12,
    statements: { total: budget.statements.total, spent: budget.statements.spent() },
    rows: { total: budget.rows.total, spent: budget.rows.spent() },
    seconds: budget.seconds.total,
  };
}
