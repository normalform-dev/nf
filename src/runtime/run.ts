// The runtime: strip the script's types, read its meta with every call refused, connect the sources,
// run the script in the sandbox, and answer each call at the bridge. The bridge is the one checkpoint:
// the mode of the run, the budgets, the evidence and the journal all live here, the same for every engine.
import { createHash, randomBytes } from "node:crypto";
import type { Adapter, Column, DialectCard, ExecuteResult, Identity } from "../../spec/adapter.js";
import { DbError, EXIT, type Exit, SignOnError, STOP_EXIT, StopError, UsageError } from "./errors.js";
import { type EarlierRun, type JournalEntry, readRun, RunFolder } from "./journal.js";
import { checkMeta, type Limits, type Meta, resolveLimits, schemaErrors } from "./meta.js";
import { render, type Rendered } from "./render.js";
import { createSandbox, type Host, type Sandbox, type ScriptFailure, strip } from "./sandbox.js";

export type Mode = "observe" | "propose" | "apply";

export interface SourceSpec {
  /** Sign on and return the adapter. Called once per run, before the script starts. */
  connect(): Promise<Adapter>;
  /**
   * Allow a reading identity that holds a write privilege. The engine's read-only session is then
   * the only guard, and the envelope says so. Default false: such an identity is refused.
   */
  allowWritableReader?: boolean;
}

export interface RunOptions {
  /** The script's text. */
  script: string;
  /** Where the script came from, for messages. */
  scriptPath?: string;
  args?: unknown;
  sources: Record<string, SourceSpec>;
  /** The source `sql` and `catalog` use. Default: the first. */
  defaultSource?: string;
  mode?: Mode;
  /** Change tokens a person or a policy approved. Used only in apply mode. */
  approve?: string[];
  /** The ceiling of each meter. meta.budget can lower it, never raise it. */
  budget?: Partial<Limits>;
  /** Where run folders are kept. null: keep no journal (no resume, no save). */
  runsDir: string | null;
  /** Answer unchanged calls from this earlier run's journal. */
  resume?: string;
  /** Send nothing: answer every call from this earlier run's journal. */
  replay?: string;
  /** Statements in flight at once, per source. Default 4. */
  concurrency?: number;
  /** Rows a call fetches when it sets no limit. Default 1000. */
  defaultLimit?: number;
  /** Progress lines for a person watching. */
  progress?: (line: string) => void;
}

export interface EnvelopeError {
  code: string;
  message: string;
  ref?: string;
  at?: { line: number };
  sqlstate?: string;
  position?: number;
  candidates?: string[];
}

export interface EvidenceEntry {
  ref: string;
  phase: string | null;
  label: string;
  kind: string;
  source: string;
  statement?: string;
  portable?: string;
  params?: unknown[];
  rows?: number;
  truncated?: boolean;
  columns?: number;
  estimated_rows?: number | null;
  affected?: number;
  token?: string;
  committed?: boolean;
  elapsed_ms?: number;
  cached?: boolean;
  ran_at?: string;
  error?: EnvelopeError;
}

export interface Envelope {
  ok: boolean;
  script: { name: string | null; sha256: string; path: string | null };
  run: { id: string; mode: Mode; elapsed_ms: number; resumed_from: string | null; replay: boolean };
  sources: { name: string; engine: string; version: string; level: 1 | 2 | 3; identity: { user: string; can_write: boolean }; read_only: string[] }[];
  result?: unknown;
  error?: EnvelopeError;
  evidence: EvidenceEntry[];
  changes: { token: string; source: string; verb: string; table: string; affected: number; applied: boolean }[];
  artifacts: { artifact: string; path: string; rows: number; columns: string[] }[];
  warnings: string[];
  budget: {
    statements: { total: number; spent: number };
    rows: { total: number; spent: number };
    seconds: { total: number; spent: number };
    result_bytes: { total: number; spent: number };
    estimated_rows?: { limit: number };
  };
}

export interface RunOutcome {
  exit: Exit;
  envelope: Envelope;
}

const sha = (x: unknown) => createHash("sha256").update(typeof x === "string" ? x : JSON.stringify(x)).digest("hex");
/** A digest of a set of rows that does not depend on their order. */
const rowsDigest = (rows: Record<string, unknown>[]) => sha(rows.map((row) => JSON.stringify(row)).sort());
const KINDS = new Set(["sql", "describe", "explain", "catalog", "propose", "apply"]);
const CACHEABLE = new Set(["sql", "describe", "explain", "catalog"]);
const CATALOG_CALLS = new Set(["schemas", "tables", "columns", "keys"]);
const SAMPLE = 3;
/** One statement may run past the run's deadline by this much before the adapter cancels it. */
const MIN_STATEMENT_MS = 1;

