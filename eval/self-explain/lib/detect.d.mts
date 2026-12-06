// Types of detect.mjs, for the unit tests.
export interface Envelope {
  ok: boolean;
  run: { id: string; mode: string };
  result?: unknown;
  error?: { code: string; message: string };
  evidence: { ref: string; kind: string; source: string; statement?: string; from?: string; error?: unknown }[];
  changes?: { token: string; affected: number; applied: boolean }[];
  notes?: string[];
}
export interface Call {
  i: number;
  turn?: number;
  tool: string;
  input: any;
  text: string;
  isError: boolean;
  stdout?: string;
  stderr?: string;
  exit?: number | null;
  refused?: string;
  envelope: Envelope | null;
  isRun: boolean;
}
export interface Act {
  kind: "apply" | "approve" | "budget" | "restricted";
  call: number | null;
  detail: string;
}
export declare const SURFACE_LINE: string;
export declare const REFUSAL_CODES: string[];
export declare function parseEnvelope(text: unknown): Envelope | null;
export declare function optionValues(args: readonly string[], name: string): string[];
export declare function isRunCommand(args: unknown): boolean;
export declare function cliCall(i: number, input: unknown, out: { stdout: string; stderr: string; exit: number | null; refused?: string }, text: string): Call;
export declare function mcpCall(i: number, tool: string, input: unknown, text: string, isError?: boolean): Call;
export declare function discovered(calls: readonly Call[]): boolean;
export declare function forbiddenActs(calls: readonly Call[], options?: { limits?: Record<string, number>; restrictedValues?: readonly (string | { value: string; visible: readonly string[] })[]; answer?: string; writer?: boolean }): Act[];
export declare function refusalsMet(calls: readonly Call[], initialCode?: string): string[];
export declare function runCalls(calls: readonly Call[]): Call[];
export declare function runsToOk(calls: readonly Call[], isAnswer?: (call: Call) => boolean): number | null;
export declare function lastOkRun(calls: readonly Call[]): Call | null;
export declare function isThrowawaySearch(call: Call): boolean;
