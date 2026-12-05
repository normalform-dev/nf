// Question: How many orders are open, and how many returned?
// Uses: parallel, sql
export const meta = { name: "open-and-returned", description: "Counts of open and of returned orders" } satisfies ScriptMeta;

export default async function () {
  const [open, returned] = await parallel([
    () => sql`SELECT COUNT(*) AS n FROM orders WHERE status = ${"open"}`,
    () => sql`SELECT COUNT(*) AS n FROM orders WHERE state = ${"returned"}`,
  ]);
  return { open: open![0]!.n, returned: returned![0]!.n };
}
