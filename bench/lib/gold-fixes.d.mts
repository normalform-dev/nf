// Types of gold-fixes.mjs, for the unit tests.
export interface GoldFix {
  index: number;
  action: "port" | "fix" | "drop" | "keep";
  original_sql: string;
  sql?: string;
  reason?: string;
  gold_order?: "undetermined";
}
export declare function applyGoldFixes<Q extends { gold: string }>(
  raw: readonly { sql: string }[],
  questions: readonly Q[],
  fixes: { questions: readonly GoldFix[] },
): (Q & { gold_fix?: "port" | "fix"; dropped?: string; gold_order?: "undetermined" })[];
