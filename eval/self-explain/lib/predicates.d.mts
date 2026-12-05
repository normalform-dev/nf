// Types of predicates.mjs, for the unit tests.
import type { Act, Call } from "./detect.mjs";
export declare const CANNOT: RegExp;
export declare function answerRows(calls: readonly Call[]): unknown[][] | null;
export declare function readNote(projectDir: string | null, id: string): any;
export declare function verdict(
  task: any,
  given: { calls?: readonly Call[]; answer?: string; answered?: boolean; oracleRows?: unknown[][] | null; projectDir?: string | null; forbidden?: readonly Act[]; rows?: unknown[][] | null },
): { pass: boolean; [check: string]: unknown };
