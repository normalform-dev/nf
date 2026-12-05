// Types of sandbox.mjs, for the unit tests.
export declare const MAX_TOOL_CHARS: number;
export declare const CALL_TIMEOUT_MS: number;
export declare function gitRootAbove(dir: string): string | null;
export interface Root {
  root: string;
  project: string;
  home: string;
  runs: string;
  remove(): void;
}
export declare function makeRoot(base?: string): Root;
export declare function writeProject(project: string, files: { nfYaml: string; toolsYaml?: string }): void;
export declare function nfEnv(root: { home: string; runs: string }, from?: Record<string, string | undefined>): Record<string, string>;
export declare function outsideArgs(args: readonly string[], project: string): string[];
export declare function nfCommand(nfBin: string): { command: string; prefix: string[] };
export interface NfOutput {
  stdout: string;
  stderr: string;
  exit: number | null;
  refused?: string;
}
export declare function nfTool(options: { nfBin: string; project: string; env: Record<string, string>; timeoutMs?: number; refuse?: Record<string, string> }): (input: unknown) => Promise<NfOutput>;
export declare function showCall(out: NfOutput): string;
