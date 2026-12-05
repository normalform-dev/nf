// The sandbox of arm B: generic code mode. The model's JavaScript runs in QuickJS compiled to WebAssembly,
// with a memory limit, a stack limit and a deadline, and its only way out is execute_sql. This host is
// written for the benchmark and shares no code with nf's own sandbox; it uses the same QuickJS packages.
import { newQuickJSWASMModuleFromVariant, newVariant, shouldInterruptAfterDeadline } from "quickjs-emscripten-core";

let modulePromise;
const onAbort = (what) => {
  throw new Error(`QuickJS aborted: ${String(what)}`);
};
const quickjs = () =>
  (modulePromise ??= import("@jitl/quickjs-wasmfile-release-sync").then(({ default: base }) =>
    newQuickJSWASMModuleFromVariant(newVariant(base, { emscriptenModule: { onAbort } })),
  ));

const PRELUDE = `
const execute_sql = async (statement) => JSON.parse(await __execute(String(statement)));
const console = { log: (...a) => __log(a.map((x) => typeof x === "string" ? x : JSON.stringify(x)).join(" ")) };
`;

/**
 * Run the body of an async function. execute(statement) answers each execute_sql call with rows; the
 * function's return value comes back as JSON. Resolves { result } or { error }, and always { logs }.
 */
export async function runCode(code, execute, { timeoutMs = 60_000, memoryBytes = 64 * 1024 * 1024 } = {}) {
  const module = await quickjs();
  const runtime = module.newRuntime();
  runtime.setMemoryLimit(memoryBytes);
  runtime.setMaxStackSize(256 * 1024);
  const deadline = Date.now() + timeoutMs;
  runtime.setInterruptHandler(shouldInterruptAfterDeadline(deadline));
  const ctx = runtime.newContext();
  const logs = [];
  const pending = new Set();
  let settle;
  const finished = new Promise((resolve) => (settle = resolve));
  const pump = () => {
    const r = runtime.executePendingJobs();
    if (r.error) {
      const e = ctx.dump(r.error);
      r.error.dispose();
      settle({ error: `${e?.name ?? "Error"}: ${e?.message ?? String(e)}` });
    }
  };
  try {
    const fns = {
      __log: ctx.newFunction("__log", (s) => {
        if (logs.length < 200) logs.push(String(ctx.getString(s)).slice(0, 2000));
      }),
      __execute: ctx.newFunction("__execute", (s) => {
        const statement = ctx.getString(s);
        const deferred = ctx.newPromise();
        pending.add(deferred);
        execute(statement).then(
          (rows) => {
            if (!pending.delete(deferred)) return;
            const h = ctx.newString(JSON.stringify(rows));
            deferred.resolve(h);
            h.dispose();
            deferred.dispose();
            pump();
          },
          (err) => {
            if (!pending.delete(deferred)) return;
            const h = ctx.newError(String(err?.message ?? err));
            deferred.reject(h);
            h.dispose();
            deferred.dispose();
            pump();
          },
        );
        return deferred.handle;
      }),
      __finish: ctx.newFunction("__finish", (s) => settle({ result: ctx.getString(s) })),
      __fail: ctx.newFunction("__fail", (s) => settle({ error: ctx.getString(s) })),
    };
    for (const [name, fn] of Object.entries(fns)) {
      ctx.setProp(ctx.global, name, fn);
      fn.dispose();
    }
    const source = `${PRELUDE}
(async () => {
${code}
})().then(
  (v) => { let j; try { j = JSON.stringify(v === undefined ? null : v); } catch (e) { __fail("the return value has no JSON form: " + e); return; } __finish(j === undefined ? "null" : j); },
  (e) => __fail(String(e && e.stack ? e.name + ": " + e.message + "\\n" + e.stack : e)),
);`;
    const evaluated = ctx.evalCode(source, "answer.js");
    if (evaluated.error) {
      const e = ctx.dump(evaluated.error);
      evaluated.error.dispose();
      return { error: `${e?.name ?? "Error"}: ${e?.message ?? String(e)}`, logs };
    }
    evaluated.value.dispose();
    pump();
    let timeout;
    const timer = new Promise((resolve) => (timeout = setTimeout(() => resolve({ error: `the code ran longer than ${timeoutMs / 1000} s` }), Math.max(0, deadline - Date.now()))));
    const outcome = await Promise.race([finished, timer]);
    clearTimeout(timeout);
    if ("result" in outcome) return { result: JSON.parse(outcome.result), logs };
    return { error: outcome.error, logs };
  } finally {
    for (const d of pending) d.dispose();
    pending.clear();
    try {
      ctx.dispose();
      runtime.dispose();
    } catch {
      // A runtime freed while a promise chain still holds objects aborts; the outcome is already known.
    }
  }
}
