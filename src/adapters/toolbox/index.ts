// The Toolbox adapter: one MCP Toolbox source, served by nf's Toolbox sidecar (toolbox/sidecar), an MCP server that
// nf starts as a child process and talks to over its standard input and output. The protocol is spec/toolbox-protocol.md.
// The sidecar opens the source with Toolbox's own code, so the Toolbox file is the source's whole configuration.
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  ReadBuffer,
  serializeMessage,
} from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { parseAllDocuments } from "yaml";
import type {
  Adapter,
  AdapterError,
  CatalogColumn,
  CatalogKey,
  CatalogSchema,
  CatalogTable,
  Column,
  DialectCard,
  ExecuteResult,
  Identity,
} from "../../../spec/adapter.js";
import { DbError, SignOnError, UsageError } from "../../runtime/errors.js";

export interface ToolboxConfig {
  name: string;
  /** The Toolbox tools.yaml, an absolute path. */
  file: string;
  /** The source's name in that file; the sidecar takes the file's only source when it is left out. */
  source?: string;
}

/** A Toolbox source's adapter, which also runs the Toolbox tools attached to the source. */
export interface ToolboxAdapter extends Adapter {
  /** The attached tools the sidecar left out, each with its reason, for the run's warnings. */
  readonly warnings: string[];
  callTool(
    name: string,
    args: unknown,
    options: { maxRows: number; timeoutMs: number; callId?: string },
  ): Promise<ExecuteResult>;
}

const BINARY = "nf-toolbox-sidecar";
const STDERR_LINES = 40;
/** The sidecar's own deadline for a statement is timeoutMs; the request waits this much longer for its answer. */
const REPLY_GRACE_MS = 5000;

/** Where the sidecar binary is: $NF_TOOLBOX_DIR, or .nf/toolbox in nf's own folder, where npm run build:toolbox puts it. */
export function sidecarPath(): string {
  if (process.env.NF_TOOLBOX_DIR)
    return join(process.env.NF_TOOLBOX_DIR, BINARY);
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const pkg = join(dir, "package.json");
    if (
      existsSync(pkg) &&
      JSON.parse(readFileSync(pkg, "utf8")).name === "normalform"
    )
      break;
    const up = dirname(dir);
    if (up === dir) throw new Error("cannot find nf's own package.json");
    dir = up;
  }
  return join(dir, ".nf", "toolbox", BINARY);
}

// Sidecars still running when nf exits are killed, so a crashed run leaves no process behind.
const live = new Set<ChildProcessWithoutNullStreams>();
let exitHookInstalled = false;
function track(child: ChildProcessWithoutNullStreams) {
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.on("exit", () => {
      for (const c of live) c.kill("SIGKILL");
    });
  }
  live.add(child);
  child.once("exit", () => live.delete(child));
}

/**
 * An MCP transport over a child process that nf spawns itself, rather than the SDK's StdioClientTransport, because
 * nf needs the child's exit code and the tail of its standard error to say why it failed to start.
 */
class SidecarTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  readonly tail: string[] = [];
  /** The _meta of the initialize result, which the SDK's Client does not keep. */
  initializeMeta?: Record<string, unknown>;
  exitCode: number | null = null;
  /** True once the sidecar has exited, by its own exit or by a signal. */
  gone = false;
  readonly exited: Promise<void>;
  private readonly buffer = new ReadBuffer();
  private readonly child: ChildProcessWithoutNullStreams;

  constructor(bin: string, args: string[]) {
    this.child = spawn(bin, args, { stdio: "pipe", env: process.env });
    track(this.child);
    this.exited = new Promise((resolve) =>
      this.child.once("close", (code) => {
        this.exitCode = code;
        this.gone = true;
        resolve();
        this.onclose?.();
      }),
    );
    this.child.on("error", (e) => this.onerror?.(e));
    this.child.stdout.on("data", (chunk: Buffer) => {
      this.buffer.append(chunk);
      for (;;) {
        let m: JSONRPCMessage | null;
        try {
          m = this.buffer.readMessage();
        } catch (e) {
          this.onerror?.(e as Error);
          continue;
        }
        if (!m) break;
        const result = (
          m as {
            result?: {
              protocolVersion?: unknown;
              _meta?: Record<string, unknown>;
            };
          }
        ).result;
        if (result?.protocolVersion !== undefined && !this.initializeMeta)
          this.initializeMeta = result._meta ?? {};
        this.onmessage?.(m);
      }
    });
    let partial = "";
    this.child.stderr.on("data", (chunk: Buffer) => {
      const lines = (partial + chunk.toString("utf8")).split("\n");
      partial = lines.pop()!;
      for (const l of lines) {
        if (!l.trim()) continue;
        this.tail.push(l);
        if (this.tail.length > STDERR_LINES) this.tail.shift();
      }
    });
    this.child.stdin.on("error", () => {});
  }

  async start(): Promise<void> {}

  send(message: JSONRPCMessage): Promise<void> {
    return new Promise((resolve) => {
      if (this.child.stdin.write(serializeMessage(message))) resolve();
      else this.child.stdin.once("drain", resolve);
    });
  }

  /** Closing the sidecar's standard input ends it; a sidecar that does not exit in time is killed. */
  async close(): Promise<void> {
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill("SIGKILL"), 3000);
    await this.exited;
    clearTimeout(timer);
  }
}

