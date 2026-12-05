// Question: What was the Central region's revenue in 2025, asked through the shop's named tool?
// Uses: tools
export const meta = {
  name: "named-tool",
  description: "Call a named tool from examples/tools.yaml with its parameters as one object",
} satisfies ScriptMeta;

export default async function () {
  // A name with a hyphen needs brackets: tools["revenue-by-region"].
  const rows = await tools["revenue-by-region"]({ region: "Central", year: 2025 });
  return { region: rows[0]!.region, revenue: rows[0]!.revenue, ref: rows.ref };
}
