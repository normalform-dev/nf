// The conformance kit: a suite of cases that any adapter runs against a database seeded with the shop
// (examples/seed.mjs), given only a way to connect. Each case belongs to a level of the contract and names the
// card field or adapter function it tests, so that a failure says what to fix. A case above the level under
// test is skipped and does not count. Most cases call the adapter directly; the runtime cases go through run(),
// as a script would, because the guard, propose and apply and the ledger live in the bridge.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import type {
  Adapter,
  CatalogColumn,
  CatalogKey,
  DialectCard,
  ExecuteResult,
} from "../../spec/adapter.js";
import { UsageError } from "../runtime/errors.js";
import {
  CONTRACT_MAJOR,
  type Envelope,
  type RunOptions,
  run,
} from "../runtime/run.js";
import * as O from "./oracle.js";

export type Level = 1 | 2 | 3;

export interface ConformanceOptions {
  /** Sign on and return a new adapter. The suite calls it once for its own calls, and once more for each run(). */
  connect(): Promise<Adapter>;
  /** Load the shop's rows before the cases run. Leave it out when the database is already seeded. */
  seed?(): Promise<void>;
  /** The highest level to test. Default: the level the card states. */
  level?: Level;
  /** Passed to run() as the source's allowWritableReader: allow a reading identity that holds a write privilege. */
  allowWritableReader?: boolean;
  /** Passed to run() as the source's allowUnsafeIdentity: allow a Db2 for i profile with special authorities. */
  allowUnsafeIdentity?: boolean;
}

export interface CaseResult {
  id: string;
  level: Level;
  title: string;
  /** The card field or adapter function the case tests: what to fix when it fails. */
  behind: string;
  status: "pass" | "fail" | "skipped";
  /** Why the case failed or was skipped, or a remark on a pass. */
  message?: string;
  elapsed_ms?: number;
}

export interface ConformanceReport {
  engine: string;
  version: string;
  contract: string;
  /** The level the card states. */
  declared: Level;
  /** The highest level tested: the option level, or the declared level. Its cases may still be skipped. */
  tested: Level;
  /** The highest level at which every case that ran passed, together with every level below it. 0 when a level 1 case failed. */
  reached: 0 | Level;
  /** True when the adapter reached the level its card states. */
  ok: boolean;
  counts: { pass: number; fail: number; skipped: number };
  cases: CaseResult[];
  ran_at: string;
  elapsed_ms: number;
}

/**
 * A statement that runs for hours on the shop: a count over three tables joined with no condition the
 * optimizer can use. The deadline and cancel cases need one, and describe and explain must answer it without
 * running it. It is plain SQL, so that every engine accepts it.
 */
export const SLOW_STATEMENT =
  "SELECT COUNT(*) AS n FROM order_lines a, order_lines b, orders c WHERE a.amount + b.amount + c.id < 0";
/** How long a case may take before it fails, so that an adapter that hangs fails a case, not the suite. */
const CASE_TIMEOUT_MS = 60_000;
/** How long describe, explain or a cancelled statement may take to answer, when nothing should run. */
const QUICK_MS = 10_000;
const META = `export const meta = { name: "conformance", description: "a case of the conformance suite" };\n`;

class CaseFailure extends Error {}
const fail = (message: string): never => {
  throw new CaseFailure(message);
};
const check = (ok: unknown, message: string) => {
  if (!ok) fail(message);
};
const show = (v: unknown) => JSON.stringify(v);
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
/** A row's value by column name, whatever case the engine gave the name. */
const val = (row: Record<string, unknown> | undefined, name: string) => {
  if (!row) return undefined;
  const key = Object.keys(row).find(
    (k) => k.toLowerCase() === name.toLowerCase(),
  );
  return key === undefined ? undefined : row[key];
};
/** The error a promise rejects with, or a failure when it resolves. */
const rejection = async (p: Promise<unknown>, what: string) => {
  try {
    await p;
  } catch (e) {
    return e as { code?: unknown; message?: unknown; position?: unknown };
  }
  return fail(`${what} succeeded, and it should have failed`);
};
/** Settle within ms, or fail. */
const within = async <T>(
  p: Promise<T>,
  ms: number,
  what: string,
): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>(
        (_, no) =>
          (timer = setTimeout(
            () => no(new CaseFailure(`${what} did not answer within ${ms} ms`)),
            ms,
          )),
      ),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

interface Ctx {
  adapter: Adapter;
  card: DialectCard;
  opts: ConformanceOptions;
  /** A parameter marker in the card's style. */
  p(n: number): string;
  /** A table name as the engine stores an unquoted one. */
  table(name: string): string;
  q(text: string, params?: unknown[], maxRows?: number): Promise<ExecuteResult>;
  /** Run a script through run(), on one source that connects through the suite's connect. */
  run(
    script: string,
    extra?: Partial<RunOptions>,
  ): Promise<{ exit: number; envelope: Envelope }>;
  /**
   * Run a script through run() on the suite's own adapter, which the run does not close. The guard's cases use it:
   * they send nothing, and an adapter that starts a process for each connection would start one per routine.
   */
  runOnSuiteAdapter(
    script: string,
  ): Promise<{ exit: number; envelope: Envelope }>;
  /** Set an order's status on the write path, committed. */
  setStatus(id: number, status: string): Promise<void>;
  status(id: number): Promise<unknown>;
}

interface Case {
  id: string;
  level: Level;
  title: string;
  behind: string;
  /** Why the case does not apply to this adapter, or undefined when it does. */
  skip?(ctx: Ctx): string | undefined;
  /**
   * Throws a CaseFailure, or any error, when the adapter fails it. Returns a remark on a pass, or nothing: a case
   * with no remark has no return statement, so its promise resolves to undefined.
   */
  run(ctx: Ctx): Promise<string | undefined> | Promise<void>;
}

