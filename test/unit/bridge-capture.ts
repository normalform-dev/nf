// A vitest setup file (vitest.config.ts names it). It records every message that passes between the
// prelude and the host in runs that run.ts starts, checks each one against spec/bridge.schema.json, and
// fails the test file when one does not match. It wraps the host that run.ts hands to createSandbox, so
// neither run.ts nor sandbox.ts changes. A sandbox that a test creates with a stub host of its own is left
// alone, because the stub's answers are the test's fixtures, not the host's.
import { readFileSync } from "node:fs";
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import { afterAll, vi } from "vitest";
import type { Host } from "../../src/runtime/sandbox.js";

/** One request and its answer, with the schema definitions they were checked against and what failed. */
export interface Exchange {
  op: string;
  request: unknown;
  answer?: unknown;
  /** The $defs names of bridge.schema.json the request and the answer were checked against. */
  defs: string[];
  errors: string[];
}

export interface BridgeRecord {
  exchanges: Exchange[];
  /** Check one message pair the way the recorder does, without recording it. */
  check(op: string, request: unknown, answer?: unknown): Exchange;
}

declare global {
  var __nfBridge: BridgeRecord;
}

const spec = (name: string) =>
  JSON.parse(
    readFileSync(new URL(`../../spec/${name}`, import.meta.url), "utf8"),
  ) as { $id: string };
const card = spec("card.schema.json");
const bridge = spec("bridge.schema.json");
const ajv = new Ajv2020({ strict: false, allErrors: true });
ajv.addSchema(card);
ajv.addSchema(bridge);
const validators = new Map<string, ValidateFunction>();
const validator = (def: string) => {
  let v = validators.get(def);
  if (!v) {
    v = ajv.getSchema(`${bridge.$id}#/$defs/${def}`);
    if (!v) throw new Error(`bridge.schema.json has no $defs/${def}`);
    validators.set(def, v);
  }
  return v;
};

/** The answer definition of each kind of call. */
const ANSWER: Record<string, string> = {
  sql: "rowsAnswer",
  tool: "rowsAnswer",
  catalog: "rowsAnswer",
  describe: "describeAnswer",
  explain: "explainAnswer",
  propose: "proposeAnswer",
  apply: "applyAnswer",
  load: "loadAnswer",
};
const isError = (a: unknown) =>
  a !== null && typeof a === "object" && "error" in a;

function check(op: string, request: unknown, answer?: unknown): Exchange {
  const x: Exchange = {
    op,
    request,
    ...(answer !== undefined ? { answer } : {}),
    defs: [],
    errors: [],
  };
  const against = (def: string, value: unknown, what: string) => {
    x.defs.push(def);
    const v = validator(def);
    if (!v(value))
      x.errors.push(
        `${what} does not match $defs/${def}: ${ajv.errorsText(v.errors)}`,
      );
  };
  if (op === "info" || op === "budget") {
    against(`${op}Request`, request, `${op} request`);
    against(`${op}Answer`, answer, `${op} answer`);
  } else if (op === "phase" || op === "log") {
    against(`${op}Request`, request, `${op} request`);
  } else if (op === "call") {
    against("callRequest", request, "call request");
    const kind = String((request as { kind?: unknown })?.kind);
    const def = ANSWER[kind];
    if (!def) x.errors.push(`call request has unknown kind ${kind}`);
    else
      against(isError(answer) ? "errorAnswer" : def, answer, `${kind} answer`);
  } else if (op === "save" || op === "note") {
    against(`${op}Request`, request, `${op} request`);
    against(
      isError(answer) ? "errorAnswer" : `${op}Answer`,
      answer,
      `${op} answer`,
    );
  } else x.errors.push(`unknown host operation ${op}`);
  return x;
}

const exchanges: Exchange[] = [];
globalThis.__nfBridge = { exchanges, check };

/** The message as it crosses the bridge: JSON text, so undefined members are gone. */
const wire = (v: unknown) =>
  v === undefined ? undefined : JSON.parse(JSON.stringify(v));
const record = (op: string, request: unknown, answer?: unknown) =>
  exchanges.push(check(op, wire(request), wire(answer)));

function recording(host: Host): Host {
  return {
    get info() {
      record("info", "", host.info);
      return host.info;
    },
    call: async (op, payload) => {
      const answer = await host.call(op, payload);
      record(op, payload, answer);
      return answer;
    },
    budget: () => {
      const answer = host.budget();
      record("budget", "", answer);
      return answer;
    },
    phase: (title) => {
      record("phase", title);
      host.phase(title);
    },
    log: (message) => {
      record("log", message);
      host.log(message);
    },
  };
}

vi.mock("../../src/runtime/sandbox.js", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("../../src/runtime/sandbox.js")>();
  return {
    ...real,
    createSandbox: (js: string, host: Host) =>
      real.createSandbox(
        js,
        /[\\/]src[\\/]runtime[\\/]run\.[jt]s\b/.test(new Error().stack ?? "")
          ? recording(host)
          : host,
      ),
  };
});

afterAll(() => {
  const bad = exchanges.filter((x) => x.errors.length);
  if (bad.length)
    throw new Error(
      `${bad.length} of ${exchanges.length} bridge messages do not match spec/bridge.schema.json:\n${bad
        .slice(0, 10)
        .map(
          (x) =>
            `${x.errors.join("; ")}\n  request: ${JSON.stringify(x.request)}\n  answer: ${JSON.stringify(x.answer)}`,
        )
        .join("\n")}`,
    );
});
