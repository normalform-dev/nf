// Dollars per million tokens on the Claude API, standard tier, from https://platform.claude.com/docs/en/about-claude/pricing
// as checked on 2026-12-05. cacheWrite is the 5-minute cache write, which is what the harness uses. Claude
// Haiku 5.5 costs more for a prompt over 100,000 tokens; the row holds its price below that. Check the page
// before a full run and update this table when a price changes.
export const PRICES = {
  "claude-sonnet-5-5": { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
  "claude-opus-5-5": { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
  "claude-sonnet-5": { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.2 },
};

/** The cost in dollars of a usage total. */
export function cost(model, t) {
  const p = PRICES[model];
  if (!p) throw new Error(`no price for ${model}: add it to bench/lib/prices.mjs`);
  return (t.uncached * p.input + t.cacheWrite * p.cacheWrite + t.cacheRead * p.cacheRead + t.output * p.output) / 1e6;
}