/** The source description the sidecar puts in its initialize result, as spec/toolbox-protocol.md states it. */
interface SourceMeta {
  card: DialectCard;
  identity: Identity;
  readOnly: boolean;
  source: string;
  warnings?: string[];
}

/** Start the sidecar for one source and connect to it. */
export async function connectToolbox(
  cfg: ToolboxConfig,
): Promise<ToolboxAdapter> {
  const bin = sidecarPath();
  if (!existsSync(bin))
    throw new UsageError(
      `sources.${cfg.name}: the Toolbox sidecar is not built (${bin} does not exist)`,
      "BAD_CONFIG",
      "Build it once from nf's folder with npm run build:toolbox, which needs Go 1.27.4 or newer.",
    );
  const transport = new SidecarTransport(bin, [
    "--tools-file",
    cfg.file,
    ...(cfg.source ? ["--source", cfg.source] : []),
  ]);
  const client = new Client({ name: "nf", version: "1" });
  const why = () =>
    transport.tail
      .at(-1)
      ?.replace(/^nf-toolbox-sidecar: /, "")
      .replace(/\s+/g, " ")
      .trim() ?? "it exited";
  try {
    await Promise.race([
      client.connect(transport),
      transport.exited.then(() => {
        throw new Error("exited");
      }),
    ]);
  } catch (e) {
    // The sidecar exits before the session starts when it cannot: 2 for the configuration, 3 for the sign-on.
    await Promise.race([
      transport.exited,
      new Promise((r) => setTimeout(r, 1000)),
    ]);
    if (transport.exitCode === 3)
      throw new SignOnError(
        cfg.name,
        `the Toolbox source ${cfg.source ?? cfg.name} could not sign on: ${why()}`,
      );
    if (transport.exitCode === 2)
      // The sidecar's message names the file when the file is the problem.
      throw new UsageError(
        why().startsWith(cfg.file) ? why() : `${cfg.file}: ${why()}`,
        "BAD_CONFIG",
      );
    await transport.close().catch(() => {});
    throw new SignOnError(
      cfg.name,
      `the Toolbox sidecar did not start: ${transport.tail.length ? why() : e instanceof Error ? e.message : String(e)}`,
    );
  }
  const meta = transport.initializeMeta?.["nf/source"] as
    | SourceMeta
    | undefined;
  if (!meta?.card || !meta.identity) {
    await client.close();
    throw new SignOnError(
      cfg.name,
      "the Toolbox sidecar's initialize result has no nf/source description",
    );
  }
  const engine = ENGINES[meta.card.engine];
  if (!engine) {
    await client.close();
    throw new UsageError(
      `source ${cfg.name}: the Toolbox sidecar serves engine ${meta.card.engine}, which this nf does not know`,
      "BAD_CONFIG",
    );
  }

  const inFlight = new Map<string, AbortController>();
  /** One query tool call. A database error comes back as a DbError, a cancel as TIMEOUT. */
  const call = async (
    tool: string,
    args: Record<string, unknown>,
    callId?: string,
    timeoutMs?: number,
  ) => {
    const ac = new AbortController();
    if (callId) inFlight.set(callId, ac);
    try {
      const r = await client.callTool(
        { name: tool, arguments: args },
        undefined,
        {
          signal: ac.signal,
          ...(timeoutMs !== undefined
            ? { timeout: timeoutMs + REPLY_GRACE_MS }
            : {}),
        },
      );
      const out = r.structuredContent as Record<string, unknown> | undefined;
      if (r.isError) {
        if (out && typeof out.code === "string")
          throw new DbError(out as unknown as AdapterError);
        const text = (
          r.content as { type: string; text?: string }[] | undefined
        )?.find((c) => c.type === "text")?.text;
        throw new DbError({
          code: "OTHER",
          message: text ?? `the tool ${tool} failed`,
        });
      }
      return out ?? {};
    } catch (e) {
      if (e instanceof DbError) throw e;
      // MCP has no reply to a cancelled request; the sidecar stopped the statement on the server.
      if (ac.signal.aborted)
        throw new DbError({ code: "TIMEOUT", ...engine.cancelled });
      // The SDK reports a closed connection before the child's exit arrives, so the exit gets a moment to.
      await Promise.race([
        transport.exited,
        new Promise((r) => setTimeout(r, 500)),
      ]);
      if (transport.gone)
        throw new DbError({
          code: "OTHER",
          message: `the Toolbox sidecar exited: ${why()}`,
        });
      throw new DbError({
        code: "OTHER",
        message: e instanceof Error ? e.message : String(e),
      });
    } finally {
      if (callId) inFlight.delete(callId);
    }
  };
  const rowsOf = (columns: Column[], rows: unknown[][]) =>
    rows.map((row) =>
      Object.fromEntries(columns.map((c, i) => [c.name, row[i]])),
    );
  const catalog = async <T>(kind: string, args: Record<string, unknown> = {}) =>
    (await call("catalog", { kind, ...args })).rows as T[];

  return {
    name: cfg.name,
    warnings: meta.warnings ?? [],
    card: meta.card,
    identity: meta.identity,
    fragments: engine.fragments,
    async describe(text) {
      return (await call("describe", { sql: text })).columns as Column[];
    },
    async execute(text, params, options) {
      const out = await call(
        "execute",
        {
          sql: text,
          params,
          maxRows: options.maxRows,
          timeoutMs: options.timeoutMs,
        },
        options.callId,
        options.timeoutMs,
      );
      const columns = out.columns as Column[];
      return {
        columns,
        rows: rowsOf(columns, out.rows as unknown[][]),
        truncated: out.truncated === true,
      };
    },
    async explain(text, params) {
      return (await call("explain", { sql: text, params })) as {
        estimatedRows: number | null;
        plan: string;
      };
    },
    catalog: {
      schemas: () => catalog<CatalogSchema>("schemas"),
      tables: (schema) =>
        catalog<CatalogTable>("tables", schema === undefined ? {} : { schema }),
      columns: (table) => catalog<CatalogColumn>("columns", { table }),
      keys: (table) => catalog<CatalogKey>("keys", { table }),
    },
    // An attached tool runs as Toolbox runs it. Its result carries no column types, so the columns are read off
    // the rows: a list of objects is the rows, and any other value is one row with one column, result.
    async callTool(name, args, options) {
      const out = await call(
        name,
        (args ?? {}) as Record<string, unknown>,
        options.callId,
        options.timeoutMs,
      );
      const value = out.result;
      const all = (
        Array.isArray(value) &&
        value.every((r) => r && typeof r === "object" && !Array.isArray(r))
          ? value
          : value === null || value === undefined
            ? []
            : [{ result: value }]
      ) as Record<string, unknown>[];
      const rows = all.slice(0, options.maxRows);
      return {
        columns: inferColumns(all),
        rows,
        truncated: all.length > rows.length,
      };
    },
    async cancel(callId) {
      for (const [id, ac] of inFlight)
        if (callId === undefined || id === callId) ac.abort();
    },
    async close() {
      await client.close();
    },
  };
}

