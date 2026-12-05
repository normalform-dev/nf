// Question: How many rows share each value of a column that the caller names?
// Uses: args, sql.id, sql.limit, catalog.columns, meta.whenToUse
export const meta = {
  name: "group-by-column",
  description: "Count the rows of a table per value of one of its columns, the ten most common first",
  whenToUse: "When the caller names the table and column at run time, as a saved script or an MCP tool does",
  args: {
    type: "object",
    required: ["table", "column"],
    properties: { table: { type: "string" }, column: { type: "string" } },
  },
} satisfies ScriptMeta;

export default async function () {
  // The global args holds the checked arguments, as the default function's parameter does.
  const { table, column } = args as { table: string; column: string };
  const known = await catalog.columns(table);
  if (!known.some((c) => c.name === column)) throw new Error(`${table} has no column ${column}; it has ${known.map((c) => c.name).join(", ")}`);
  // A name cannot be a bound parameter, so sql.id quotes it as a name.
  const col = sql.id(column);
  return await sql`SELECT ${col} AS value, COUNT(*) AS n FROM ${sql.id(table)} GROUP BY ${col} ORDER BY n DESC, value ${sql.limit(10)}`;
}
