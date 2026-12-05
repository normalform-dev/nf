// Question: How does an order line lead to its customer's region, column by column?
// Uses: catalog.columns, catalog.keys
export const meta = {
  name: "relations",
  description: "The primary and foreign keys of the shop's tables, and how many of their columns may not be null",
} satisfies ScriptMeta;

export default async function () {
  const primaryKeys: Record<string, string[]> = {};
  const links: string[] = [];
  let notNullColumns = 0;
  for (const table of ["order_lines", "orders", "customers", "regions"]) {
    for (const k of await catalog.keys(table)) {
      if (k.kind === "primary") primaryKeys[table] = k.columns;
      if (k.kind === "foreign" && k.references) links.push(`${table}.${k.columns.join(",")} -> ${k.references.table}.${k.references.columns.join(",")}`);
    }
    notNullColumns += (await catalog.columns(table)).filter((c) => !c.nullable).length;
  }
  return { primaryKeys, links: links.sort(), notNullColumns };
}
