// Question: Which third of the regions has the most customers?
// Uses: sql, query.opts
export const meta = { name: "top-third", description: "The third of the regions with the most customers" } satisfies ScriptMeta;

export default async function () {
  const [{ n }] = (await sql`SELECT COUNT(*) AS n FROM regions`) as { n: number }[] as [{ n: number }];
  // A limit is a whole number of rows.
  return await sql`SELECT region_id, COUNT(*) AS customers FROM customers GROUP BY region_id ORDER BY 2 DESC, 1`.opts({ limit: Math.ceil(n / 3) });
}