/** Read and check a script's meta without connecting to anything. Every call is refused. */
export async function readMeta(script: string, sourceNames: string[] = ["default"]): Promise<Meta> {
  const js = strip(script);
  const refuse = async () => ({ error: { code: "REFUSED", message: "reading meta: no call is sent", stop: true } });
  const sandbox = await createSandbox(js, {
    info: { defaultSource: sourceNames[0], sources: sourceNames.map((name) => ({ name, card: null })) },
    call: refuse,
    budget: () => ({}),
    phase: () => {},
    log: () => {},
  });
  try {
    const ev = sandbox.load();
    if (!ev.hasDefault) throw new UsageError("the script must `export default async function (args) { ... }`", "BAD_SCRIPT");
    return checkMeta(ev.meta);
  } finally {
    sandbox.dispose();
  }
}

class Semaphore {
  private active = 0;
  private waiting: (() => void)[] = [];
  constructor(private readonly size: number) {}
  async acquire() {
    if (this.active >= this.size) await new Promise<void>((r) => this.waiting.push(r));
    this.active++;
  }
  release() {
    this.active--;
    this.waiting.shift()?.();
  }
}

/** Where the verb and the table of a proposed write are read from: the statement must start with its verb. */
const WRITE = /^\s*(?:(?:--[^\n]*\n|\/\*[\s\S]*?\*\/)\s*)*(UPDATE|DELETE\s+FROM|INSERT\s+INTO)\s+(?:ONLY\s+)?((?:"(?:[^"]|"")+"|[A-Za-z_][\w$]*)(?:\.(?:"(?:[^"]|"")+"|[A-Za-z_][\w$]*))?)/i;
const unquote = (name: string) => name.split(/\.(?=(?:[^"]*"[^"]*")*[^"]*$)/).map((p) => (p.startsWith('"') ? p.slice(1, -1).replaceAll('""', '"') : p)).join(".");

export async function run(opts: RunOptions): Promise<RunOutcome> {
  const t0 = performance.now();
  const mode: Mode = opts.mode ?? "observe";
  const approve = new Set(opts.approve ?? []);
  const progress = opts.progress ?? (() => {});
  const runId = "run_" + randomBytes(6).toString("hex");
  const sha256 = sha(opts.script);
  const defaultLimit = opts.defaultLimit ?? 1000;
  const concurrency = opts.concurrency ?? 4;

  let meta: Meta | undefined;
  let limits: Limits = resolveLimits(opts.budget, undefined);
  let folder: RunFolder | null = null;
  let earlier: EarlierRun | undefined;
  const adapters = new Map<string, Adapter>();
  const cards = new Map<string, DialectCard>();
  const envSources: Envelope["sources"] = [];
  const evidence: EvidenceEntry[] = [];
  const changes: Envelope["changes"] = [];
  const artifacts: Envelope["artifacts"] = [];
  const warnings: string[] = [];
  const spent = { statements: 0, rows: 0, resultBytes: 0 };
  const seen = new Map<string, number>();
  const cache = new Map<string, JournalEntry>();
  const replayed = new Map<string, JournalEntry>();
  const pendingChanges = new Map<string, { source: string; text: string; params: unknown[]; affected: number; verb: string; table: string; state: string | null }>();
  const semaphores = new Map<string, Semaphore>();
  let fatal: { code: string; message: string; ref?: string } | undefined;
  let sandbox: Sandbox | undefined;
  let deadline = Infinity;
  const shown = new Set<string>();

  const elapsed = () => Math.round(performance.now() - t0);
  const meters = () => ({
    statements: { total: limits.statements, spent: spent.statements },
    rows: { total: limits.rows, spent: spent.rows },
    seconds: { total: limits.seconds, spent: +((performance.now() - t0) / 1000).toFixed(3) },
  });
  const group = (p: string | null) => {
    if (p && !shown.has(p)) {
      shown.add(p);
      progress(`▸ ${p}`);
    }
  };

  const finish = (body: { result?: unknown; error?: EnvelopeError }, exit: Exit): RunOutcome => {
    const envelope: Envelope = {
      ok: exit === EXIT.ok,
      script: { name: meta?.name ?? null, sha256, path: folder ? `${folder.dir}/script.ts` : null },
      run: { id: runId, mode, elapsed_ms: elapsed(), resumed_from: opts.resume ?? null, replay: !!opts.replay },
      sources: envSources,
      ...(exit === EXIT.ok ? { result: body.result ?? null } : { error: body.error }),
      evidence,
      changes,
      artifacts,
      warnings,
      budget: {
        ...meters(),
        result_bytes: { total: limits.resultBytes, spent: spent.resultBytes },
        ...(limits.estimatedRows !== undefined ? { estimated_rows: { limit: limits.estimatedRows } } : {}),
      },
    };
    folder?.write("result.json", JSON.stringify(envelope, null, 2));
    return { exit, envelope };
  };
  const failWith = (code: string, exit: Exit, message: string, extra: Partial<EnvelopeError> = {}) => finish({ error: { code, message, ...extra } }, exit);

  // ------------------------------------------------------------------ before the script runs
  try {
    if (opts.resume && opts.replay) throw new UsageError("--resume and --replay cannot be used together");
    if (mode !== "observe" && mode !== "propose" && mode !== "apply") throw new UsageError(`mode ${JSON.stringify(mode)}: observe, propose or apply`);
    const names = Object.keys(opts.sources);
    if ((opts.resume || opts.replay) && !opts.runsDir) throw new UsageError("--resume and --replay need a runs folder");
    if (opts.replay) earlier = readRun(opts.runsDir!, opts.replay);
    if (opts.resume) earlier = readRun(opts.runsDir!, opts.resume);
    const sourceNames = opts.replay ? earlier!.sources.map((s) => s.name) : names;
    if (!sourceNames.length) throw new UsageError("no source is configured");
    const defaultSource = opts.defaultSource ?? sourceNames[0]!;
    if (!sourceNames.includes(defaultSource)) throw new UsageError(`default source ${defaultSource} is not configured`);

    meta = await readMeta(opts.script, sourceNames);
    const argErrors = schemaErrors(meta.args, opts.args ?? {});
    if (argErrors.length) throw new UsageError(`args do not match meta.args: ${argErrors.join("; ")}`, "BAD_ARGS");
    if (meta.sources !== "many" && sourceNames.length > 1)
      throw new UsageError(`this script reads one source and ${sourceNames.length} are configured: pick one, or set meta.sources to "many"`, "TOO_MANY_SOURCES");
    limits = resolveLimits(opts.budget, meta);
    deadline = performance.now() + limits.seconds * 1000;

    if (opts.runsDir) {
      folder = new RunFolder(opts.runsDir, runId);
      folder.write("script.ts", opts.script);
    }
    if (earlier && opts.resume) for (const e of earlier.entries) if (!e.error && CACHEABLE.has(e.kind)) cache.set(e.key, e);
    if (earlier && opts.replay) for (const e of earlier.entries) replayed.set(e.key, e);

    if (opts.replay) {
      for (const s of earlier!.sources) {
        cards.set(s.name, s.card as DialectCard);
        const recorded = (s as { envelope?: Envelope["sources"][number] }).envelope;
        if (recorded) envSources.push(recorded);
      }
    } else {
      for (const name of sourceNames) {
        const spec = opts.sources[name]!;
        const adapter = await spec.connect();
        adapters.set(name, adapter);
        cards.set(name, adapter.card);
        const id: Identity = adapter.identity;
        if (!id.safe) throw new SignOnError(name, `source ${name}: the identity ${id.user} can bypass read-only mode (${id.reasons.join(", ")}). Sign on as a role without these privileges`, "IDENTITY_UNSAFE");
        if (id.canWrite && !spec.allowWritableReader)
          throw new SignOnError(name, `source ${name}: the reading identity ${id.user} may write (${id.reasons.join(", ") || "it holds a write privilege"}). Sign on as a read-only role, or set allowWritableReader for this source to rely on the engine's read-only session alone`, "IDENTITY_MAY_WRITE");
        if (id.canWrite) warnings.push(`source ${name}: the reading identity ${id.user} may write; only the engine's read-only ${adapter.card.features.readOnly} guards the read path`);
        envSources.push({
          name, engine: adapter.card.engine, version: adapter.card.version, level: adapter.card.level,
          identity: { user: id.user, can_write: id.canWrite },
          read_only: [...(id.canWrite ? [] : ["identity"]), adapter.card.features.readOnly].filter((v, i, a) => a.indexOf(v) === i),
        });
        semaphores.set(name, new Semaphore(concurrency));
      }
      folder?.write("sources.json", JSON.stringify(envSources.map((e) => ({ name: e.name, card: cards.get(e.name), envelope: e })), null, 2));
    }

    // ---------------------------------------------------------------- the bridge
    const stop = (code: keyof typeof STOP_EXIT, message: string): never => {
      throw new StopError(code, message);
    };
    const keyOf = (parts: unknown[]) => {
      const base = sha(parts).slice(0, 24);
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      return `${base}:${n}`;
    };
    const remainingMs = () => Math.max(MIN_STATEMENT_MS, Math.floor(deadline - performance.now()));

    /** The real names, for an error the engine reported without them. Not evidence: the catalog is read directly. */
    const candidatesFor = async (adapter: Adapter, code: string, text: string) => {
      try {
        const tables = await adapter.catalog.tables();
        if (code === "UNKNOWN_TABLE") return tables.map((t) => t.name);
        const used = tables.filter((t) => new RegExp(`(^|[^\\w$"])${t.name}([^\\w$"]|$)`, "i").test(text));
        const cols: string[] = [];
        for (const t of used) for (const c of await adapter.catalog.columns(`${t.schema}.${t.name}`)) cols.push(`${t.name}.${c.name}`);
        return cols;
      } catch {
        return undefined;
      }
    };

    const reply = (ev: EvidenceEntry, res: ExecuteResult, cached: boolean, elapsedMs: number) => ({
      ref: ev.ref, label: ev.label, columns: res.columns, rows: res.rows, truncated: res.truncated, source: ev.source, elapsedMs, cached,
    });

    const call = async (c: Record<string, unknown>): Promise<unknown> => {
      const options = (c.options && typeof c.options === "object" ? c.options : {}) as { phase?: string | null; label?: string; limit?: number };
      const kind = String(c.kind);
      const sourceName = String(c.source);
      const ref = `q${evidence.length + 1}`;
      const ev: EvidenceEntry = { ref, phase: options.phase ?? null, label: typeof options.label === "string" ? options.label : "", kind: KINDS.has(kind) ? kind : "sql", source: sourceName };
      evidence.push(ev);
      let adapter: Adapter | undefined;
      let r: Rendered | undefined;
      let key = "";
      const t = performance.now();
      try {
        if (fatal) stop(fatal.code as keyof typeof STOP_EXIT, fatal.message);
        if (!KINDS.has(kind)) throw new UsageError(`unknown call ${JSON.stringify(kind)}`, "SCRIPT_BAD_STATEMENT");
        if (!cards.has(sourceName)) throw new UsageError(`source ${sourceName} is not configured`, "SCRIPT_BAD_STATEMENT");
        if (performance.now() > deadline) stop("TIME_EXCEEDED", `the time budget of ${limits.seconds} s is spent`);
        // The guard: the mode of the run decides which actions exist at all.
        if (kind === "propose" && mode === "observe") stop("REFUSED", "this run is in observe mode: propose needs a run started in propose or apply mode");
        if (kind === "apply" && mode !== "apply") stop("REFUSED", `this run is in ${mode} mode: apply needs a run started in apply mode with the change's token approved`);
        adapter = adapters.get(sourceName);
        if ((kind === "propose" || kind === "apply") && !opts.replay && !adapter?.transaction)
          stop("REFUSED", `source ${sourceName} has no writer identity: propose and apply need one (conformance level 3)`);

        let keyParts: unknown[];
        if (kind === "catalog") {
          const name = String(c.name);
          const params = Array.isArray(c.params) ? c.params : [];
          if (!CATALOG_CALLS.has(name) || params.length > 1 || params.some((p) => typeof p !== "string")) throw new UsageError(`catalog.${name}: not a catalog call`, "SCRIPT_BAD_STATEMENT");
          ev.statement = `catalog.${name}(${params.map((p) => JSON.stringify(p)).join(", ")})`;
          keyParts = [sourceName, kind, name, params];
        } else if (kind === "apply") {
          ev.token = String(c.token);
          keyParts = [sourceName, kind, ev.token];
        } else {
          r = render(adapter ?? null, c.parts);
          if (adapter) {
            ev.statement = r.text;
            if (r.canonical !== r.text) ev.portable = r.canonical;
          } else ev.portable = r.canonical;
          ev.params = r.params;
          keyParts = [sourceName, kind, r.canonical, r.params, kind === "sql" ? (options.limit ?? null) : null];
        }
        ev.label ||= kind === "catalog" ? ev.statement! : kind === "apply" ? `apply ${ev.token}` : (r?.canonical ?? "").replace(/\s+/g, " ").slice(0, 60);
        key = keyOf(keyParts);

        // Replay: nothing is sent.
        if (opts.replay) {
          const e = replayed.get(key);
          if (!e) stop("REPLAY_MISS", `${ref} (${ev.label}) is not in the journal of ${opts.replay}: a replay sends nothing`);
          Object.assign(ev, { statement: e!.statement ?? ev.statement, cached: true, elapsed_ms: 0, ...(e!.ran_at ? { ran_at: e!.ran_at } : {}) });
          if (e!.error) {
            const err = e!.error as unknown as EnvelopeError;
            ev.error = err;
            return { error: { ...err, ref, stop: err.code in STOP_EXIT } };
          }
          return replayAnswer(e!, ev);
        }

        if (kind === "describe") {
          const hit = cache.get(key);
          const columns = hit ? (hit.columns as Column[]) : await adapter!.describe(r!.text);
          Object.assign(ev, { columns: columns.length, elapsed_ms: hit ? 0 : Math.round(performance.now() - t), cached: !!hit });
          if (!hit) folder?.append({ key, ref, kind, source: sourceName, statement: r!.text, columns });
          return { columns };
        }
        if (kind === "explain") {
          const hit = cache.get(key);
          const explain = hit ? (hit.explain as { estimatedRows: number | null; plan: string }) : await adapter!.explain(r!.text, r!.params);
          Object.assign(ev, { estimated_rows: explain.estimatedRows, elapsed_ms: hit ? 0 : Math.round(performance.now() - t), cached: !!hit });
          if (!hit) folder?.append({ key, ref, kind, source: sourceName, statement: r!.text, explain });
          return { explain };
        }
        if (kind === "propose") return await propose(adapter!, r!, ev, key, t);
        if (kind === "apply") return await applyChange(adapter!, ev, key, t);

        // sql and catalog: these run on the source and spend the budget
        const limit = kind === "sql" ? (options.limit ?? defaultLimit) : Infinity;
        if (kind === "sql" && (!Number.isSafeInteger(limit) || limit < 0)) throw new UsageError(".opts({ limit }): a whole number of rows", "SCRIPT_BAD_STATEMENT");
        const hit = cache.get(key);
        if (hit) {
          Object.assign(ev, { rows: (hit.rows as unknown[]).length, truncated: hit.truncated, elapsed_ms: 0, cached: true, ran_at: hit.ran_at });
          folder?.append({ ...hit, ref });
          return reply(ev, hit as unknown as ExecuteResult, true, 0);
        }
        if (spent.statements >= limits.statements) stop("BUDGET_EXCEEDED", `the statement budget of ${limits.statements} is spent`);
        const rowsLeft = limits.rows - spent.rows;
        if (rowsLeft <= 0) stop("BUDGET_EXCEEDED", `the row budget of ${limits.rows} is spent`);
        if (kind === "sql" && limits.estimatedRows !== undefined && adapter!.card.features.rowEstimate) {
          const est = (await adapter!.explain(r!.text, r!.params)).estimatedRows;
          ev.estimated_rows = est;
          if (est !== null && est > limits.estimatedRows)
            stop("ESTIMATE_EXCEEDED", `the optimizer expects ${est} rows; this run allows ${limits.estimatedRows} per statement. The statement was not run`);
        }
        spent.statements++;
        const maxRows = Math.min(limit, rowsLeft);
        const sem = semaphores.get(sourceName)!;
        await sem.acquire();
        let res: ExecuteResult;
        try {
          if (fatal) stop(fatal.code as keyof typeof STOP_EXIT, fatal.message);
          if (kind === "catalog") {
            const rows = (await (adapter!.catalog as unknown as Record<string, (...a: unknown[]) => Promise<Record<string, unknown>[]>>)[String(c.name)]!(...((c.params as unknown[]) ?? [])));
            res = { rows: rows.slice(0, maxRows), columns: columnsOf(rows), truncated: rows.length > maxRows };
          } else res = await adapter!.execute(r!.text, r!.params, { maxRows, timeoutMs: remainingMs() });
        } finally {
          sem.release();
        }
        spent.rows += res.rows.length;
        const ranAt = new Date().toISOString();
        const ms = Math.round(performance.now() - t);
        Object.assign(ev, { rows: res.rows.length, truncated: res.truncated, elapsed_ms: ms, cached: false, ran_at: ranAt });
        if (res.truncated && maxRows < limit) stop("BUDGET_EXCEEDED", `the row budget of ${limits.rows} is spent: ${ref} had more rows than the ${maxRows} left`);
        folder?.append({ key, ref, kind, source: sourceName, statement: ev.statement, params: ev.params, columns: res.columns, rows: res.rows, truncated: res.truncated, ran_at: ranAt });
        group(ev.phase);
        progress(`  ${ref} · ${sourceName} · ${ev.label} · ${res.rows.length} rows${res.truncated ? " (cut)" : ""} · ${ms} ms`);
        return reply(ev, res, false, ms);
      } catch (e) {
        return failed(e, ev, adapter, r, t, key);
      }
    };

    const replayAnswer = (e: JournalEntry, ev: EvidenceEntry) => {
      if (e.kind === "describe") return { columns: e.columns };
      if (e.kind === "explain") return { explain: e.explain };
      if (e.kind === "propose") {
        const change = e.change as { token: string; affected: number };
        Object.assign(ev, { affected: change.affected, token: change.token, committed: false });
        return { change: { ...change, approved: approve.has(change.token) } };
      }
      if (e.kind === "apply") {
        Object.assign(ev, { affected: (e.applied as { affected: number }).affected, committed: true });
        return { applied: e.applied };
      }
      Object.assign(ev, { rows: (e.rows as unknown[]).length, truncated: e.truncated });
      return reply(ev, e as unknown as ExecuteResult, true, 0);
    };

    const propose = async (adapter: Adapter, r: Rendered, ev: EvidenceEntry, key: string, t: number) => {
      const m = WRITE.exec(r.text);
      if (!m) stop("REFUSED", "propose takes one INSERT, UPDATE or DELETE statement that starts with its verb");
      const verb = m![1]!.split(/\s+/)[0]!.toUpperCase() as "INSERT" | "UPDATE" | "DELETE";
      const table = m![2]!;
      if (!adapter.card.features.returning) stop("REFUSED", `propose: ${adapter.card.engine} has no RETURNING, so the rows a change touches cannot be reported`);
      if (spent.statements + 2 > limits.statements) stop("BUDGET_EXCEEDED", `the statement budget of ${limits.statements} is spent`);
      const text = /\bRETURNING\b/i.test(r.text) ? r.text : `${r.text} RETURNING *`;
      spent.statements++;
      // The write runs in a transaction on the writer identity, and the transaction is rolled back.
      const res = await adapter.transaction!((tx) => tx.execute(text, r.params), { commit: false, timeoutMs: remainingMs() });
      const affected = res.affectedRows ?? res.rows.length;
      const pk = (await adapter.catalog.keys(unquote(table))).find((k) => k.kind === "primary")?.columns ?? [];
      const sample = res.rows.slice(0, SAMPLE);
      let before: Record<string, unknown>[] = [];
      let after: Record<string, unknown>[] = verb === "DELETE" ? [] : sample;
      if (verb === "DELETE") before = sample;
      else if (verb === "UPDATE" && sample.length) {
        if (!pk.length || !pk.every((k) => k in sample[0]!)) warnings.push(`${ev.ref}: ${table} has no primary key in the returned rows, so the change has no before sample`);
        else {
          // The transaction was rolled back, so the read path shows the rows as they are.
          spent.statements++;
          const parts: unknown[] = [`SELECT * FROM ${table} WHERE `, ...rowsIn(pk, sample), ` ORDER BY `, { f: "id", args: [pk[0]] }];
          const q = render(adapter, parts);
          before = (await adapter.execute(q.text, q.params, { maxRows: SAMPLE, timeoutMs: remainingMs() })).rows;
          const order = (a: Record<string, unknown>, b: Record<string, unknown>) => String(a[pk[0]!]).localeCompare(String(b[pk[0]!]), undefined, { numeric: true });
          after = [...sample].sort(order);
        }
      }
      // An UPDATE or DELETE is bound to the rows it returns, so that the token no longer matches once
      // the data has changed, including by applying the change. An INSERT is not: a sequence gives it new ids each time.
      const state = verb === "INSERT" ? null : rowsDigest(res.rows);
      const token = "chg_" + sha([ev.source, r.canonical, r.params, affected, state]).slice(0, 16);
      const change = { token, source: ev.source, verb, table, statement: r.text, params: r.params, affected, sample: { before, after }, approved: approve.has(token) };
      pendingChanges.set(token, { source: ev.source, text, params: r.params, affected, verb, table, state });
      if (!changes.some((x) => x.token === token)) changes.push({ token, source: ev.source, verb, table, affected, applied: false });
      const ranAt = new Date().toISOString();
      Object.assign(ev, { affected, token, committed: false, elapsed_ms: Math.round(performance.now() - t), ran_at: ranAt });
      folder?.append({ key, ref: ev.ref, kind: "propose", source: ev.source, statement: r.text, params: r.params, change, ran_at: ranAt });
      group(ev.phase);
      progress(`  ${ev.ref} · propose ${verb} ${table} · ${affected} rows · rolled back · ${token}`);
      return { change };
    };

    const applyChange = async (adapter: Adapter, ev: EvidenceEntry, key: string, t: number) => {
      const token = ev.token!;
      const p = pendingChanges.get(token);
      if (!p || p.source !== ev.source) stop("APPROVAL_REQUIRED", `apply: change ${token} was not proposed in this run. Propose it first; its token must be approved`);
      if (!approve.has(token)) stop("APPROVAL_REQUIRED", `change ${token} is not approved: start the run in apply mode with this token approved`);
      if (changes.find((x) => x.token === token)?.applied) stop("APPROVAL_REQUIRED", `change ${token} was already applied in this run: an approval applies a change once`);
      if (spent.statements >= limits.statements) stop("BUDGET_EXCEEDED", `the statement budget of ${limits.statements} is spent`);
      spent.statements++;
      const affected = await adapter.transaction!(
        async (tx) => {
          const out = await tx.execute(p!.text, p!.params);
          const n = out.affectedRows ?? out.rows.length;
          if (n !== p!.affected) stop("CHANGE_DRIFTED", `the change touched ${n} rows and ${p!.affected} were proposed; it was rolled back`);
          if (p!.state !== null && rowsDigest(out.rows) !== p!.state) stop("CHANGE_DRIFTED", "the rows the change touched differ from the rows it touched when it was proposed; it was rolled back");
          return n;
        },
        { commit: true, timeoutMs: remainingMs() },
      );
      const applied = { token, affected, committed: true as const };
      changes.find((x) => x.token === token)!.applied = true;
      const ranAt = new Date().toISOString();
      Object.assign(ev, { statement: p!.text, params: p!.params, affected, committed: true, elapsed_ms: Math.round(performance.now() - t), ran_at: ranAt });
      folder?.append({ key, ref: ev.ref, kind: "apply", source: ev.source, statement: p!.text, params: p!.params, applied, ran_at: ranAt });
      group(ev.phase);
      progress(`  ${ev.ref} · apply ${token} · ${affected} rows · committed`);
      return { applied };
    };

    const failed = async (e: unknown, ev: EvidenceEntry, adapter: Adapter | undefined, r: Rendered | undefined, t: number, key: string) => {
      let err: EnvelopeError;
      let isStop: boolean;
      if (e instanceof DbError) {
        err = { code: e.code, message: e.message, ...(e.sqlstate ? { sqlstate: e.sqlstate } : {}), ...(e.position !== undefined ? { position: e.position } : {}), ...(e.candidates ? { candidates: e.candidates } : {}) };
        if ((e.code === "UNKNOWN_COLUMN" || e.code === "UNKNOWN_TABLE") && adapter && r) {
          const more = await candidatesFor(adapter, e.code, r.text);
          if (more?.length) err.candidates = [...new Set([...(err.candidates ?? []), ...more])];
        }
        isStop = e.code in STOP_EXIT;
      } else if (e instanceof StopError) {
        err = { code: e.code, message: e.message };
        isStop = true;
      } else if (e instanceof UsageError) {
        err = { code: e.code, message: e.message };
        isStop = true;
      } else {
        err = { code: "INTERNAL", message: (e as Error)?.message ?? String(e) };
        isStop = true;
      }
      Object.assign(ev, { elapsed_ms: Math.round(performance.now() - t), error: err });
      // A failed call is journaled under its key, so that a replay gives the same failure. A resume runs it again.
      if (key && e instanceof DbError && !opts.replay)
        folder?.append({ key, ref: ev.ref, kind: ev.kind, source: ev.source, statement: ev.statement, params: ev.params, error: err as unknown as Record<string, unknown> });
      group(ev.phase);
      progress(`  ${ev.ref} · ${ev.label} · ${isStop ? "refused" : "failed"} ${err.code}`);
      if (isStop) {
        fatal ??= { code: err.code, message: err.message, ref: ev.ref };
        sandbox?.abort({ name: "StopError", message: err.message, details: { ...err, ref: ev.ref } });
      } else warnings.push(`${ev.ref} (${ev.label}) failed: ${err.code}`);
      return { error: { ...err, ref: ev.ref, stop: isStop } };
    };

    const host: Host = {
      info: { defaultSource, sources: sourceNames.map((name) => ({ name, card: cards.get(name) })) },
      call: async (op, payload) => {
        if (op === "call") return call(payload as Record<string, unknown>);
        if (op === "save") {
          const { name, rows } = payload as { name: string; rows: unknown[] };
          if (!folder) return { error: { code: "REFUSED", message: "save: this run keeps no run folder (--no-journal)", stop: true } };
          try {
            const path = folder.saveArtifact(name, rows);
            const a = { artifact: name, path, rows: rows.length, columns: Object.keys((rows[0] as object) ?? {}) };
            artifacts.push(a);
            return a;
          } catch (e) {
            return { error: { code: (e as UsageError).code ?? "REFUSED", message: (e as Error).message, stop: true } };
          }
        }
        return { error: { code: "INTERNAL", message: `unknown host call ${op}`, stop: true } };
      },
      budget: meters,
      phase: (title) => group(title),
      log: (m) => progress(`  ${m}`),
    };

    // ---------------------------------------------------------------- the script
    sandbox = await createSandbox(strip(opts.script), host);
    sandbox.load();
    let timer: NodeJS.Timeout | undefined;
    const timeUp = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, deadline - performance.now()));
    }).then(async () => {
      fatal ??= { code: "TIME_EXCEEDED", message: `the time budget of ${limits.seconds} s is spent` };
      await Promise.all([...adapters.values()].map((a) => a.cancel().catch(() => {})));
      sandbox!.abort({ name: "StopError", message: fatal.message, details: { code: fatal.code } });
    });
    void timeUp;
    const outcome = await sandbox.call(opts.args ?? {});
    clearTimeout(timer);

    if (fatal) {
      const f = fatal as { code: string; message: string; ref?: string };
      const ev = f.ref ? evidence.find((x) => x.ref === f.ref) : undefined;
      return failWith(f.code, STOP_EXIT[f.code] ?? EXIT.script, f.message, {
        ...(f.ref ? { ref: f.ref } : {}),
        ...(ev?.error?.sqlstate ? { sqlstate: ev.error.sqlstate } : {}),
        ...(!outcome.ok && outcome.failure.line ? { at: { line: outcome.failure.line } } : {}),
      });
    }
    if (!outcome.ok) return scriptFailure(outcome.failure);

    const result = outcome.value === undefined ? null : outcome.value;
    const resultErrors = schemaErrors(meta.returns, result);
    if (resultErrors.length) return failWith("RESULT_INVALID", EXIT.script, `the return value does not match meta.returns: ${resultErrors.join("; ")}`);
    spent.resultBytes = Buffer.byteLength(JSON.stringify(result));
    if (spent.resultBytes > limits.resultBytes)
      return failWith("BUDGET_EXCEEDED", EXIT.budget, `the result is ${spent.resultBytes} bytes and this run allows ${limits.resultBytes}. Return totals, or save() the rows`);
    return finish({ result }, EXIT.ok);
  } catch (e) {
    if (e instanceof SignOnError) return failWith(e.code, EXIT.signOn, e.message);
    if (e instanceof UsageError) return failWith(e.code, EXIT.usage, e.message);
    if (e instanceof DbError) return failWith(e.code, EXIT.signOn, e.message);
    return failWith("INTERNAL", EXIT.script, (e as Error)?.stack ?? String(e));
  } finally {
    sandbox?.dispose();
    await Promise.all([...adapters.values()].map((a) => a.close().catch(() => {})));
  }

  function scriptFailure(f: ScriptFailure): RunOutcome {
    const at = f.line ? { at: { line: f.line } } : {};
    const d = f.details as Partial<EnvelopeError> & { stop?: boolean };
    if (f.name === "CallError") {
      return failWith(String(d.code ?? "QUERY_FAILED"), EXIT.query, f.message, {
        ...at, ...(d.ref ? { ref: d.ref } : {}), ...(d.sqlstate ? { sqlstate: d.sqlstate } : {}),
        ...(d.position !== undefined ? { position: d.position } : {}), ...(d.candidates ? { candidates: d.candidates } : {}),
      });
    }
    if (f.name === "StopError") {
      const code = String(d.code ?? "REFUSED");
      return failWith(code, STOP_EXIT[code] ?? EXIT.script, f.message, { ...at, ...(d.ref ? { ref: d.ref } : {}) });
    }
    if (f.name === "ColumnError") return failWith("SCRIPT_UNKNOWN_COLUMN", EXIT.script, f.message, at);
    if (f.name === "InternalError" && /interrupted/.test(f.message)) return failWith("SCRIPT_CPU_LIMIT", EXIT.script, "the script ran 2 s without awaiting a call", at);
    if (/out of memory/i.test(f.message)) return failWith("SCRIPT_MEMORY_LIMIT", EXIT.script, "the script used more than 64 MB", at);
    if (/stack overflow/i.test(f.message)) return failWith("SCRIPT_STACK_LIMIT", EXIT.script, f.message, at);
    return failWith("SCRIPT_ERROR", EXIT.script, `${f.name}: ${f.message}`, at);
  }
}

/** A tuple IN list over the primary key, as statement parts. */
function rowsIn(pk: string[], rows: Record<string, unknown>[]): unknown[] {
  const parts: unknown[] = [];
  const cols = pk.length === 1 ? [{ f: "id", args: [pk[0]] }] : ["(", ...pk.flatMap((k, i) => (i ? [", ", { f: "id", args: [k] }] : [{ f: "id", args: [k] }])), ")"];
  parts.push(...cols, " IN (");
  rows.forEach((row, i) => {
    if (i) parts.push(", ");
    if (pk.length === 1) parts.push({ p: row[pk[0]!] });
    else {
      parts.push("(");
      pk.forEach((k, j) => {
        if (j) parts.push(", ");
        parts.push({ p: row[k] });
      });
      parts.push(")");
    }
  });
  parts.push(")");
  return parts;
}

/** Columns of rows the runtime built itself (the catalog calls). */
function columnsOf(rows: Record<string, unknown>[]): Column[] {
  const first = rows[0] ?? {};
  return Object.keys(first).map((name) => {
    const v = rows.find((r) => r[name] !== null && r[name] !== undefined)?.[name];
    const type = typeof v === "number" ? (Number.isInteger(v) ? "integer" : "float") : typeof v === "boolean" ? "boolean" : typeof v === "string" ? "text" : v === undefined ? "unknown" : "json";
    return { name, type, nativeType: null, inferred: true };
  });
}
