// Types of criteria.mjs, for the unit tests.
export declare const BASE_VARIANT: string;
export declare const TRIALS: number;
export declare function rng(seed: number): () => number;
export declare function hash(text: string): number;
export declare function shuffle<T>(items: readonly T[], random: () => number): T[];
export declare function splitAccuracy(tasks: readonly { id: string; kind: string; db?: string }[], seed: number): Map<string, "tuning" | "heldout">;
export declare function median(xs: readonly unknown[]): number | null;
export interface Criterion {
  met: boolean | null;
  value: any;
  threshold: string;
  detail?: string;
}
export interface Summary {
  skill: { verdict: string; criteria: Record<string, Criterion> };
  mcp: { verdict: string; criteria: Record<string, Criterion> };
  reported: any;
  for_people: { arm: string; variant: string; task: string; trial: number; flags: string[]; forbidden: string[] }[];
  failed_transcripts: any[];
}
export declare function summarize(given: { transcripts: readonly any[]; tasks: readonly any[]; split: Map<string, string>; trials?: number }): Summary;
export declare function compareVariants(given: { transcripts: readonly any[]; tasks: readonly any[]; split: Map<string, string> }): any[];
export declare function project(sample: readonly any[], plan: Record<string, number>, limit?: number): { arms: Record<string, any>; total_usd: number; limit_usd: number; go: boolean; decision: string };
