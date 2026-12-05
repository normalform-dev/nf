// Types of arms.mjs, for the unit tests.
export interface ArmStats {
  statements: number;
  refused: number;
  errors: number;
  toolCalls: number;
}
export declare const ARMS: string[];
export declare const BASELINE_ARMS: string[];
export declare const C_CALLS: string[];
export declare function missingCatalogCalls(
  database: string,
  options?: { runtime?: { run: (options: any) => Promise<{ envelope: any }>; connectPostgres: (cfg: any) => Promise<any> } },
): Promise<string[]>;
export declare function countEvidence(stats: ArmStats, envelope: { evidence: readonly { kind: string; source?: string; statement?: string; error?: { code: string } }[] }): void;
export interface Arm {
  system: string;
  tools: { name: string }[];
  stats: ArmStats;
  proposals: { run: string; notes: string[]; refs: string[] }[];
  handle(tool: string, input: unknown): Promise<{ text?: string; isError?: boolean; answer?: unknown[][]; resultId?: string }>;
  close(): Promise<void>;
}
export declare function createArm(
  name: string,
  options: {
    pool?: unknown;
    database: string;
    notesDir?: string;
    propose?: boolean;
    runtime?: { run: (options: any) => Promise<{ envelope: any }>; connectPostgres: (cfg: any) => Promise<any> };
  },
): Promise<Arm>;