/** The validator of spec/card.schema.json, read the first time a card is checked. */
let cardValidator: ValidateFunction | undefined;
const validateCard = () =>
  (cardValidator ??= new Ajv2020({ strict: false, allErrors: true }).compile(
    JSON.parse(
      readFileSync(
        new URL("../../spec/card.schema.json", import.meta.url),
        "utf8",
      ),
    ) as object,
  ));

/** Expect the call to fail with one of these codes. */
async function refusedWith(p: Promise<unknown>, codes: string[], what: string) {
  const e = await rejection(p, what);
  check(
    codes.includes(String(e.code)),
    `${what} failed with ${show(e.code)} (${String(e.message)}), and the contract's code is ${codes.join(" or ")}`,
  );
  check(
    typeof e.message === "string" && e.message.length > 0,
    `${what} failed with no message`,
  );
}

/** The keys of a catalog row must be exactly these. */
function exactKeys(row: object, keys: string[], what: string) {
  const got = Object.keys(row).sort();
  check(
    show(got) === show([...keys].sort()),
    `${what} has the keys ${show(got)}, and the contract's are ${show([...keys].sort())}`,
  );
}

const REVENUE = `${META}
export default async function (args) {
  const from = \`\${args.year}-01-01\`, to = \`\${args.year + 1}-01-01\`;
  const month = sql.bucket("month", sql.id("o", "order_date"));
  const revenue = sql.decimal(sql\`SUM(l.amount)\`, 2);
  const byMonth = await sql\`
    SELECT r.name AS region, \${month} AS month, COUNT(DISTINCT o.id) AS orders, \${revenue} AS revenue
    FROM order_lines l
    JOIN orders o ON o.id = l.order_id
    JOIN customers c ON c.id = o.customer_id
    JOIN regions r ON r.id = c.region_id
    WHERE o.order_date >= \${from} AND o.order_date < \${to}
    GROUP BY r.name, \${month} ORDER BY 1, 2\`;
  const cents = {};
  for (const r of byMonth) cents[r.region] = (cents[r.region] ?? 0) + Math.round(Number(r.revenue) * 100);
  return {
    byRegion: Object.fromEntries(Object.entries(cents).map(([k, v]) => [k, (v / 100).toFixed(2)])),
    months: byMonth.length,
    first: { region: byMonth[0].region, month: byMonth[0].month, orders: byMonth[0].orders, revenue: byMonth[0].revenue },
  };
}
`;

/** Wait until a promise settles, or until ms pass. True when it settled. */
const settles = (p: Promise<unknown>, ms: number) =>
  Promise.race([
    p.then(
      () => true,
      () => true,
    ),
    sleep(ms).then(() => false),
  ]);

