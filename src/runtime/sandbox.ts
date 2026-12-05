// The sandbox: QuickJS compiled to WebAssembly. One runtime and one context per evaluation, with a
// memory limit, a stack limit, and a CPU limit on each synchronous stretch of script. The script's
// only way out is the two host functions the prelude captures. Every handle is disposed on every path.
//
// Script code runs only inside a CPU slice. Getters, toJSON, Proxy traps and a replaced Promise are all
// script code, so the host never reads a script value with vm.dump: values and thrown errors cross as
// JSON text that functions captured before the script ran produce, under a slice.
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import {
  type CustomizeVariantOptions,
  newQuickJSWASMModuleFromVariant,
  newVariant,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSSyncVariant,
  type QuickJSWASMModule,
} from "quickjs-emscripten-core";
import { UsageError } from "./errors.js";

const PRELUDE = readFileSync(new URL("./prelude.js", import.meta.url), "utf8");
const MEMORY = 64 * 1024 * 1024;
// QuickJS counts only its own share of the WebAssembly stack, but each of its frames also takes room on
// V8's native stack, about ten times as much for JSON.stringify of nested values. From about 96 KB V8
// runs out first and throws out of the middle of QuickJS; at 64 KB QuickJS's own check fires first, so
// deep recursion is a script stack failure. It allows about 370 plain recursive calls.
const STACK = 64 * 1024;
/** CPU allowed between two awaits of a call. */
export const CPU_SLICE_MS = 2000;

let modulePromise: Promise<QuickJSWASMModule> | undefined;
// Emscripten prints "Aborted(...)" on stderr before it throws, and QuickJS aborts when a runtime is freed
// that still holds objects, as it does after the memory limit cut a chain of jobs short with no error the
// host can see. Throwing from onAbort skips the print; the error still carries the message to the caller.
const onAbort = (what: unknown) => {
  throw new Error(`QuickJS aborted: ${String(what)}`);
};
// The variant's types describe its CommonJS build; imported as ESM, its default export is the variant itself.
// onAbort is an Emscripten module option that quickjs-emscripten passes through but does not declare.
const quickjs = () =>
  (modulePromise ??= import("@jitl/quickjs-wasmfile-release-sync").then(
    ({ default: base }) =>
      newQuickJSWASMModuleFromVariant(
        newVariant(base as unknown as QuickJSSyncVariant, {
          emscriptenModule: {
            onAbort,
          } as CustomizeVariantOptions["emscriptenModule"],
        }),
      ),
  ));

// Made inside the VM before the prelude and the script run, and never put on the global object, so the
// script can neither reach these functions nor replace what they use. `error` reads a thrown value as
// JSON text of primitives: details holds each own field as its own JSON text, and a field that has none
// is left out. `watch` attaches the host's callbacks with the original Promise machinery.
const HELPERS = `(() => {
  "use strict";
  const stringify = JSON.stringify, keys = Object.keys, create = Object.create, apply = Reflect.apply, str = String;
  const P = Promise, resolve = P.resolve, then = P.prototype.then;
  const get = (o, k) => { try { return o[k]; } catch { return undefined; } };
  const text = (v) => { try { return str(v); } catch { return ""; } };
  return {
    error(e) {
      const out = create(null);
      out.details = create(null);
      if (e === null || (typeof e !== "object" && typeof e !== "function")) {
        out.name = "Error"; out.message = text(e); out.stack = "";
        return stringify(out);
      }
      let own = [];
      try { own = keys(e); } catch {}
      for (let i = 0; i < own.length; i++) {
        const k = own[i];
        if (k === "name" || k === "message" || k === "stack") continue;
        try { const j = stringify(get(e, k)); if (typeof j === "string") out.details[k] = j; } catch {}
      }
      const name = get(e, "name"), message = get(e, "message"), stack = get(e, "stack");
      out.name = name === undefined ? "Error" : text(name);
      out.message = message === undefined ? "" : text(message);
      out.stack = typeof stack === "string" ? stack : "";
      return stringify(out);
    },
    watch(p, ok, fail) { apply(then, apply(resolve, P, [p]), [ok, fail]); },
  };
})()`;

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
    throw new UsageError(
      `the script is not valid TypeScript with erasable syntax only: ${err.message}`,
      "SCRIPT_SYNTAX",
    );
  } finally {
    process.emitWarning = emit;
  }
}

