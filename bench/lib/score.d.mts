// Types of score.mjs, for the unit tests.
export declare function normalizeValue(v: unknown): string | boolean | null;
export declare function rowKey(row: readonly unknown[]): string;
export declare function hasTopLevelOrderBy(sql: string): boolean;
export declare function sameRows(predicted: readonly (readonly unknown[])[], gold: readonly (readonly unknown[])[], ordered: boolean): boolean;
export declare function score(
  predicted: readonly (readonly unknown[])[],
  gold: readonly (readonly unknown[])[],
  goldSql: string,
  options?: { orderDetermined?: boolean },
): { correct: boolean; correctSet: boolean; ordered: boolean };