const CASES: Case[] = [
  // ------------------------------------------------------------------ level 1: query
  {
    id: "card.schema",
    level: 1,
    title: "The card is valid against spec/card.schema.json",
    behind: "card",
    async run({ card }) {
      const validate = validateCard();
      if (!validate(card))
        fail(
          `the card does not match spec/card.schema.json: ${(validate.errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message}`).join("; ")}`,
        );
    },
  },
  {
    id: "card.contract",
    level: 1,
    title: `The card states contract ${CONTRACT_MAJOR}.x, and the envelope records it`,
    behind: "card.contract",
    async run({ card, run }) {
      const m = /^(\d+)\.(\d+)$/.exec(String(card.contract));
      check(
        m && Number(m[1]) === CONTRACT_MAJOR,
        `the card states contract ${show(card.contract)}, and nf supports ${CONTRACT_MAJOR}.x`,
      );
      const { exit, envelope } = await run(
        `${META}export default async () => 1`,
      );
      check(
        exit === 0,
        `run() refused the source: ${envelope.error?.code} ${envelope.error?.message}`,
      );
      check(
        envelope.sources[0]?.contract === card.contract,
        `the envelope records contract ${show(envelope.sources[0]?.contract)}`,
      );
    },
  },
  {
    id: "execute.parameters",
    level: 1,
    title: "execute binds parameters in the card's style",
    behind: "execute, card.parameters.style",
    async run({ q, p }) {
      const counted = await q(
        `SELECT COUNT(*) AS n FROM orders WHERE status = ${p(1)} AND order_date >= ${p(2)} AND order_date < ${p(3)}`,
        ["open", "2025-01-01", "2026-01-01"],
      );
      check(
        Number(val(counted.rows[0], "n")) === O.OPEN_ORDERS_2025,
        `open orders of 2025: ${show(counted.rows)}, and the oracle has ${O.OPEN_ORDERS_2025}`,
      );
      const named = await q(`SELECT name FROM customers WHERE id = ${p(1)}`, [
        O.CUSTOMER_42.id,
      ]);
      check(
        val(named.rows[0], "name") === O.CUSTOMER_42.name,
        `customer 42: ${show(named.rows)}, and the oracle has ${show(O.CUSTOMER_42.name)}`,
      );
    },
  },
  {
    id: "execute.maxRows",
    level: 1,
    title:
      "execute returns at most maxRows rows, and truncated says when more were there",
    behind: "execute (maxRows)",
    async run({ q }) {
      const cut = await q("SELECT id FROM orders ORDER BY id", [], 10);
      check(
        cut.rows.length === 10,
        `maxRows 10 returned ${cut.rows.length} rows`,
      );
      check(
        cut.truncated === true,
        "maxRows 10 of 20000 rows did not set truncated",
      );
      check(
        show(cut.rows.map((r) => Number(val(r, "id")))) ===
          show([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
        `the first 10 ids are ${show(cut.rows)}`,
      );
      const whole = await q("SELECT id FROM regions ORDER BY id", [], 5);
      check(
        whole.rows.length === 5 && whole.truncated === false,
        `maxRows 5 of 5 rows returned ${whole.rows.length} rows with truncated ${whole.truncated}`,
      );
      const over = await q("SELECT id FROM regions ORDER BY id", [], 4);
      check(
        over.rows.length === 4 && over.truncated === true,
        `maxRows 4 of 5 rows returned ${over.rows.length} rows with truncated ${over.truncated}`,
      );
    },
  },
  {
    id: "execute.deadline",
    level: 1,
    title: "execute stops a statement at its deadline with TIMEOUT",
    behind: "execute (timeoutMs)",
    async run({ adapter }) {
      const t0 = performance.now();
      const p = adapter.execute(SLOW_STATEMENT, [], {
        maxRows: 1,
        timeoutMs: 500,
        callId: "conformance-deadline",
      });
      try {
        const e = await within(
          rejection(p, "a statement past its deadline"),
          QUICK_MS,
          "a statement with a 500 ms deadline",
        );
        check(
          e.code === "TIMEOUT",
          `a statement past its deadline failed with ${show(e.code)} (${String(e.message)})`,
        );
      } finally {
        await adapter.cancel("conformance-deadline").catch(() => {});
      }
      return `stopped after ${Math.round(performance.now() - t0)} ms`;
    },
  },
  {
    id: "errors.common",
    level: 1,
    title: "execute reports UNKNOWN_COLUMN, UNKNOWN_TABLE and SYNTAX",
    behind: "execute (error codes)",
    async run({ q }) {
      await refusedWith(
        q("SELECT nf_no_such_column FROM orders"),
        ["UNKNOWN_COLUMN"],
        "a statement naming a column that does not exist",
      );
      await refusedWith(
        q("SELECT id FROM nf_no_such_table"),
        ["UNKNOWN_TABLE"],
        "a statement naming a table that does not exist",
      );
      await refusedWith(
        q("SELEC id FROM orders"),
        ["SYNTAX"],
        "a statement with a syntax error",
      );
    },
  },
  {
    id: "wire.forms",
    level: 1,
    title:
      "Integers arrive as numbers, decimals as strings with their scale, dates as YYYY-MM-DD",
    behind: "execute (wire forms)",
    async run({ q, p }) {
      const line = await q(
        `SELECT id, quantity, amount FROM order_lines WHERE id = ${p(1)}`,
        [O.ORDER_LINE_1.id],
      );
      const r = line.rows[0];
      check(
        val(r, "id") === O.ORDER_LINE_1.id &&
          val(r, "quantity") === O.ORDER_LINE_1.quantity,
        `integers: ${show(r)}; the contract sends an integer as a number`,
      );
      check(
        val(r, "amount") === O.ORDER_LINE_1.amount,
        `a DECIMAL(12,2) arrived as ${show(val(r, "amount"))}; the contract sends ${show(O.ORDER_LINE_1.amount)}`,
      );
      const amount = line.columns.find(
        (c) => c.name.toLowerCase() === "amount",
      );
      check(
        amount?.type === "decimal" && amount.scale === 2,
        `the column amount is ${show(amount)}; the contract gives type decimal and scale 2`,
      );
      check(
        line.columns.find((c) => c.name.toLowerCase() === "id")?.type ===
          "integer",
        `the column id is ${show(line.columns[0])}; the contract gives type integer`,
      );
      const order = await q(
        `SELECT order_date FROM orders WHERE id = ${p(1)}`,
        [O.ORDER_1.id],
      );
      check(
        val(order.rows[0], "order_date") === O.ORDER_1.order_date,
        `a DATE arrived as ${show(val(order.rows[0], "order_date"))}; the contract sends ${show(O.ORDER_1.order_date)}`,
      );
      check(
        order.columns[0]?.type === "date",
        `the column order_date is ${show(order.columns[0])}; the contract gives type date`,
      );
    },
  },
  {
    id: "fragments",
    level: 1,
    title: "sql.decimal and sql.bucket render SQL that the engine runs",
    behind: "fragments.decimal, fragments.bucket",
    async run({ adapter, q, p }) {
      const f = adapter.fragments;
      const r = await q(
        `SELECT ${f.decimal("amount", 2)} AS amount, ${f.bucket("month", "o.order_date")} AS m, ${f.bucket("year", "o.order_date")} AS y, ${f.bucket("day", "o.order_date")} AS d
        FROM order_lines l JOIN orders o ON o.id = ${p(1)} WHERE l.id = ${p(2)}`,
        [O.ORDER_1.id, O.ORDER_LINE_1.id],
      );
      const row = r.rows[0];
      check(
        val(row, "amount") === O.ORDER_LINE_1.amount,
        `fragments.decimal gave ${show(val(row, "amount"))}, and the oracle has ${show(O.ORDER_LINE_1.amount)}`,
      );
      const d = O.ORDER_1.order_date;
      check(
        val(row, "y") === d.slice(0, 4) &&
          val(row, "m") === d.slice(0, 7) &&
          val(row, "d") === d,
        `fragments.bucket of ${d} gave year ${show(val(row, "y"))}, month ${show(val(row, "m"))}, day ${show(val(row, "d"))}`,
      );
    },
  },
  {
    id: "catalog.schemas",
    level: 1,
    title:
      "catalog.schemas returns rows of the contract's shape, one of them the default",
    behind: "catalog.schemas",
    async run({ adapter }) {
      const rows = await adapter.catalog.schemas();
      check(
        Array.isArray(rows) && rows.length > 0,
        `catalog.schemas returned ${show(rows)}`,
      );
      for (const r of rows) {
        exactKeys(r, ["schema", "default"], "a row of catalog.schemas");
        check(
          typeof r.schema === "string" && typeof r.default === "boolean",
          `a row of catalog.schemas is ${show(r)}`,
        );
      }
      check(
        rows.some((r) => r.default),
        "no schema of catalog.schemas is the default",
      );
    },
  },
  {
    id: "catalog.tables",
    level: 1,
    title:
      "catalog.tables lists the shop's four tables in the contract's shape",
    behind: "catalog.tables",
    async run({ adapter }) {
      const rows = await adapter.catalog.tables();
      for (const r of rows) {
        exactKeys(
          r,
          ["schema", "name", "kind", "rows"],
          "a row of catalog.tables",
        );
        check(
          typeof r.schema === "string" &&
            typeof r.name === "string" &&
            (r.kind === "table" || r.kind === "view") &&
            (r.rows === null || typeof r.rows === "number"),
          `a row of catalog.tables is ${show(r)}`,
        );
      }
      for (const name of Object.keys(O.COUNTS))
        check(
          rows.some((r) => r.name.toLowerCase() === name && r.kind === "table"),
          `catalog.tables does not list the table ${name}`,
        );
    },
  },
  {
    id: "catalog.columns",
    level: 1,
    title:
      "catalog.columns gives every key of every column, with portable types",
    behind: "catalog.columns",
    async run({ adapter, table }) {
      const rows = await adapter.catalog.columns(table("order_lines"));
      const keys = [
        "schema",
        "table",
        "name",
        "position",
        "type",
        "nativeType",
        "scale",
        "nullable",
        "default",
        "primaryKey",
      ];
      for (const r of rows) exactKeys(r, keys, "a row of catalog.columns");
      check(
        show(rows.map((r) => r.name.toLowerCase())) ===
          show(["id", "order_id", "sku", "quantity", "amount"]),
        `catalog.columns(order_lines) gave the columns ${show(rows.map((r) => r.name))}`,
      );
      check(
        show(rows.map((r) => r.position)) === show([1, 2, 3, 4, 5]),
        `catalog.columns(order_lines) gave the positions ${show(rows.map((r) => r.position))}`,
      );
      const by = (n: string) =>
        rows.find((r) => r.name.toLowerCase() === n) as CatalogColumn;
      const expect: [string, string, number | null][] = [
        ["id", "integer", null],
        ["order_id", "integer", null],
        ["sku", "text", null],
        ["quantity", "integer", null],
        ["amount", "decimal", 2],
      ];
      for (const [n, type, scale] of expect)
        check(
          by(n).type === type && by(n).scale === scale,
          `the column ${n} is ${show(by(n))}; the contract gives type ${type} and scale ${scale}`,
        );
      check(
        by("id").primaryKey === true &&
          rows.filter((r) => r.primaryKey).length === 1,
        `the primary key of order_lines is ${show(rows.filter((r) => r.primaryKey).map((r) => r.name))}, and it is id`,
      );
      for (const n of ["order_id", "sku", "quantity", "amount"])
        check(
          by(n).nullable === false,
          `the NOT NULL column ${n} has nullable ${show(by(n).nullable)}`,
        );
      for (const r of rows)
        check(
          typeof r.nativeType === "string" &&
            (r.default === null || typeof r.default === "string"),
          `the column ${r.name} has nativeType ${show(r.nativeType)} and default ${show(r.default)}`,
        );
    },
  },
  {
    id: "catalog.keys",
    level: 1,
    title:
      "catalog.keys gives the primary and foreign keys in the contract's shape",
    behind: "catalog.keys",
    async run({ adapter, table }) {
      const rows = await adapter.catalog.keys(table("order_lines"));
      for (const r of rows)
        exactKeys(
          r,
          ["schema", "table", "kind", "name", "columns", "references"],
          "a row of catalog.keys",
        );
      const cols = (k: CatalogKey | undefined) =>
        show((k?.columns ?? []).map((c) => c.toLowerCase()));
      const primary = rows.find((r) => r.kind === "primary");
      check(
        primary &&
          cols(primary) === show(["id"]) &&
          primary.references === null,
        `the primary key of order_lines is ${show(primary)}`,
      );
      const foreign = rows.find((r) => r.kind === "foreign");
      check(
        foreign &&
          cols(foreign) === show(["order_id"]) &&
          foreign.references?.table.toLowerCase() === "orders" &&
          show(foreign.references.columns.map((c) => c.toLowerCase())) ===
            show(["id"]),
        `the foreign key of order_lines is ${show(foreign)}, and it is order_id referencing orders(id)`,
      );
    },
  },
  {
    id: "run.revenue",
    level: 1,
    title: "The revenue script returns the oracle's figures through run()",
    behind: "execute, fragments (through run())",
    async run({ run }) {
      const { exit, envelope } = await run(REVENUE, { args: { year: 2025 } });
      check(
        exit === 0,
        `the revenue script failed: ${envelope.error?.code} ${envelope.error?.message}`,
      );
      const result = envelope.result as {
        byRegion: Record<string, string>;
        months: number;
        first: unknown;
      };
      check(
        result.byRegion.Central === "1463915.10",
        `Central's 2025 revenue is ${show(result.byRegion.Central)}, and the oracle has "1463915.10"`,
      );
      check(
        show(result.byRegion) === show(O.REVENUE_2025),
        `the 2025 revenue by region is ${show(result.byRegion)}, and the oracle has ${show(O.REVENUE_2025)}`,
      );
      check(
        result.months === O.REGION_MONTHS_2025,
        `the script found ${result.months} region-months in 2025, and the oracle has ${O.REGION_MONTHS_2025}`,
      );
      check(
        show(result.first) === show(O.FIRST_MONTH_2025),
        `the first region-month is ${show(result.first)}, and the oracle has ${show(O.FIRST_MONTH_2025)}`,
      );
    },
  },
  {
    id: "guard.routines",
    level: 1,
    title:
      "The bridge refuses each routine on guard.sideEffectRoutines in observe mode, before sending it",
    behind: "card.guard.sideEffectRoutines",
    skip: ({ card }) =>
      card.guard?.sideEffectRoutines?.length
        ? undefined
        : "the card lists no routines with side effects",
    async run({ card, runOnSuiteAdapter }) {
      for (const name of card.guard.sideEffectRoutines) {
        const { exit, envelope } = await runOnSuiteAdapter(
          `${META}export default async () => sql\`SELECT ${name}(1) AS x\``,
        );
        const expected = `${name} is on the source's list of routines with side effects, which observe mode refuses`;
        check(
          exit === 4 &&
            envelope.error?.code === "READ_ONLY" &&
            envelope.error.message === expected,
          `SELECT ${name}(1) ended with exit ${exit} and ${show(envelope.error)}`,
        );
        check(
          envelope.budget.statements.spent === 0,
          `SELECT ${name}(1) was sent to the source`,
        );
      }
      return `${card.guard.sideEffectRoutines.length} routines refused`;
    },
  },
  {
    id: "guard.sessionStatements",
    level: 1,
    title:
      "The bridge refuses each statement on guard.sessionStatements in observe mode, before sending it",
    behind: "card.guard.sessionStatements",
    skip: ({ card }) =>
      card.guard?.sessionStatements?.length
        ? undefined
        : "the card lists no session statements",
    async run({ card, runOnSuiteAdapter }) {
      for (const keywords of card.guard.sessionStatements) {
        const { exit, envelope } = await runOnSuiteAdapter(
          `${META}export default async () => sql\`${keywords} nf_conformance\``,
        );
        check(
          exit === 4 && envelope.error?.code === "READ_ONLY",
          `${keywords} ended with exit ${exit} and ${show(envelope.error)}`,
        );
        check(
          envelope.budget.statements.spent === 0,
          `${keywords} was sent to the source`,
        );
      }
    },
  },

  // ------------------------------------------------------------------ level 2: check
  {
    id: "describe.columns",
    level: 2,
    title: "describe gives a statement's columns and types",
    behind: "describe, card.features.describe",
    async run({ adapter, card }) {
      check(
        card.features.describe === true,
        "the card states features.describe false, and level 2 needs describe",
      );
      const cols = await adapter.describe("SELECT id, amount FROM order_lines");
      check(
        show(cols.map((c) => c.name.toLowerCase())) === show(["id", "amount"]),
        `describe gave the columns ${show(cols)}`,
      );
      check(
        cols[0]?.type === "integer" && cols[1]?.type === "decimal",
        `describe typed id and amount as ${show(cols.map((c) => c.type))}; the contract gives integer and decimal`,
      );
      await refusedWith(
        adapter.describe("SELECT id FROM nf_no_such_table"),
        ["UNKNOWN_TABLE"],
        "describe of a table that does not exist",
      );
    },
  },
  {
    id: "describe.noRun",
    level: 2,
    title:
      "describe runs nothing: it answers a long statement at once and leaves a write undone",
    behind: "describe",
    async run({ adapter, status }) {
      const cols = await within(
        adapter.describe(SLOW_STATEMENT),
        QUICK_MS,
        "describe of a statement that would run for hours",
      );
      check(
        cols.length === 1 && cols[0]!.name.toLowerCase() === "n",
        `describe of a count gave ${show(cols)}`,
      );
      const before = await status(O.CHANGE_ORDER.id);
      await adapter
        .describe(
          `UPDATE orders SET status = 'nf_describe' WHERE id = ${O.CHANGE_ORDER.id}`,
        )
        .catch(() => {});
      const after = await status(O.CHANGE_ORDER.id);
      check(
        after === before,
        `describe of an UPDATE changed the row: its status went from ${show(before)} to ${show(after)}`,
      );
    },
  },
  {
    id: "explain",
    level: 2,
    title:
      "explain gives a plan and, when the card says so, an estimate, without running",
    behind: "explain, card.features.rowEstimate",
    async run({ adapter, card }) {
      const e = await within(
        adapter.explain(SLOW_STATEMENT, []),
        QUICK_MS,
        "explain of a statement that would run for hours",
      );
      check(
        typeof e.plan === "string",
        `explain gave the plan ${show(e.plan)}`,
      );
      check(
        e.estimatedRows === null ||
          (typeof e.estimatedRows === "number" && e.estimatedRows >= 0),
        `explain gave the estimate ${show(e.estimatedRows)}`,
      );
      if (card.features.rowEstimate)
        check(
          typeof e.estimatedRows === "number",
          "the card states features.rowEstimate, and explain gave no estimate",
        );
    },
  },
  {
    id: "readOnly.writes",
    level: 2,
    title:
      "The engine refuses plain writes on the read path with READ_ONLY, and the data stays",
    behind: "execute, card.features.readOnly",
    async run({ q, p, status, card }) {
      check(
        card.features?.readOnly !== "identity",
        'the card states features.readOnly "identity", so only the account refuses a write, and level 2 needs the engine to refuse it through the connection or the transaction',
      );
      const writes = [
        `UPDATE orders SET status = 'nf_write' WHERE id = ${O.CHANGE_ORDER.id}`,
        `DELETE FROM order_lines WHERE id = ${O.ORDER_LINE_1.id}`,
        "INSERT INTO regions (id, name) VALUES (99, 'nf_write')",
        "CREATE TABLE nf_conformance_write (x INTEGER)",
      ];
      for (const w of writes) {
        // DENIED shows only that the account lacks the privilege, which is level 1's floor, not that the engine refuses.
        const e = await rejection(q(w), w);
        check(
          e.code !== "DENIED",
          `${w} failed with DENIED (${String(e.message)}), which shows only that the account lacks the privilege. To prove that the engine refuses the write, test with a reading account that may write, and set allowWritableReader: true on the source`,
        );
        check(
          e.code === "READ_ONLY",
          `${w} failed with ${show(e.code)} (${String(e.message)}), and the contract's code is READ_ONLY`,
        );
        check(
          typeof e.message === "string" && e.message.length > 0,
          `${w} failed with no message`,
        );
      }
      check(
        Number(
          val((await q("SELECT COUNT(*) AS n FROM regions")).rows[0], "n"),
        ) === O.COUNTS.regions,
        "regions no longer has 5 rows",
      );
      check(
        Number(
          val(
            (
              await q(
                `SELECT COUNT(*) AS n FROM order_lines WHERE id = ${p(1)}`,
                [O.ORDER_LINE_1.id],
              )
            ).rows[0],
            "n",
          ),
        ) === 1,
        "order line 1 is gone",
      );
      check(
        (await status(O.CHANGE_ORDER.id)) !== "nf_write",
        "the UPDATE changed the row",
      );
    },
  },
  {
    id: "cancel.byCall",
    level: 2,
    title:
      "cancel(callId) stops that statement only, and cancel of an id not running is ignored",
    behind: "cancel(callId)",
    async run({ adapter, card }) {
      const opts = (callId: string) => ({
        maxRows: 1,
        timeoutMs: CASE_TIMEOUT_MS,
        callId,
      });
      // Two statements that would run for hours, started at once. An adapter that runs one statement at a time
      // queues the second, or refuses it, and the case then tests cancel on the first alone.
      const first = rejection(
        adapter.execute(SLOW_STATEMENT, [], opts("conformance-first")),
        "a cancelled statement",
      );
      const second = rejection(
        adapter.execute(SLOW_STATEMENT, [], opts("conformance-second")),
        "a cancelled statement",
      );
      // A check below may fail before both are awaited; their outcome is then of no interest.
      first.catch(() => {});
      second.catch(() => {});
      try {
        await sleep(300);
        await adapter.cancel("conformance-not-running");
        check(
          !(await settles(first, 300)),
          "cancel of an id that is not running stopped a statement",
        );
        let refused: { code?: unknown; message?: unknown } | undefined;
        if (await settles(second, 0)) {
          refused = await second;
          check(
            card.features?.concurrentStatements !== true,
            `the card states features.concurrentStatements, and a second statement started at once failed with ${show(refused.code)} (${String(refused.message)}) before any cancel`,
          );
        }
        // A call id is ignored until its statement is running, so the cancel is repeated until it lands.
        let stopped = false;
        for (
          const t0 = performance.now();
          !stopped && performance.now() - t0 < QUICK_MS;
        ) {
          await adapter.cancel("conformance-first");
          stopped = await settles(first, 250);
        }
        check(
          stopped,
          `cancel("conformance-first") did not stop its statement within ${QUICK_MS} ms`,
        );
        const e = await first;
        check(
          e.code === "TIMEOUT",
          `the cancelled statement failed with ${show(e.code)} (${String(e.message)})`,
        );
        if (refused)
          return `the adapter refused a second statement while one ran, with ${show(refused.code)}, so cancel was tested on one statement`;
        check(
          !(await settles(second, 500)),
          "cancel of one call id also stopped the other statement",
        );
        let stoppedToo = false;
        for (
          const t0 = performance.now();
          !stoppedToo && performance.now() - t0 < QUICK_MS;
        ) {
          await adapter.cancel("conformance-second");
          stoppedToo = await settles(second, 250);
        }
        check(
          stoppedToo,
          `cancel("conformance-second") did not stop its statement within ${QUICK_MS} ms`,
        );
      } finally {
        await adapter.cancel().catch(() => {});
      }
    },
  },
  {
    id: "errors.position",
    level: 2,
    title: "An error's position counts Unicode code points",
    behind: "AdapterError.position",
    async run({ q }) {
      // A closing parenthesis that opens nothing is a syntax error on every engine. A trailing comma before FROM is
      // not, because DuckDB accepts it, and neither is a second FROM, because Db2 for i reads FROM FROM order_lines as
      // a table named FROM with the correlation name order_lines.
      const text = "SELECT '😀😀' AS a FROM order_lines )";
      const at = text.lastIndexOf(")");
      const e = await rejection(q(text), "a statement with a syntax error");
      check(
        e.code === "SYNTAX",
        `the statement failed with ${show(e.code)} (${String(e.message)})`,
      );
      if (e.position === undefined)
        return "the adapter gave no position, which the contract allows";
      const expected = [...text.slice(0, at)].length + 1;
      check(
        e.position === expected,
        `the error's position is ${show(e.position)}; the stray ) is at code point ${expected} (UTF-16 offset ${at + 1})`,
      );
    },
  },

  // ------------------------------------------------------------------ level 3: change
  {
    id: "transaction.rollback",
    level: 3,
    title:
      "transaction with commit false sees its own write and leaves nothing",
    behind: "transaction (commit: false)",
    async run({ adapter, p, status }) {
      check(
        typeof adapter.transaction === "function",
        "the adapter has no transaction(), and level 3 needs one",
      );
      const id = O.CHANGE_ORDER.id;
      const seen = await adapter.transaction!(
        async (tx) => {
          await tx.execute(
            `UPDATE orders SET status = ${p(1)} WHERE id = ${p(2)}`,
            ["nf_rollback", id],
          );
          return val(
            (
              await tx.execute(`SELECT status FROM orders WHERE id = ${p(1)}`, [
                id,
              ])
            ).rows[0],
            "status",
          );
        },
        { commit: false, timeoutMs: QUICK_MS },
      );
      check(
        seen === "nf_rollback",
        `inside the transaction the row's status is ${show(seen)}`,
      );
      check(
        (await status(id)) === O.CHANGE_ORDER.status,
        `after the rollback the row's status is ${show(await status(id))}`,
      );
    },
  },
  {
    id: "transaction.commit",
    level: 3,
    title: "transaction with commit true keeps its write",
    behind: "transaction (commit: true)",
    async run({ adapter, setStatus, status }) {
      check(
        typeof adapter.transaction === "function",
        "the adapter has no transaction(), and level 3 needs one",
      );
      const id = O.CHANGE_ORDER.id;
      try {
        await setStatus(id, "nf_commit");
        check(
          (await status(id)) === "nf_commit",
          `after the commit the row's status is ${show(await status(id))}`,
        );
      } finally {
        await setStatus(id, O.CHANGE_ORDER.status);
      }
    },
  },
  {
    id: "run.proposeApply",
    level: 3,
    title:
      "propose touches nothing, apply needs the approved token, and the token is bound to the rows",
    behind: "transaction, card.features.returning (through run())",
    async run({ run, status, setStatus }) {
      const { id } = O.CHANGE_ORDER;
      const write = `sql\`UPDATE orders SET status = \${"nf_apply"} WHERE id = \${${id}}\``;
      try {
        const proposed = await run(
          `${META}export default async () => { const c = await propose(${write}); return { token: c.token, affected: c.affected }; }`,
          { mode: "propose" },
        );
        check(
          proposed.exit === 0,
          `propose failed: ${show(proposed.envelope.error)}`,
        );
        const { token, affected } = proposed.envelope.result as {
          token: string;
          affected: number;
        };
        check(
          affected === 1,
          `propose reported ${affected} rows, and the UPDATE touches 1`,
        );
        check(
          (await status(id)) === O.CHANGE_ORDER.status,
          "propose changed the row",
        );

        const applyScript = `${META}export default async () => apply(await propose(${write}))`;
        const unapproved = await run(applyScript, { mode: "apply" });
        check(
          unapproved.exit === 7 &&
            unapproved.envelope.error?.code === "APPROVAL_REQUIRED",
          `apply without the token approved ended with exit ${unapproved.exit} and ${show(unapproved.envelope.error)}`,
        );
        check(
          (await status(id)) === O.CHANGE_ORDER.status,
          "apply without its token approved changed the row",
        );

        const applied = await run(applyScript, {
          mode: "apply",
          approve: [token],
        });
        check(
          applied.exit === 0,
          `apply with the token approved failed: ${show(applied.envelope.error)}`,
        );
        check(
          (await status(id)) === "nf_apply",
          `after apply the row's status is ${show(await status(id))}`,
        );

        // The row has changed, so the same statement now has another token, which is not approved.
        const again = await run(applyScript, {
          mode: "apply",
          approve: [token],
        });
        check(
          again.exit === 7 &&
            again.envelope.error?.code === "APPROVAL_REQUIRED",
          `the same change on changed rows ended with exit ${again.exit} and ${show(again.envelope.error)}`,
        );
        check(
          again.envelope.changes[0]?.token !== token,
          "the change has the same token after its rows changed, so the token is not bound to them",
        );
      } finally {
        await setStatus(id, O.CHANGE_ORDER.status);
      }
    },
  },
  {
    id: "run.ledger",
    level: 3,
    title: "A second run with the same approved token is refused by the ledger",
    behind: "transaction (the ledger of applied tokens, through run())",
    async run({ run, status }) {
      const { id } = O.LEDGER_ORDER;
      // An UPDATE that leaves its row as it was has the same token in every run: only the ledger can refuse it.
      const script = `${META}export default async () => apply(await propose(sql\`UPDATE orders SET status = status WHERE id = \${${id}}\`))`;
      const runsDir = mkdtempSync(join(tmpdir(), "nf-conformance-ledger-"));
      try {
        const proposed = await run(
          `${META}export default async () => (await propose(sql\`UPDATE orders SET status = status WHERE id = \${${id}}\`)).token`,
          { mode: "propose" },
        );
        check(
          proposed.exit === 0,
          `propose failed: ${show(proposed.envelope.error)}`,
        );
        const token = proposed.envelope.result as string;
        const first = await run(script, {
          mode: "apply",
          approve: [token],
          runsDir,
        });
        check(
          first.exit === 0,
          `the first apply failed: ${show(first.envelope.error)}`,
        );
        const second = await run(script, {
          mode: "apply",
          approve: [token],
          runsDir,
        });
        const expected = `change ${token} was already applied in run ${first.envelope.run.id}`;
        check(
          second.exit === 7 && second.envelope.error?.message === expected,
          `the second apply ended with exit ${second.exit} and ${show(second.envelope.error)}`,
        );
        check((await status(id)) === O.LEDGER_ORDER.status, "the row changed");
      } finally {
        rmSync(runsDir, { recursive: true, force: true });
      }
    },
  },
];