const QUERY_TOOLS = new Set(["execute", "describe", "explain", "catalog"]);

/**
 * What nf needs per engine beyond the card: the SQL of the portable fragments, and how the engine reports a
 * statement that the sidecar stopped when nf cancelled it, since MCP gives a cancelled request no reply.
 */
const ENGINES: Record<
  string,
  {
    fragments: Adapter["fragments"];
    cancelled: { sqlstate: string; message: string };
  }
> = {
  postgresql: {
    fragments: {
      bucket: (unit, expr) =>
        `to_char(${expr}, '${({ year: "YYYY", month: "YYYY-MM", day: "YYYY-MM-DD" } as const)[unit]}')`,
      decimal: (expr, scale) => `CAST(${expr} AS DECIMAL(38, ${scale}))`,
    },
    cancelled: {
      sqlstate: "57014",
      message: "canceling statement due to user request",
    },
  },
  mysql: {
    fragments: {
      bucket: (unit, expr) =>
        `DATE_FORMAT(${expr}, '${({ year: "%Y", month: "%Y-%m", day: "%Y-%m-%d" } as const)[unit]}')`,
      decimal: (expr, scale) => `CAST(${expr} AS DECIMAL(38, ${scale}))`,
    },
    cancelled: {
      sqlstate: "70100",
      message: "Query execution was interrupted",
    },
  },
};

