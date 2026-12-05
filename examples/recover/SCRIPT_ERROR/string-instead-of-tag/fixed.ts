// Question: How many customers does each region have?
// Uses: sql, sql.id
export const meta = { name: "customers-per-region", description: "The number of customers in each region" } satisfies ScriptMeta;

export default async function (args: { column: string }) {
  // sql is a tagged template: values become bound parameters, and a name the caller gives goes through sql.id.
  return await sql`SELECT ${sql.id(args.column)}, COUNT(*) AS customers FROM customers GROUP BY 1 ORDER BY 1`;
}