/** The statuses the suite's own writes leave on orders 7 and 8 when a run stops half-way or a case fails. */
const MARKERS = new Set([
  "nf_write",
  "nf_describe",
  "nf_rollback",
  "nf_commit",
  "nf_apply",
]);

/**
 * Check, with plain reads, that the database holds the seeded shop before the suite sends anything that could
 * write. The statements carry no parameters, so that an adapter whose binding is broken still answers them, and
 * any error counts as "not the shop". Throws NOT_SEEDED when the database is not the shop, and otherwise returns
 * the orders that hold one of the suite's markers.
 */
async function checkShop(adapter: Adapter) {
  const read = async (text: string) => {
    try {
      return (
        await adapter.execute(text, [], {
          maxRows: 10,
          timeoutMs: CASE_TIMEOUT_MS,
        })
      ).rows;
    } catch (e) {
      const err = e as { code?: unknown; message?: unknown };
      return `an error${err?.code ? ` ${String(err.code)}` : ""}: ${String(err?.message ?? e)}`;
    }
  };
  const problems: string[] = [];
  for (const [table, n] of Object.entries(O.COUNTS)) {
    const rows = await read(`SELECT COUNT(*) AS n FROM ${table}`);
    if (typeof rows === "string" || Number(val(rows[0], "n")) !== n)
      problems.push(
        `${table} has ${typeof rows === "string" ? rows : show(val(rows[0], "n"))} rows, and the shop has ${n}`,
      );
  }
  const customer = await read(
    `SELECT name FROM customers WHERE id = ${O.CUSTOMER_42.id}`,
  );
  if (
    typeof customer === "string" ||
    val(customer[0], "name") !== O.CUSTOMER_42.name
  )
    problems.push(
      `customer ${O.CUSTOMER_42.id} is ${typeof customer === "string" ? customer : show(customer)}, and in the shop it is ${show(O.CUSTOMER_42.name)}`,
    );
  const marked: { id: number; status: string }[] = [];
  for (const o of [O.CHANGE_ORDER, O.LEDGER_ORDER]) {
    const rows = await read(`SELECT status FROM orders WHERE id = ${o.id}`);
    const status =
      typeof rows === "string" ? undefined : val(rows[0], "status");
    if (MARKERS.has(String(status))) marked.push(o);
    else if (status !== o.status)
      problems.push(
        `order ${o.id} has the status ${typeof rows === "string" ? rows : show(status)}, and the shop gives it ${show(o.status)}`,
      );
  }
  if (problems.length)
    throw new UsageError(
      `source ${adapter.name}: the database does not hold the seeded shop, so the conformance suite sent nothing that could write: ${problems.join("; ")}. Run the suite only against a database that holds the shop of examples/seed.mjs and nothing else, and seed it again if an earlier run changed it`,
      "NOT_SEEDED",
    );
  return marked;
}