/** The engine names of the Toolbox source types the sidecar serves. */
const ENGINE_OF_TYPE: Record<string, string> = {
  postgres: "postgresql",
  mysql: "mysql",
};

/** A tool a Toolbox file attaches to a source, as nf guide lists it. */
export interface AttachedTool {
  name: string;
  description: string;
  /** The parameters the file lists. A prebuilt tool's own parameters come from Toolbox, so the description says so. */
  parameters: {
    properties: Record<string, Record<string, unknown>>;
    required: string[];
  };
}

/**
 * The tools a Toolbox file attaches to the source, read without filling in its variables, so that a script's meta
 * can be checked before the sidecar starts. The sidecar decodes them itself: a tool it cannot serve, such as one that
 * needs an authService, is still named here, and the run's warnings name it.
 */
export function attachedTools(file: string, source?: string): AttachedTool[] {
  const docs = readDocs(file);
  const name = sourceDoc(docs, source)?.name;
  return docs
    .filter(
      (d) =>
        d?.kind === "tool" &&
        d.source === name &&
        typeof d.name === "string" &&
        !QUERY_TOOLS.has(d.name),
    )
    .map((d) => {
      const listed = Array.isArray(d.parameters)
        ? (d.parameters as Record<string, unknown>[])
        : undefined;
      const properties: Record<string, Record<string, unknown>> = {};
      const required: string[] = [];
      for (const p of listed ?? []) {
        properties[String(p.name)] = { type: p.type ?? "unknown" };
        if (p.required !== false && p.default === undefined)
          required.push(String(p.name));
      }
      const description =
        typeof d.description === "string" ? d.description : "";
      return {
        name: d.name as string,
        description:
          listed || /^(postgres|mysql)-sql$/.test(String(d.type))
            ? description
            : `${description.replace(/\.\s*$/, "")} (a ${String(d.type)} tool, whose parameters MCP Toolbox defines).`.trim(),
        parameters: { properties, required },
      };
    });
}

/** A Toolbox file's documents, read without filling in its variables. */
function readDocs(file: string): Record<string, unknown>[] {
  try {
    return parseAllDocuments(readFileSync(file, "utf8")).map(
      (d) => d.toJS() as Record<string, unknown>,
    );
  } catch (e) {
    throw new UsageError(
      `${file}: ${e instanceof Error ? e.message : String(e)}`,
      "BAD_CONFIG",
    );
  }
}

/** The source document that a source name, or the file's only source, picks. */
function sourceDoc(docs: Record<string, unknown>[], source?: string) {
  const sources = docs.filter((d) => d?.kind === "source");
  return source === undefined
    ? sources.length === 1
      ? sources[0]
      : undefined
    : sources.find((d) => d.name === source);
}

/**
 * The engine of a Toolbox file's source, as its card will name it, read without starting the sidecar; null when the
 * file cannot be read or the source's type is not one the sidecar serves.
 */
export function toolboxEngine(file: string, source?: string): string | null {
  try {
    return (
      ENGINE_OF_TYPE[String(sourceDoc(readDocs(file), source)?.type)] ?? null
    );
  } catch {
    return null;
  }
}

/** The names of the tools a Toolbox file attaches to the source. */
export const attachedToolNames = (file: string, source?: string) =>
  attachedTools(file, source).map((t) => t.name);

/** Columns read off the rows of a tool result, which gives no types. */
function inferColumns(rows: Record<string, unknown>[]): Column[] {
  const names = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  return names.map((name) => {
    const v = rows.find((r) => r[name] !== null && r[name] !== undefined)?.[
      name
    ];
    const type =
      typeof v === "number"
        ? Number.isInteger(v)
          ? "integer"
          : "float"
        : typeof v === "boolean"
          ? "boolean"
          : typeof v === "string"
            ? "text"
            : v === undefined
              ? "unknown"
              : "json";
    return { name, type, nativeType: null, inferred: true };
  });
}