/** A failure inside the sandbox, as the script would see it. */
export interface ScriptFailure {
  /** The error's name. "ResultError" means the return value has no JSON form. */
  name: string;
  message: string;
  /** Present for errors the prelude raised for a call: code, ref, sqlstate, position, candidates, stop. */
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

export type Outcome =
  | { ok: true; value: unknown }
  | { ok: false; failure: ScriptFailure };

export interface Sandbox {
  /** Evaluate the script module and read its meta. */
  load(): Evaluation;
  /** Call the default export with args. Settles when the script's promise settles. */
  call(args: unknown): Promise<Outcome>;
  /** Stop the script: the next pump fails it. */
  abort(failure: ScriptFailure): void;
  /** Free the sandbox. It never throws, so a failed teardown cannot replace a run's outcome. */
  dispose(): void;
}

function lineOf(stack: unknown): number | undefined {
  const m = /script\.ts:(\d+)/.exec(typeof stack === "string" ? stack : "");
  return m ? Number(m[1]) : undefined;
}

/** The CPU slice ran out. run.ts reports this shape as SCRIPT_CPU_LIMIT. */
const interruptedFailure = (line?: number): ScriptFailure => ({
  name: "InternalError",
  message: "interrupted",
  details: {},
  ...(line ? { line } : {}),
});
/** A stack ran out. run.ts reports this shape as SCRIPT_STACK_LIMIT. */
const overflowFailure = (): ScriptFailure => ({
  name: "InternalError",
  message: "stack overflow",
  details: {},
});
/** The memory limit was reached. run.ts reports this shape as SCRIPT_MEMORY_LIMIT. */
const outOfMemoryFailure = (): ScriptFailure => ({
  name: "InternalError",
  message: "out of memory",
  details: {},
});
const isInterrupt = (f: ScriptFailure) =>
  f.name === "InternalError" && f.message === "interrupted";
const resultFailure = (message: string, line?: number): ScriptFailure => ({
  name: "ResultError",
  message,
  details: {},
  ...(line ? { line } : {}),
});

/** A failure found on the host side of a slice, thrown to the method that entered the VM. */
class Stopped extends Error {
  constructor(readonly failure: ScriptFailure) {
    super(failure.message);
  }
}

/** Create a sandbox for one script. `js` is the stripped source. */
export async function createSandbox(js: string, host: Host): Promise<Sandbox> {
  const QuickJS = await quickjs();
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(MEMORY);
  runtime.setMaxStackSize(STACK);
  let sliceDeadline = Infinity;
  /** Whether the last slice was cut short. An interrupt can end inside a job as a rejected promise, so no error says so. */
  let interrupted = false;
  /** Whether any slice was cut short. A cut can leave objects QuickJS cannot free, so dispose() skips the frees. */
  let everInterrupted = false;
  runtime.setInterruptHandler(() => {
    if (Date.now() <= sliceDeadline) return false;
    interrupted = true;
    everInterrupted = true;
    return true;
  });
  const vm: QuickJSContext = runtime.newContext();
  const pending = new Set<QuickJSDeferredPromise>();
  const owned: QuickJSHandle[] = [];
  let aborted: ScriptFailure | undefined;
  let fail: ((f: ScriptFailure) => void) | undefined;
  let disposed = false;
  /** V8's own stack ran out inside QuickJS (its parser has no stack check), so the module's state is unknown. */
  let wrecked = false;

  /** Run fn as one synchronous stretch of script with a CPU deadline. A nested call shares the outer deadline. */
  const slice = <T>(fn: () => T): T => {
    if (wrecked) throw new Stopped(overflowFailure());
    if (sliceDeadline !== Infinity) return fn();
    sliceDeadline = Date.now() + CPU_SLICE_MS;
    interrupted = false;
    try {
      return fn();
    } catch (e) {
      if (e instanceof RangeError && /call stack/i.test(e.message)) {
        wrecked = true;
        throw new Stopped(overflowFailure());
      }
      throw e;
    } finally {
      sliceDeadline = Infinity;
    }
  };
  const free = (h: QuickJSHandle) => {
    if (!wrecked && !disposed && h.alive) h.dispose();
  };

  /**
   * Read a thrown value as a failure, under a slice of its own, and dispose it. After an interrupt no
   * script code runs again: the line comes from the stack QuickJS stored on its own error.
   */
  const failureOf = (errH: QuickJSHandle, cut: boolean): ScriptFailure => {
    try {
      if (cut) {
        const stackH = slice(() => vm.getProp(errH, "stack"));
        const stack =
          vm.typeof(stackH) === "string" ? vm.getString(stackH) : undefined;
        stackH.dispose();
        return interruptedFailure(lineOf(stack));
      }
      const r = slice(() => vm.callFunction(describeError, vm.undefined, errH));
      if (r.error) {
        const cutNow = interrupted;
        r.error.dispose();
        return cutNow
          ? interruptedFailure()
          : {
              name: "Error",
              message: "the script threw a value that cannot be read",
              details: {},
            };
      }
      const d = JSON.parse(vm.getString(r.value)) as {
        name: string;
        message: string;
        stack: string;
        details: Record<string, string>;
      };
      r.value.dispose();
      const details = Object.fromEntries(
        Object.entries(d.details).map(([k, v]) => [k, JSON.parse(v)]),
      );
      return {
        name: d.name,
        message: d.message,
        details,
        line: lineOf(d.stack),
      };
    } catch (e) {
      if (e instanceof Stopped) return e.failure;
      throw e;
    } finally {
      free(errH);
    }
  };

  /** Read the return value as JSON, made inside the VM by the captured JSON.stringify, and dispose it. */
  const readResult = (h: QuickJSHandle): Outcome => {
    try {
      const kind = vm.typeof(h);
      if (kind === "undefined") return { ok: true, value: undefined };
      const r = slice(() => vm.callFunction(jsonStringify, jsonObj, h));
      if (r.error) {
        const f = failureOf(r.error, interrupted);
        if (isInterrupt(f)) return { ok: false, failure: f };
        return {
          ok: false,
          failure: resultFailure(
            `the return value has no JSON form: ${f.name}: ${f.message}`,
            f.line,
          ),
        };
      }
      const json =
        vm.typeof(r.value) === "string" ? vm.getString(r.value) : undefined;
      r.value.dispose();
      if (json === undefined)
        return {
          ok: false,
          failure: resultFailure(
            `the return value is ${/^[aeiou]/.test(kind) ? "an" : "a"} ${kind}, which has no JSON form`,
          ),
        };
      return { ok: true, value: JSON.parse(json) };
    } catch (e) {
      if (e instanceof Stopped) return { ok: false, failure: e.failure };
      throw e;
    } finally {
      free(h);
    }
  };

  /** Report a failure the host found. It wins over a value the same stretch of jobs produced. */
  const report = (f: ScriptFailure) => {
    aborted ??= f;
    fail?.(aborted);
  };

  /** Run the jobs a resolved promise queued. An uncatchable error (CPU, memory) fails the run. */
  const pump = () => {
    if (disposed || wrecked) return;
    try {
      const r = slice(() => runtime.executePendingJobs());
      const cut = interrupted;
      if (r.error) {
        // Only an uncatchable error leaves the job queue: a job's own exception rejects its promise instead. QuickJS
        // throws null when it runs out of memory while it is already out of memory and cannot make an error object.
        if (!cut && vm.sameValue(r.error, vm.null)) {
          free(r.error);
          report(outOfMemoryFailure());
        } else report(failureOf(r.error, cut));
      }
      // An interrupt inside a job can end as a rejected promise, so the jobs come back without an error.
      else if (cut) report(interruptedFailure());
    } catch (e) {
      if (!(e instanceof Stopped)) throw e;
      report(e.failure);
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
        (e: Error) =>
          JSON.stringify({
            error: { code: "INTERNAL", message: e.message, stop: true },
          }),
      )
      .then((json) => {
        if (disposed || wrecked || !pending.has(d)) return;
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

  // Captured before the script runs, so that a script cannot change how its own args and values are read.
  const jsonObj = vm.getProp(vm.global, "JSON");
  const jsonParse = vm.getProp(jsonObj, "parse");
  const jsonStringify = vm.getProp(jsonObj, "stringify");
  const helpers = vm.unwrapResult(
    vm.evalCode(HELPERS, "helpers.js", { type: "global", strict: true }),
  );
  const describeError = vm.getProp(helpers, "error");
  const watch = vm.getProp(helpers, "watch");
  owned.push(jsonObj, jsonParse, jsonStringify, helpers, describeError, watch);

  let mod: QuickJSHandle | undefined;
  let main: QuickJSHandle | undefined;

  /**
   * A CPU limit hit while the module loads or while nf reads meta is the same failure as one hit while
   * the script runs, so it has the same code and exit, not the usage code of a bad script or bad meta.
   */
  const cpuLimit = (f: ScriptFailure) => {
    if (isInterrupt(f))
      throw new UsageError(
        `the script ran ${CPU_SLICE_MS / 1000} s without awaiting a call while it loaded${f.line ? ` (line ${f.line})` : ""}`,
        "SCRIPT_CPU_LIMIT",
      );
    return f;
  };

  const loadModule = (): Evaluation => {
    const pr = slice(() =>
      vm.evalCode(PRELUDE, "prelude.js", { type: "global", strict: true }),
    );
    if (pr.error)
      throw new Error(
        `prelude failed: ${failureOf(pr.error, interrupted).message}`,
      );
    pr.value.dispose();
    const r = slice(() => vm.evalCode(js, "script.ts", { type: "module" }));
    if (r.error) {
      const f = cpuLimit(failureOf(r.error, interrupted));
      const code = f.name === "SyntaxError" ? "SCRIPT_SYNTAX" : "SCRIPT_ERROR";
      throw new UsageError(
        `${f.name}: ${f.message}${f.line ? ` (line ${f.line})` : ""}`,
        code,
      );
    }
    mod = r.value;
    owned.push(mod);
    const state = vm.getPromiseState(mod);
    if (state.type === "pending")
      throw new UsageError(
        "the script's module did not finish loading: top-level await is not allowed",
        "SCRIPT_ERROR",
      );
    if (state.type === "rejected") {
      const f = cpuLimit(failureOf(state.error, false));
      throw new UsageError(`${f.name}: ${f.message}`, "SCRIPT_ERROR");
    }
    if (!state.notAPromise) {
      owned.push(state.value);
      mod = state.value;
    }
    const metaH = slice(() => vm.getProp(mod!, "meta"));
    let meta: unknown;
    try {
      if (vm.typeof(metaH) !== "undefined") {
        const r = slice(() => vm.callFunction(jsonStringify, jsonObj, metaH));
        if (r.error) {
          const f = cpuLimit(failureOf(r.error, interrupted));
          throw new UsageError(
            `meta: it has no JSON form: ${f.name}: ${f.message}`,
            "BAD_META",
          );
        }
        // A meta with no JSON form at all, such as a function, reads as missing.
        meta =
          vm.typeof(r.value) === "string"
            ? JSON.parse(vm.getString(r.value))
            : undefined;
        r.value.dispose();
      }
    } finally {
      free(metaH);
    }
    main = slice(() => vm.getProp(mod!, "default"));
    owned.push(main);
    return { meta, hasDefault: vm.typeof(main) === "function" };
  };

  return {
    load() {
      try {
        return loadModule();
      } catch (e) {
        if (e instanceof Stopped)
          throw new UsageError(
            `${e.failure.name}: ${e.failure.message}`,
            "SCRIPT_ERROR",
          );
        throw e;
      }
    },

    async call(args) {
      if (!main) throw new Error("load() first");
      let settle!: (s: { ok: boolean; h: QuickJSHandle }) => void;
      const reached = new Promise<{ ok: boolean; h: QuickJSHandle }>(
        (resolve) => (settle = resolve),
      );
      try {
        const argsH = slice(() => {
          const s = vm.newString(JSON.stringify(args ?? {}));
          const parsed = vm.callFunction(jsonParse, jsonObj, s);
          s.dispose();
          return vm.unwrapResult(parsed);
        });
        const started = slice(() =>
          vm.callFunction(main!, vm.undefined, argsH),
        );
        const startCut = interrupted;
        argsH.dispose();
        if (started.error)
          return { ok: false, failure: failureOf(started.error, startCut) };
        const onOk = vm.newFunction("ok", (h) =>
          settle({ ok: true, h: h.dup() }),
        );
        const onFail = vm.newFunction("fail", (h) =>
          settle({ ok: false, h: h.dup() }),
        );
        const watched = slice(() =>
          vm.callFunction(watch, vm.undefined, started.value, onOk, onFail),
        );
        const watchCut = interrupted;
        started.value.dispose();
        onOk.dispose();
        onFail.dispose();
        if (watched.error)
          return { ok: false, failure: failureOf(watched.error, watchCut) };
        watched.value.dispose();
      } catch (e) {
        if (e instanceof Stopped) return { ok: false, failure: e.failure };
        throw e;
      }
      const failed = new Promise<Outcome>((resolve) => {
        fail = (failure) => resolve({ ok: false, failure });
        if (aborted) fail(aborted);
      });
      // This runs in a later host task, so it reads the value under a slice of its own.
      const settled = reached.then(({ ok, h }): Outcome => {
        if (aborted || disposed) {
          free(h);
          return {
            ok: false,
            failure: aborted ?? {
              name: "Error",
              message: "the sandbox is closed",
              details: {},
            },
          };
        }
        return ok ? readResult(h) : { ok: false, failure: failureOf(h, false) };
      });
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
      // A failed teardown must not replace the run's outcome. QuickJS asserts when the runtime still holds
      // objects, as it can after the CPU limit cut a slice short, so a cut run is not freed at all; after
      // V8's stack ran out the module's state is unknown. Either way the next sandbox gets a fresh module.
      if (wrecked || everInterrupted) {
        pending.clear();
        modulePromise = undefined;
        return;
      }
      try {
        for (const d of pending) d.dispose();
        pending.clear();
        for (const h of owned.reverse()) if (h.alive) h.dispose();
        vm.dispose();
        runtime.dispose();
      } catch {
        modulePromise = undefined;
      }
    },
  };
}
