// MCP Toolbox import: read a tools.yaml unchanged, run its postgres-sql tools as named tools, and verify the
// identity whose token claims fill their parameters. The MCP server lists tools with listTools and calls one
// with invokeTool, which runs it through the same runtime as any script.
import { connectPostgres } from "../adapters/postgres/index.js";
import { UsageError } from "../runtime/errors.js";
import {
  type Mode,
  type RunOptions,
  type RunOutcome,
  run,
  type SourceSpec,
} from "../runtime/run.js";
import { postgresConfig, type Toolbox } from "./load.js";

export { verifyToken } from "./auth.js";
export {
  type AuthService,
  expandEnv,
  loadToolbox,
  type NamedTool,
  postgresConfig,
  type TemplateParameter,
  type Toolbox,
  type ToolboxSource,
  type ToolParameter,
  writeProblem,
} from "./load.js";
export {
  authEnvName,
  type BoundTools,
  bindTools,
  identityFromEnv,
  listTools,
  type ToolListing,
  toolsetTools,
} from "./tools.js";

/** A source spec for each source of a toolbox, connected through the native PostgreSQL adapter. */
export function toolboxSources(tb: Toolbox): Record<string, SourceSpec> {
  return Object.fromEntries(
    Object.values(tb.sources).map((s) => [
      s.name,
      { connect: () => connectPostgres(postgresConfig(s)) },
    ]),
  );
}

export interface InvokeOptions {
  /** A token for each auth service the call acts for, by service name. */
  identity?: Record<string, string>;
  /** The sources to connect. Default: the tool's own source, from the toolbox. */
  sources?: Record<string, SourceSpec>;
  /** Only a tool of this toolset may be called. */
  toolset?: string;
  runsDir?: string | null;
  storeResult?: boolean;
  budget?: RunOptions["budget"];
  mode?: Mode;
  progress?: RunOptions["progress"];
  tokenKeyFile?: RunOptions["tokenKeyFile"];
  traceTags?: RunOptions["traceTags"];
}

/**
 * Call one named tool with the given values, as a run of a one-line script that returns the tool's rows. The call
 * goes through run(), so it has the guard, the budgets, the journal and the envelope of any script; the envelope's
 * result is the rows.
 */
export async function invokeTool(
  tb: Toolbox,
  name: string,
  values: Record<string, unknown> | undefined,
  opts: InvokeOptions = {},
): Promise<RunOutcome> {
  // An unknown tool is refused before any source signs on.
  const source = Object.hasOwn(tb.tools, name)
    ? tb.tools[name]!.source
    : undefined;
  if (!source)
    throw new UsageError(
      `there is no tool ${name}. Tools: ${Object.keys(tb.tools).join(", ") || "none"}`,
    );
  const sources = opts.sources ?? { [source]: toolboxSources(tb)[source]! };
  return run({
    script: `export const meta = { name: "tool", description: "Calls one named tool", sources: "many" };
export default async function (args) {
  return await tools[args.tool](args.values);
}
`,
    args: { tool: name, values: values ?? {} },
    sources,
    ...(Object.hasOwn(sources, source) ? { defaultSource: source } : {}),
    toolbox: tb,
    ...(opts.identity ? { identity: opts.identity } : {}),
    ...(opts.toolset ? { toolset: opts.toolset } : {}),
    runsDir: opts.runsDir ?? null,
    storeResult: opts.storeResult,
    ...(opts.budget ? { budget: opts.budget } : {}),
    ...(opts.mode ? { mode: opts.mode } : {}),
    ...(opts.progress ? { progress: opts.progress } : {}),
    ...(opts.tokenKeyFile ? { tokenKeyFile: opts.tokenKeyFile } : {}),
    ...(opts.traceTags ? { traceTags: opts.traceTags } : {}),
  });
}
