// The shape of src/generated/surface.json, which scripts/gen-surface.ts writes from the contracts and nf guide and
// the MCP server read at run time, so that typescript stays a development dependency.
import { readFileSync } from "node:fs";

/** A global's member, such as catalog.profile, or a global itself. */
export interface MemberDoc {
  name: string;
  /** One per overload, as script.d.ts declares it, on one line and without its doc comment. */
  signatures: string[];
  /** The doc comment's first sentence, or "" when there is no doc comment. */
  summary: string;
  doc: string;
  /** The @example blocks of the doc comment. */
  examples: string[];
}

export interface GlobalDoc extends MemberDoc {
  kind: "const" | "function";
  members: MemberDoc[];
}

export interface Surface {
  version: string;
  globals: GlobalDoc[];
  /** The fields of ScriptMeta. */
  meta: { name: string; required: boolean; type: string; doc: string }[];
  /** Every error code, from CODES, CODE_DOCS and STOP_EXIT. */
  codes: {
    code: string;
    exit: number;
    owner: string;
    meaning: string;
    next: string;
    /** Whether a call inside parallel or pipeline that fails with it ends the run; null when it is raised only before the script starts. */
    endsRun: boolean | null;
  }[];
  exits: { exit: number; meaning: string; codes: string[] }[];
  /**
   * The envelope's top-level fields, and the error's fields that the schema describes. detail is what a field holds
   * beyond the schema's one-line description, which the reference and nf guide envelope print after it.
   */
  envelope: {
    field: string;
    required: boolean;
    description: string;
    detail?: string;
  }[];
  /** The budget keys and their defaults, null for a limit that is off by default. */
  limits: { key: string; default: number | null }[];
  /** One line per global, for the MCP run tool's description. */
  globalsIndex: string[];
}

let cached: Surface | undefined;
/** The generated surface. It is read on first use, so that commands which never need it do not depend on the file. */
export function surface(): Surface {
  cached ??= JSON.parse(
    readFileSync(new URL("../generated/surface.json", import.meta.url), "utf8"),
  ) as Surface;
  return cached;
}
