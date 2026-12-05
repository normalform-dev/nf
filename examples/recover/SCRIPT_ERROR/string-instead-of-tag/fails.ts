// Question: How many customers does each region have?
// Uses: sql
export const meta = { name: "customers-per-region", description: "The number of customers in each region" } satisfies ScriptMeta;

export default async function (args: { column: string }) {
  const text = `SELECT ${args.column}, COUNT(*) AS customers FROM customers GROUP BY 1 ORDER BY 1`;
  // @ts-expect-error: sql is a tag, not a function of a string
  return await sql(text);
}
