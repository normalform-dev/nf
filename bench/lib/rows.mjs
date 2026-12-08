// The answer shape the scorer reads, taken from the old benchmark's arms.mjs, which also loaded the removed sandbox.
export const MAX_ROWS = 10_000;
export function toRows(value) {
  const row = (v) => (Array.isArray(v) ? v : v !== null && typeof v === "object" ? Object.values(v) : [v]);
  if (Array.isArray(value)) return value.map(row);
  return [row(value)];
}
