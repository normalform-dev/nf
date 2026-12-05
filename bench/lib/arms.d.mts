// Types of arms.mjs, for the unit tests.
export interface ArmStats {
  statements: number;
  refused: number;
  errors: number;
  toolCalls: number;
}
export declare function countEvidence(stats: ArmStats, envelope: { evidence: readonly { kind: string; error?: { code: string } }[] }): void;
