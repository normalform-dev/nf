// The library surface of Normal Form: what `import { run } from "normalform"` gives a program that hosts nf itself.
// It runs a script with run(), signs on with an adapter's connect function, proves an adapter with runConformance,
// and reads nf.yaml with loadConfig. The types of spec/adapter.d.ts come with it. The globals a script sees are
// declared in spec/script.d.ts, which is a file of globals rather than a module, so nf types writes it beside the scripts.

export type * from "../spec/adapter.js";
export type {
  MapepireAdapter,
  MapepireConfig,
} from "./adapters/mapepire/index.js";
export { connectMapepire } from "./adapters/mapepire/index.js";
export type { PostgresConfig } from "./adapters/postgres/index.js";
export { connectPostgres } from "./adapters/postgres/index.js";
export type { Config, SourceConfig } from "./cli/config.js";
export { loadConfig, resolveSource } from "./cli/config.js";
export type {
  CaseResult,
  ConformanceOptions,
  ConformanceReport,
  Level,
} from "./conformance/index.js";
export { runConformance } from "./conformance/index.js";
export type { Limits } from "./runtime/meta.js";
export type {
  Envelope,
  EnvelopeError,
  EvidenceEntry,
  Mode,
  RunOptions,
  RunOutcome,
  SourceSpec,
} from "./runtime/run.js";
export { run } from "./runtime/run.js";
