// Types of compare.mjs, for the unit tests.
import type { Kill } from "./full.mjs";

export interface Accuracy {
  accuracy: number | null;
  accuracy_set: number | null;
  reused: number;
}
export interface ComparisonRow {
  arm: string;
  dataset: string;
  questions: number;
  only_first: number;
  only_second: number;
  errors: number;
  first: Accuracy;
  second: Accuracy;
  diff: number | null;
  diff_set: number | null;
}
export type Verdict = "C beats B" | "C does not beat B" | "partial";
export interface Comparison {
  settings: { key: string; first: unknown; second: unknown; same: boolean }[];
  rows: ComparisonRow[];
  kill: { dataset: string; first: Verdict | null; second: Verdict | null; p_first: number | null; p_second: number | null; agrees: boolean | null }[];
}
export declare function verdict(k: Partial<Kill> | undefined | null): Verdict | null;
export declare function compareResults(first: any, second: any): Comparison;
export declare function formatComparison(cmp: Comparison, labels?: [string, string]): string;
