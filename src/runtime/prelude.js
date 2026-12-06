// The SDK inside the sandbox. It runs before the script. Its only doors to the host are
// __host(op, json), which returns a promise of a JSON string, and __hostSync(op, arg).
// Both are removed from the global object before the script runs.
(() => {
  // biome-ignore lint/suspicious/noRedundantUseStrict: the sandbox evaluates the prelude as a global script, not as a module, so the directive is not redundant
  "use strict";
  const host = globalThis.__host;
  const hostSync = globalThis.__hostSync;
  delete globalThis.__host;
  delete globalThis.__hostSync;
  const parse = JSON.parse;
  const stringify = JSON.stringify;

  /** A call failed on the database. Inside parallel and pipeline it becomes null. */
  class CallError extends Error {
    constructor(e) {
      super(e.message);
      this.name = "CallError";
      Object.assign(this, e);
    }
  }
  /** A refusal, a spent budget, a missing approval. Never data: it ends the run. */
  class StopError extends Error {
    constructor(e) {
      super(e.message);
      this.name = "StopError";
      Object.assign(this, e);
    }
  }
  class ColumnError extends Error {
    constructor(m) {
      super(m);
      this.name = "ColumnError";
    }
  }

  const PASS = new Set([
    "toJSON",
    "then",
    "constructor",
    "valueOf",
    "toString",
    "length",
  ]);
  const strictRow = (row, r) =>
    new Proxy(row, {
      get(t, k) {
        if (typeof k !== "string" || k in t || PASS.has(k)) return t[k];
        throw new ColumnError(
          `no column ${k} in ${r.ref} (${r.label}). Its columns: ${r.columns.map((c) => c.name).join(", ")}`,
        );
      },
    });
  // An API object whose missing members throw: reading catalog.searh ends the run with a message that lists what
  // exists, instead of an undefined that fails later as "not a function". The prelude's own probes pass.
  const PROBES = new Set(["__frag", "__parts", "__source", "__options", "raw"]);
  const strictApi = (obj, what) => {
    const members = Object.keys(obj).join(", ");
    return new Proxy(obj, {
      get(t, k) {
        if (typeof k !== "string" || k in t || PASS.has(k) || PROBES.has(k))
          return t[k];
        throw new RangeError(
          `${what} has no member ${k}. Its members: ${members}`,
        );
      },
    });
  };
  const toRows = (r) => {
    const rows = r.rows.map((row) => strictRow(row, r));
    for (const k of [
      "ref",
      "columns",
      "truncated",
      "source",
      "elapsedMs",
      "cached",
    ])
      Object.defineProperty(rows, k, { value: r[k], enumerable: false });
    return rows;
  };

  let phaseNow = null;
  const send = (call, options = {}) =>
    // .opts({ phase }) overrides the current phase; an undefined one, which JSON would drop, does not.
    host(
      "call",
      stringify({
        ...call,
        options: {
          ...options,
          phase: options.phase === undefined ? phaseNow : options.phase,
        },
      }),
    ).then((json) => {
      const r = parse(json);
      if (r.error)
        throw r.error.stop ? new StopError(r.error) : new CallError(r.error);
      return r;
    });

  const isQuery = (v) =>
    v !== null && typeof v === "object" && Array.isArray(v.__parts);
  const query = (call, options = {}) => {
    let sent;
    return Object.freeze({
      __parts: call.parts,
      __source: call.source,
      __options: options,
      opts: (o) => query(call, { ...options, ...o }),
      describe: () =>
        send({ ...call, kind: "describe" }, options).then((r) => r.columns),
      explain: () =>
        send({ ...call, kind: "explain" }, options).then((r) => r.explain),
      // biome-ignore lint/suspicious/noThenProperty: a query is thenable by design, so that a script awaits sql`...` for its rows
      then(ok, fail) {
        sent ??= send(call, options).then(toRows);
        return sent.then(ok, fail);
      },
    });
  };

  const frag = (f, ...args) => Object.freeze({ __frag: { f, args } });
  const toParts = (expr, what) => {
    if (isQuery(expr)) return expr.__parts;
    if (expr?.__frag) return [expr.__frag];
    throw new TypeError(
      `${what}: pass sql\`...\` or sql.id(...), not ${typeof expr}`,
    );
  };

  const makeSql = (source) => {
    const sql = (strings, ...values) => {
      if (!strings || !Array.isArray(strings.raw))
        throw new TypeError("sql is a tagged template: write sql`SELECT ...`");
      const parts = [strings[0]];
      values.forEach((v, i) => {
        if (v?.__frag) parts.push(v.__frag);
        else if (isQuery(v)) {
          if (v.__source !== source)
            throw new TypeError(
              `a query of source ${v.__source} cannot be spliced into one of ${source}`,
            );
          parts.push(...v.__parts);
        } else if (Array.isArray(v)) {
          if (!v.length)
            throw new TypeError("sql: an empty list has no SQL form");
          parts.push("(");
          v.forEach((x, j) => {
            if (j) parts.push(", ");
            parts.push({ p: x });
          });
          parts.push(")");
        } else if (v === undefined)
          throw new TypeError(`sql: value ${i + 1} is undefined`);
        else parts.push({ p: v });
        parts.push(strings[i + 1]);
      });
      return query({ kind: "sql", source, parts });
    };
    sql.id = (...names) => {
      for (const n of names)
        if (typeof n !== "string" || !n || n.includes("\0"))
          throw new TypeError(`sql.id: ${stringify(n)} is not a name`);
      return frag("id", ...names);
    };
    sql.limit = (n) => {
      if (!Number.isSafeInteger(n) || n < 0)
        throw new TypeError("sql.limit: a whole number of rows");
      return frag("limit", n);
    };
    sql.bucket = (unit, expr) => {
      if (!["year", "month", "day"].includes(unit))
        throw new TypeError(
          `sql.bucket: unit ${stringify(unit)} is not year, month or day`,
        );
      return frag("bucket", unit, toParts(expr, "sql.bucket"));
    };
    sql.decimal = (expr, scale) => {
      if (!Number.isInteger(scale) || scale < 0 || scale > 38)
        throw new TypeError(
          "sql.decimal: scale is a whole number from 0 to 38",
        );
      return frag("decimal", toParts(expr, "sql.decimal"), scale);
    };
    return strictApi(Object.freeze(sql), "sql");
  };

  /** A notes call: the host answers with the note's id, or with an error that always stops the run. */
  const noteHost = (request) =>
    host("note", stringify(request)).then((json) => {
      const r = parse(json);
      if (r.error) throw new StopError(r.error);
      return r;
    });
  const info = parse(hostSync("info", ""));
  // A source is a function that only throws, with the source's members as its own, so that a script which uses
  // source("shop") itself as a tag learns to write source("shop").sql`...` instead of reading "not a function".
  // toJSON keeps the JSON form that a source had as a plain object.
  const asSource = (members) => {
    const plain = Object.freeze(members);
    const self = () => {
      throw new TypeError(
        `source(${stringify(plain.name)}) is not a tag: query the source with source(${stringify(plain.name)}).sql\`SELECT ...\``,
      );
    };
    for (const k of Object.keys(plain))
      Object.defineProperty(self, k, { value: plain[k], enumerable: true });
    Object.defineProperty(self, "toJSON", { value: () => plain });
    return Object.freeze(self);
  };
  const api = ({ name, card }) => {
    const cat =
      (fn) =>
      (...a) =>
        query({ kind: "catalog", source: name, name: fn, params: a });
    return asSource({
      name,
      card,
      sql: makeSql(name),
      catalog: strictApi(
        Object.freeze({
          schemas: cat("schemas"),
          tables: cat("tables"),
          columns: cat("columns"),
          keys: cat("keys"),
          notes: cat("notes"),
          /** Table names, column names and accepted notes that contain the text, on every source of the run. */
          search: (text) =>
            query({
              kind: "catalog",
              source: name,
              name: "search",
              params: [text],
            }),
          /** SELECT * from the table, n rows (10 when n is left out, at most 100), as a sql call. */
          sample: (table, n) =>
            query({
              kind: "catalog",
              source: name,
              name: "sample",
              params: n === undefined ? [table] : [table, n],
            }),
          /** One profile row per column of the table. */
          profile: (table) =>
            query({
              kind: "catalog",
              source: name,
              name: "profile",
              params: [table],
            }),
        }),
        "catalog",
      ),
      notes: strictApi(
        Object.freeze({
          /** Write a field note about a table or column of this source. It is written when the run returns. */
          propose: (n) => {
            if (!n || typeof n !== "object")
              throw new TypeError(
                "notes.propose: pass { table, column?, text, evidence }",
              );
            return noteHost({
              source: name,
              table: n.table,
              column: n.column,
              text: n.text,
              evidence: n.evidence,
            });
          },
          /** Rewrite a note of this source with new text and evidence. It is written when the run returns. */
          update: (id, n) => {
            if (!n || typeof n !== "object")
              throw new TypeError(
                "notes.update: pass the note's id and { text, evidence }",
              );
            return noteHost({
              action: "update",
              source: name,
              id,
              text: n.text,
              evidence: n.evidence,
            });
          },
          /** Delete a note of this source. Its file is removed when the run returns. */
          delete: (id) => noteHost({ action: "delete", source: name, id }),
        }),
        "notes",
      ),
    });
  };
  const all = Object.freeze(info.sources.map(api));
  const first = all.find((s) => s.name === info.defaultSource) ?? all[0];

  // Named tools: tools.<name>({ ... }) sends the tool's name and the values; the host makes the statement, binds
  // the values and fills the parameters that come from the run's identity, which the script never sees.
  const toolCall = (t, values, options = {}) => {
    let sent;
    return Object.freeze({
      opts: (o) => toolCall(t, values, { ...options, ...o }),
      // biome-ignore lint/suspicious/noThenProperty: a tool call is thenable by design, so that a script awaits tools.<name>(...) for its rows
      then(ok, fail) {
        sent ??= send(
          {
            kind: "tool",
            source: t.source,
            tool: t.name,
            args: values === undefined ? {} : values,
          },
          options,
        ).then(toRows);
        return sent.then(ok, fail);
      },
    });
  };
  const toolFns = Object.freeze(
    Object.fromEntries(
      (info.tools ?? []).map((t) => [t.name, (values) => toolCall(t, values)]),
    ),
  );
  const toolNames = (info.tools ?? []).map((t) => t.name).join(", ") || "none";
  const toolsApi = new Proxy(toolFns, {
    get(t, k) {
      if (typeof k !== "string" || k in t || PASS.has(k)) return t[k];
      const e = new RangeError(
        `there is no tool ${k} in this run. Tools: ${toolNames}`,
      );
      // The host reads the name to tell a tool whose source the run lacks from one that does not exist.
      e.tool = k;
      throw e;
    },
  });

  /** A failed call is data; a refusal, a limit or a bug is not. */
  const settle = async (run) => {
    try {
      return await run();
    } catch (e) {
      if (e instanceof CallError) return null;
      throw e;
    }
  };
  // A resumed or replayed run must make the same calls, so a script has no clock and no randomness.
  const banned = (what) => () => {
    throw new Error(
      `${what} is not available in a script: take the time from the database (CURRENT_TIMESTAMP), or pass a value in args`,
    );
  };
  const meter = (k) =>
    Object.freeze({
      get total() {
        return parse(hostSync("budget", ""))[k].total;
      },
      spent: () => parse(hostSync("budget", ""))[k].spent,
      remaining: () => {
        const b = parse(hostSync("budget", ""))[k];
        return Math.max(0, b.total - b.spent);
      },
    });
  // The time spent would be a clock, so the seconds meter gives only its total.
  const secondsMeter = Object.freeze({
    get total() {
      return parse(hostSync("budget", "")).seconds.total;
    },
    spent: banned("budget.seconds.spent()"),
    remaining: banned("budget.seconds.remaining()"),
  });

  const globals = {
    sql: first?.sql,
    catalog: first?.catalog,
    notes: first?.notes,
    sources: all,
    /**
     * The run's workspace. local.sql is the same tag as any source's and is read-only. local.table(name, q) with a
     * query that has not been awaited copies its rows into a new table on the host, so they never enter the
     * sandbox; local.table(name, rows) loads rows the script holds.
     */
    local: strictApi(
      Object.freeze({
        sql: makeSql("local"),
        table: (name, from) => {
          if (isQuery(from))
            return send(
              {
                kind: "load",
                name,
                source: from.__source,
                parts: from.__parts,
              },
              from.__options,
            );
          if (!Array.isArray(from))
            throw new TypeError(
              "local.table: pass a query that has not been awaited, such as sql`SELECT ...`, or an array of rows",
            );
          // Rows a call returned carry its ref. The host takes it only as a hint: it compares the rows with what that
          // call returned before it trusts the ref, the call's columns or whether the call was cut.
          return send({
            kind: "load",
            name,
            rows: from,
            ...(typeof from.ref === "string" ? { ref: from.ref } : {}),
          });
        },
      }),
      "local",
    ),
    tools: toolsApi,
    source: (name) => {
      const s = all.find((x) => x.name === name);
      if (!s) {
        const e = new RangeError(
          `source ${name} is not configured for this run. Configured: ${all.map((x) => x.name).join(", ")}`,
        );
        // The host reads the name to advise how to give the run this source.
        e.source = String(name);
        throw e;
      }
      return s;
    },
    /** Run a write in a transaction, report what it would change, roll back. */
    propose: (q) => {
      if (!isQuery(q)) throw new TypeError("propose: pass sql`...`");
      return send({
        kind: "propose",
        source: q.__source,
        parts: q.__parts,
      }).then((r) => r.change);
    },
    /** Commit a proposed change. Needs a run in apply mode that holds the change's approved token. */
    apply: (change) => {
      if (!change || typeof change.token !== "string")
        throw new TypeError("apply: pass the change that propose returned");
      return send({
        kind: "apply",
        source: change.source,
        token: change.token,
      }).then((r) => r.applied);
    },
    parallel: (thunks) => Promise.all(Array.from(thunks, (t) => settle(t))),
    pipeline: (items, ...stages) =>
      Promise.all(
        Array.from(items, (item, i) =>
          settle(async () => {
            let prev = item;
            for (const s of stages) prev = await s(prev, item, i);
            return prev;
          }),
        ),
      ),
    phase: (title) => {
      phaseNow = String(title);
      hostSync("phase", phaseNow);
    },
    log: (m) => {
      hostSync("log", String(m));
    },
    budget: strictApi(
      Object.freeze({
        statements: meter("statements"),
        rows: meter("rows"),
        seconds: secondsMeter,
      }),
      "budget",
    ),
    /** The run's arguments, the same value the default function receives. A saved script reads them here. */
    args: info.args === undefined ? {} : info.args,
    save: (name, rows) => {
      if (!Array.isArray(rows))
        throw new TypeError("save: pass an array of rows");
      return host("save", stringify({ name: String(name), rows })).then(
        (json) => {
          const r = parse(json);
          if (r.error) throw new StopError(r.error);
          return r;
        },
      );
    },
  };
  for (const [k, v] of Object.entries(globals))
    Object.defineProperty(globalThis, k, {
      value: v,
      enumerable: false,
      writable: false,
      configurable: false,
    });

  Date.now = banned("Date.now()");
  Math.random = banned("Math.random()");
  const RealDate = Date;
  const SafeDate = new Proxy(RealDate, {
    construct(t, a) {
      if (!a.length) banned("new Date()")();
      return new t(...a);
    },
    apply: banned("Date()"),
  });
  // Every date reaches its constructor through the prototype, so point that at the proxy too: otherwise
  // `new Date(0).constructor` hands back the real Date, and with it the clock.
  Object.defineProperty(RealDate.prototype, "constructor", {
    value: SafeDate,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  globalThis.Date = SafeDate;
})();