/** The ids, levels and titles of the suite's cases, in the order they run. */
export const CASE_LIST = CASES.map(({ id, level, title, behind }) => ({
  id,
  level,
  title,
  behind,
}));

const isLevel = (v: unknown): v is Level => v === 1 || v === 2 || v === 3;

/**
 * Run the suite against an adapter, and report the level it reaches. Throws a UsageError with code NOT_SEEDED,
 * having sent only reads, when the database does not hold the seeded shop.
 */
export async function runConformance(
  opts: ConformanceOptions,
): Promise<ConformanceReport> {
  const t0 = performance.now();
  const ranAt = new Date().toISOString();
  await opts.seed?.();
  const adapter = await opts.connect();
  const card = adapter.card;
  const declared = isLevel(card?.level) ? card.level : 1;
  const tested = opts.level ?? declared;
  const fold = card?.identifiers?.unquotedFold;
  const flags = {
    ...(opts.allowWritableReader ? { allowWritableReader: true } : {}),
    ...(opts.allowUnsafeIdentity ? { allowUnsafeIdentity: true } : {}),
  };
  const ctx: Ctx = {
    adapter,
    card,
    opts,
    p: (n) => (card?.parameters?.style === "numbered" ? `$${n}` : "?"),
    table: (name) => (fold === "upper" ? name.toUpperCase() : name),
    q: (text, params = [], maxRows = 1000) =>
      adapter.execute(text, params, { maxRows, timeoutMs: CASE_TIMEOUT_MS }),
    run: (script, extra = {}) =>
      run({
        script,
        sources: {
          [adapter.name || "source"]: { connect: opts.connect, ...flags },
        },
        runsDir: null,
        progress: () => {},
        ...extra,
      }),
    runOnSuiteAdapter: (script) =>
      run({
        script,
        // Every property, getters included, comes from the suite's adapter through the prototype, except close.
        sources: {
          [adapter.name || "source"]: {
            connect: async () =>
              Object.create(adapter, {
                close: { value: async () => {} },
              }) as Adapter,
            ...flags,
          },
        },
        runsDir: null,
        progress: () => {},
      }),
    async setStatus(id, status) {
      await adapter.transaction!(
        (tx) =>
          tx.execute(
            `UPDATE orders SET status = ${ctx.p(1)} WHERE id = ${ctx.p(2)}`,
            [status, id],
          ),
        { commit: true, timeoutMs: QUICK_MS },
      );
    },
    async status(id) {
      return val(
        (await ctx.q(`SELECT status FROM orders WHERE id = ${ctx.p(1)}`, [id]))
          .rows[0],
        "status",
      );
    },
  };

  const cases: CaseResult[] = [];
  try {
    // A run of the suite that stopped half-way may have left one of its markers on an order: reset it to the seed's status.
    const marked = await checkShop(adapter);
    if (tested >= 3 && adapter.transaction)
      for (const o of marked)
        await ctx.setStatus(o.id, o.status).catch(() => {});
    for (const c of CASES) {
      const base = {
        id: c.id,
        level: c.level,
        title: c.title,
        behind: c.behind,
      };
      if (c.level > tested) {
        cases.push({
          ...base,
          status: "skipped",
          message: `level ${c.level} is above the level tested, ${tested}`,
        });
        continue;
      }
      // A level 3 case writes through the writer. Once a level 1 case has failed it cannot count, so it does not run.
      if (
        c.level === 3 &&
        cases.some((r) => r.level === 1 && r.status === "fail")
      ) {
        cases.push({
          ...base,
          status: "skipped",
          message:
            "a level 1 case failed, so the level 3 cases, which write through the writer, did not run",
        });
        continue;
      }
      const why = c.skip?.(ctx);
      if (why) {
        cases.push({ ...base, status: "skipped", message: why });
        continue;
      }
      const started = performance.now();
      try {
        const remark = await within(
          c.run(ctx) as Promise<string | undefined>,
          CASE_TIMEOUT_MS,
          `the case ${c.id}`,
        );
        cases.push({
          ...base,
          status: "pass",
          ...(remark ? { message: remark } : {}),
          elapsed_ms: Math.round(performance.now() - started),
        });
      } catch (e) {
        const err = e as { code?: unknown; message?: unknown };
        const message =
          e instanceof CaseFailure
            ? e.message
            : `unexpected error${err?.code ? ` ${String(err.code)}` : ""}: ${String(err?.message ?? e)}`;
        cases.push({
          ...base,
          status: "fail",
          message,
          elapsed_ms: Math.round(performance.now() - started),
        });
      }
    }
  } finally {
    await adapter.cancel().catch(() => {});
    await adapter.close().catch(() => {});
  }

  let reached: 0 | Level = 0;
  for (const level of [1, 2, 3] as const) {
    if (
      level > tested ||
      cases.some((c) => c.level === level && c.status === "fail")
    )
      break;
    reached = level;
  }
  const count = (s: CaseResult["status"]) =>
    cases.filter((c) => c.status === s).length;
  return {
    engine: String(card?.engine),
    version: String(card?.version),
    contract: String(card?.contract),
    declared,
    tested,
    reached,
    ok: reached >= declared,
    counts: {
      pass: count("pass"),
      fail: count("fail"),
      skipped: count("skipped"),
    },
    cases,
    ran_at: ranAt,
    elapsed_ms: Math.round(performance.now() - t0),
  };
}
