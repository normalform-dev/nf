// The sandbox: QuickJS compiled to WebAssembly. One runtime and one context per evaluation, with a
// memory limit, a stack limit, and a CPU limit on each synchronous stretch of script. The script's
// only way out is the two host functions the prelude captures. Every handle is disposed on every path.
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { newQuickJSWASMModuleFromVariant, type QuickJSContext, type QuickJSDeferredPromise, type QuickJSHandle, type QuickJSWASMModule } from "quickjs-emscripten-core";
import { UsageError } from "./errors.js";

const PRELUDE = readFileSync(new URL("./prelude.js", import.meta.url), "utf8");
const MEMORY = 64 * 1024 * 1024;
const STACK = 512 * 1024;
/** CPU allowed between two awaits of a call. */
export const CPU_SLICE_MS = 2000;

let modulePromise: Promise<QuickJSWASMModule> | undefined;
const quickjs = () => (modulePromise ??= newQuickJSWASMModuleFromVariant(import("@jitl/quickjs-wasmfile-release-sync")));

/** Strip TypeScript types. Only erasable syntax is allowed, and line numbers survive. */
export function strip(source: string): string {
  const emit = process.emitWarning;
  // Node prints an ExperimentalWarning on the first call; hide that one warning only.
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const text = typeof warning === "string" ? warning : warning.message;
    if (/stripTypeScriptTypes|Type Stripping/i.test(text)) return;
    return (emit as (...a: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    return stripTypeScriptTypes(source, { mode: "strip" });
  } catch (e) {
    const err = e as Error & { code?: string };
    throw new UsageError(`the script is not valid TypeScript with erasable syntax only: ${err.message}`, "SCRIPT_SYNTAX");
  } finally {
    process.emitWarning = emit;
  }
}

/** A failure inside the sandbox, as the script would see it. */
export interface ScriptFailure {
  name: string;
  message: string;
  /** Present for errors the prelude raised for a call: code, ref, sqlstate, candidates, stop. */
  details: Record<string, unknown>;
  line?: number;
}

export interface Host {
  /** Information the prelude reads once: the sources and their cards. */
  info: unknown;
  /** An asynchronous call: sql, catalog, describe, explain, propose, apply, save. Resolves to a JSON-able reply. */
  call(op: string, payload: unknown): Promise<unknown>;
  budget(): unknown;
  phase(title: string): void;
  log(message: string): void;
}

export interface Evaluation {
  meta: unknown;
  hasDefault: boolean;
}

export interface Sandbox {
  /** Evaluate the script module and read its meta. */
  load(): Evaluation;
  /** Call the default export with args. Settles when the script's promise settles. */
  call(args: unknown): Promise<{ ok: true; value: unknown } | { ok: false; failure: ScriptFailure }>;
  /** Stop the script: the next pump fails it. */
  abort(failure: ScriptFailure): void;
  dispose(): void;
}

function lineOf(stack: unknown): number | undefined {
  const m = /script\.ts:(\d+)/.exec(typeof stack === "string" ? stack : "");
  return m ? Number(m[1]) : undefined;
}

function toFailure(dumped: unknown): ScriptFailure {
  if (dumped && typeof dumped === "object") {
    const { name, message, stack, ...details } = dumped as Record<string, unknown>;
    return { name: String(name ?? "Error"), message: String(message ?? ""), details, line: lineOf(stack) };
  }
  return { name: "Error", message: String(dumped), details: {} };
}

/** Create a sandbox for one script. `js` is the stripped source. */
export async function createSandbox(js: string, host: Host): Promise<Sandbox> {
  const QuickJS = await quickjs();
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(MEMORY);
  runtime.setMaxStackSize(STACK);
  let sliceDeadline = Infinity;
  runtime.setInterruptHandler(() => Date.now() > sliceDeadline);
  const vm: QuickJSContext = runtime.newContext();
  const pending = new Set<QuickJSDeferredPromise>();
  const owned: QuickJSHandle[] = [];
  let aborted: ScriptFailure | undefined;
  let fail: ((f: ScriptFailure) => void) | undefined;
  let disposed = false;

  const slice = <T>(fn: () => T): T => {
    sliceDeadline = Date.now() + CPU_SLICE_MS;
    try {
      return fn();
    } finally {
      sliceDeadline = Infinity;
    }
  };
  /** Run the jobs a resolved promise queued. An uncatchable error (CPU, memory) fails the run. */
  const pump = () => {
    if (disposed) return;
    const r = slice(() => runtime.executePendingJobs());
    if (r.error) {
      const failure = toFailure(vm.dump(r.error));
      r.error.dispose();
      (fail ?? ((f: ScriptFailure) => (aborted ??= f)))(failure);
    }
  };

  const hostAsync = vm.newFunction("__host", (opH, jsonH) => {
    const op = vm.getString(opH);
    const payload = JSON.parse(vm.getString(jsonH));
    const d = vm.newPromise();
    pending.add(d);
    host
      .call(op, payload)
      .then(
        (reply) => JSON.stringify(reply),
        (e: Error) => JSON.stringify({ error: { code: "INTERNAL", message: e.message, stop: true } }),
      )
      .then((json) => {
        if (disposed || !pending.has(d)) return;
        pending.delete(d);
        const h = vm.newString(json);
        d.resolve(h);
        h.dispose();
        pump();
      });
    return d.handle;
  });
  vm.setProp(vm.global, "__host", hostAsync);
  hostAsync.dispose();
  const hostSync = vm.newFunction("__hostSync", (opH, argH) => {
    const op = vm.getString(opH);
    const arg = vm.getString(argH);
    if (op === "info") return vm.newString(JSON.stringify(host.info));
    if (op === "budget") return vm.newString(JSON.stringify(host.budget()));
    if (op === "phase") host.phase(arg);
    else if (op === "log") host.log(arg);
    return vm.undefined;
  });
  vm.setProp(vm.global, "__hostSync", hostSync);
  hostSync.dispose();

  // Captured before the script runs, so that a script cannot change how its own args are read.
  const jsonObj = vm.getProp(vm.global, "JSON");
  const jsonParse = vm.getProp(jsonObj, "parse");
  owned.push(jsonObj, jsonParse);

  let mod: QuickJSHandle | undefined;
  let main: QuickJSHandle | undefined;

  return {
    load() {
      slice(() => {
        const pr = vm.evalCode(PRELUDE, "prelude.js", { type: "global", strict: true });
        if (pr.error) {
          const f = toFailure(vm.dump(pr.error));
          pr.error.dispose();
          throw new Error(`prelude failed: ${f.message}`);
        }
        pr.value.dispose();
      });
      const r = slice(() => vm.evalCode(js, "script.ts", { type: "module" }));
      if (r.error) {
        const f = toFailure(vm.dump(r.error));
        r.error.dispose();
        const code = f.name === "SyntaxError" ? "SCRIPT_SYNTAX" : "SCRIPT_ERROR";
        throw new UsageError(`${f.name}: ${f.message}${f.line ? ` (line ${f.line})` : ""}`, code);
      }
      mod = r.value;
      owned.push(mod);
      const state = vm.getPromiseState(mod);
      if (state.type === "pending") throw new UsageError("the script's module did not finish loading: top-level await is not allowed", "SCRIPT_ERROR");
      if (state.type === "rejected") {
        const f = toFailure(vm.dump(state.error));
        throw new UsageError(`${f.name}: ${f.message}`, "SCRIPT_ERROR");
      }
      if (!state.notAPromise) {
        owned.push(state.value);
        mod = state.value;
      }
      const metaH = vm.getProp(mod, "meta");
      const meta = vm.typeof(metaH) === "undefined" ? undefined : vm.dump(metaH);
      metaH.dispose();
      main = vm.getProp(mod, "default");
      owned.push(main);
      return { meta, hasDefault: vm.typeof(main) === "function" };
    },

    async call(args) {
      if (!main) throw new Error("load() first");
      const argsH = slice(() => {
        const s = vm.newString(JSON.stringify(args ?? {}));
        const parsed = vm.callFunction(jsonParse, jsonObj, s);
        s.dispose();
        return vm.unwrapResult(parsed);
      });
      const started = slice(() => vm.callFunction(main!, vm.undefined, argsH));
      argsH.dispose();
      if (started.error) {
        const f = toFailure(vm.dump(started.error));
        started.error.dispose();
        return { ok: false, failure: f };
      }
      const promiseH = started.value;
      const failed = new Promise<{ ok: false; failure: ScriptFailure }>((resolve) => {
        fail = (failure) => resolve({ ok: false, failure });
        if (aborted) fail(aborted);
      });
      const settled = vm.resolvePromise(promiseH).then((res) => {
        if (res.error) {
          const f = toFailure(vm.dump(res.error));
          res.error.dispose();
          return { ok: false as const, failure: f };
        }
        const value = vm.dump(res.value);
        res.value.dispose();
        return { ok: true as const, value };
      });
      promiseH.dispose();
      pump();
      return Promise.race([settled, failed]);
    },

    abort(failure) {
      aborted ??= failure;
      fail?.(failure);
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      for (const d of pending) d.dispose();
      pending.clear();
      for (const h of owned.reverse()) if (h.alive) h.dispose();
      vm.dispose();
      runtime.dispose();
    },
  };
}
