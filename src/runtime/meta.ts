// meta: read without running the script, checked before anything is sent.
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import { UsageError } from "./errors.js";

export interface Limits {
  statements: number;
  rows: number;
  seconds: number;
  /** Refuse a statement whose estimated rows exceed this. Unset: no estimate limit. */
  estimatedRows?: number;
  resultBytes: number;
  /** Bytes the run may write to artifacts with save(), across the run. */
  artifactBytes: number;
}
export const DEFAULT_LIMITS: Limits = {
  statements: 200,
  rows: 100_000,
  seconds: 120,
  resultBytes: 1_000_000,
  artifactBytes: 100_000_000,
};

export interface Meta {
  name: string;
  description: string;
  whenToUse?: string;
  phases?: { title: string; detail?: string }[];
  args?: Record<string, unknown>;
  returns?: Record<string, unknown>;
  sources?: "one" | "many";
  budget?: Partial<Limits>;
}

const ajv = new Ajv2020({ allErrors: true, strict: false });
const KEBAB = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const BUDGET_KEYS = [
  "statements",
  "rows",
  "seconds",
  "estimatedRows",
  "resultBytes",
  "artifactBytes",
] as const;

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * What is wrong with one budget entry, or null. Only seconds may be fractional: the other meters
 * count statements, rows and bytes, and the envelope reports their limits as integers.
 */
export function budgetProblem(key: string, value: unknown): string | null {
  if (!(BUDGET_KEYS as readonly string[]).includes(key))
    return `${key} is not a meter. Meters: ${BUDGET_KEYS.join(", ")}`;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    return `${key} must be a number of 0 or more`;
  if (key !== "seconds" && !Number.isInteger(value))
    return `${key} must be a whole number`;
  return null;
}

export function checkMeta(meta: unknown): Meta {
  const fail = (m: string): never => {
    throw new UsageError(`meta: ${m}`, "BAD_META");
  };
  if (!isObject(meta))
    fail("the script must export `const meta = { name, description, ... }`");
  const m = meta as Record<string, unknown>;
  if (typeof m.name !== "string" || !KEBAB.test(m.name))
    fail("name must be kebab-case, such as revenue-by-region");
  if (typeof m.description !== "string" || !m.description.trim())
    fail("description is required");
  if (m.whenToUse !== undefined && typeof m.whenToUse !== "string")
    fail("whenToUse must be a string");
  if (
    m.phases !== undefined &&
    (!Array.isArray(m.phases) ||
      !m.phases.every((p) => isObject(p) && typeof p.title === "string"))
  )
    fail("phases must be a list of { title, detail? }");
  if (m.sources !== undefined && m.sources !== "one" && m.sources !== "many")
    fail('sources must be "one" or "many"');
  for (const k of ["args", "returns"] as const) {
    if (m[k] === undefined) continue;
    if (!isObject(m[k])) fail(`${k} must be a JSON Schema object`);
    try {
      ajv.compile(m[k] as object);
    } catch (e) {
      fail(`${k} is not a valid JSON Schema: ${(e as Error).message}`);
    }
  }
  if (m.budget !== undefined) {
    if (!isObject(m.budget)) fail("budget must be an object");
    for (const [k, v] of Object.entries(m.budget as object)) {
      const problem = budgetProblem(k, v);
      if (problem) fail(`budget.${problem}`);
    }
  }
  return m as unknown as Meta;
}

const compiled = new WeakMap<object, ValidateFunction>();
function validator(schema: object): ValidateFunction {
  let v = compiled.get(schema);
  if (!v) {
    v = ajv.compile(schema);
    compiled.set(schema, v);
  }
  return v;
}

/** Check a value against a JSON Schema. Returns the problems, empty when it matches. */
export function schemaErrors(
  schema: object | undefined,
  value: unknown,
): string[] {
  if (!schema) return [];
  const v = validator(schema);
  if (v(value)) return [];
  return (v.errors ?? []).map(
    (e) => `${e.instancePath || "(root)"} ${e.message}`,
  );
}

/** The run's limits: the caller's ceiling, lowered by meta.budget. Never raised. */
export function resolveLimits(
  ceiling: Partial<Limits> | undefined,
  meta: Meta | undefined,
): Limits {
  const base: Limits = { ...DEFAULT_LIMITS };
  for (const k of BUDGET_KEYS) {
    const c = ceiling?.[k];
    if (c !== undefined) base[k] = c;
  }
  for (const k of BUDGET_KEYS) {
    const m = meta?.budget?.[k];
    if (m === undefined) continue;
    const cur = base[k];
    base[k] = cur === undefined ? m : Math.min(cur, m);
  }
  return base;
}
