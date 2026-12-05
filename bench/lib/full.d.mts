// Types of full.mjs, for the unit tests.
export interface Question {
  id: string;
  dataset: string;
  db_id: string;
  gold_order?: string;
}
export interface BenchRecord {
  id: string;
  dataset: string;
  arm: string;
  stop: string;
  correct: boolean;
  correct_set?: boolean;
  cost_usd?: number;
  reused?: string;
  baseline_correct?: boolean;
  proposals?: { run: string; notes: string[]; refs: string[] }[];
  [key: string]: unknown;
}
export interface PolicyNote {
  id: string;
  run: string;
  status: string;
  evidence: string[];
  accepted_by?: string | null;
}
export declare const WARMUP_SHARE: number;
export declare const REUSABLE_ARMS: string[];
export declare const POLICY_BY: string;
export declare const ALPHA: number;
export declare const RETRY_STOPS: Set<string>;
export declare function rng(seed: number): () => number;
export declare function splitWarmup<Q extends Question>(
  questions: readonly Q[],
  seed: number,
  share?: number,
): { warmup: Q[]; measure: Q[]; counts: Record<string, { usable: number; warmup: number; measure: number }> };
export declare function changedIds(check: { gold_changed?: Record<string, { ids?: string[] }> }): Set<string>;
export declare function reuseRecord(record: BenchRecord | undefined, question: Question, changed: Set<string>, from: string): BenchRecord | null;
export declare function reusePlan(input: {
  baseline: { name: string; model: string; effort: string; max_turns: number; results: BenchRecord[] };
  check: { gold_changed?: Record<string, { ids?: string[] }> };
  questions: readonly Question[];
  arms: readonly string[];
  settings: { model: string; effort: string; max_turns: number };
}): Map<string, BenchRecord>;
export declare function policyDecision(note: PolicyNote, runs: Map<string, Set<string>>): { accept: boolean; reason?: string };
export declare function proposalRuns(records: readonly BenchRecord[]): Map<string, Set<string>>;
export declare function applyPolicy(input: {
  dir: string;
  source: string;
  records: readonly BenchRecord[];
  notes: {
    readNotes(dir: string, source?: string): { notes: { note: PolicyNote }[]; invalid: { path: string }[] };
    acceptNote(dir: string, id: string, by: string, configured: readonly string[], connect: (source: string) => Promise<any>): Promise<unknown>;
  };
  connect: (source: string) => Promise<any>;
}): Promise<{ proposed: number; accepted: number; declined: { id: string; reason: string }[]; invalid: string[] }>;
export declare function binomialUpperTail(n: number, k: number): number;
export interface Kill {
  dataset: string;
  pairs: number;
  measured?: number;
  complete: boolean;
  excluded: number;
  c_correct: number;
  b_correct: number;
  c_only: number;
  b_only: number;
  p: number;
  alpha: number;
  c_beats_b: boolean;
}
export declare function killCriterion(records: readonly BenchRecord[], dataset: string, options?: { alpha?: number; measured?: number }): Kill;
export declare function killSentence(k: Kill): string;
export declare function freshCounts(questions: readonly Question[], arms: readonly string[], reused: Map<string, unknown>): Record<string, Record<string, number>>;
export declare function unansweredWarmup<Q extends Question>(warmup: readonly Q[], records: readonly BenchRecord[]): Q[];
