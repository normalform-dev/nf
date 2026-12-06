// Reading MCP Toolbox's tools.yaml: what maps, what is refused with BAD_CONFIG, what is skipped with a warning,
// and a named tool's call through the bridge against the fake adapter. The gate itself, against PostgreSQL and a
// local authorization server, is test/pg/toolbox.test.ts.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { EXIT } from "../../src/runtime/errors.js";
import { run } from "../../src/runtime/run.js";
import {
  authEnvName,
  expandEnv,
  identityFromEnv,
  listTools,
  loadToolbox,
  postgresConfig,
  writeProblem,
} from "../../src/toolbox/index.js";
import { fakeAdapter, opts } from "./fake.js";

const tmp = mkdtempSync(join(tmpdir(), "nf-toolbox-unit-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;
/** Write a tools.yaml and load it. */
const load = (text: string, env: NodeJS.ProcessEnv = {}) => {
  const file = join(tmp, `tools-${++n}.yaml`);
  writeFileSync(file, text);
  return loadToolbox([file], env);
};
/** The message of the BAD_CONFIG error a load throws. */
const refusal = (text: string, env: NodeJS.ProcessEnv = {}) => {
  try {
    load(text, env);
  } catch (e) {
    expect((e as { code?: string }).code).toBe("BAD_CONFIG");
    return (e as Error).message;
  }
  throw new Error("the file loaded");
};

const SOURCE = `kind: source
name: db
type: postgres
host: 127.0.0.1
port: 5432
database: shop
user: reader
password: secret
`;
const tool = (statement: string, extra = "") => `${SOURCE}---
kind: tool
name: t
type: postgres-sql
source: db
description: A tool.
statement: ${JSON.stringify(statement)}
${extra}`;

describe("environment variables", () => {
  const env = { HOST: "db.example", EMPTY: "" };
  it("fills ${NAME} and ${NAME:default} as Toolbox does", () => {
    expect(expandEnv("${HOST}:${PORT:5432}", "f", env)).toBe("db.example:5432");
    // An empty variable counts as unset, and ${NAME:} is optional with an empty default.
    expect(expandEnv("${EMPTY:fallback}|${NOPE:}", "f", env)).toBe("fallback|");
    expect(() => expandEnv("${NOPE}", "f", env)).toThrow(/NOPE is not set/);
    expect(() => expandEnv("${EMPTY}", "f", env)).toThrow(/EMPTY is not set/);
  });

  it("fills them in each value after parsing, so a value cannot add YAML structure", () => {
    const tb = load(SOURCE.replace("password: secret", "password: ${PW}"), {
      PW: "x\nstatement: DROP TABLE t",
    });
    expect(tb.sources.db!.password).toBe("x\nstatement: DROP TABLE t");
  });

  it("ignores a reference in a YAML comment", () => {
    expect(load(`# \${NOT_SET}\n${SOURCE}`).sources.db).toBeDefined();
  });

  it("fills in a name before it checks it, as Toolbox does, and leaves a skipped document alone", () => {
    const tb = load(
      `${tool("SELECT 1").replace("name: db", "name: ${SRC_NAME:db}").replace("name: t", "name: ${TOOL_NAME}")}---
kind: prompt
name: p
description: \${NOT_SET}
`,
      { TOOL_NAME: "count-all" },
    );
    expect(Object.keys(tb.sources)).toEqual(["db"]);
    expect(tb.tools["count-all"]).toMatchObject({
      name: "count-all",
      source: "db",
    });
    // Two names that are the same once filled in are one name defined twice.
    expect(
      refusal(`${SOURCE}---\n${SOURCE.replace("name: db", "name: ${SRC:db}")}`),
    ).toMatch(/source db is defined twice/);
  });
});

describe("what maps", () => {
  it("maps a postgres source to the native adapter's settings", () => {
    const tb = load(
      SOURCE.replace(
        "port: 5432",
        'port: "6543"\nqueryParams:\n  sslmode: require\nconnectTimeout: 3',
      ),
    );
    expect(postgresConfig(tb.sources.db!)).toEqual({
      name: "db",
      host: "127.0.0.1",
      port: 6543,
      database: "shop",
      user: "reader",
      password: "secret",
      url: "postgresql:///?sslmode=require",
      connectTimeoutMs: 3000,
    });
  });

  it("reads parameters, defaults, claims and auth as Toolbox writes them", () => {
    const tb = load(`${tool(
      "SELECT * FROM orders WHERE customer_id = $1 AND status = $2 AND id = ANY($3)",
      `parameters:
  - name: customer
    type: integer
    description: From the token.
    authServices:
      - name: auth
        field: sub
  - name: status
    type: string
    description: A status.
    default: open
  - name: ids
    type: array
    description: Ids.
    required: false
    items:
      name: id
      type: integer
      description: An id.
authRequired: [auth]
`,
    )}---
kind: authService
name: auth
type: google
clientId: abc.apps.googleusercontent.com
`);
    const t = tb.tools.t!;
    expect(t.parameters.map((p) => [p.name, p.type, p.required])).toEqual([
      ["customer", "integer", true],
      ["status", "string", false],
      ["ids", "array", false],
    ]);
    expect(t.parameters[0]!.claims).toEqual([
      { service: "auth", field: "sub" },
    ]);
    expect(t.parameters[2]!.items).toEqual({ type: "integer" });
    expect(tb.authServices.auth).toEqual({
      name: "auth",
      type: "google",
      clientId: "abc.apps.googleusercontent.com",
    });
    const [listed] = listTools(tb);
    expect(listed!.parameters).toEqual({
      type: "object",
      additionalProperties: false,
      required: [],
      properties: {
        status: { type: "string", description: "A status.", default: "open" },
        ids: { type: "array", items: { type: "integer" }, description: "Ids." },
      },
    });
    expect(listed!.authRequired).toEqual(["auth"]);
  });

  it("reads a group as a toolset and skips the kinds nf does not use, with a warning", () => {
    const tb = load(`${tool("SELECT 1")}---
kind: group
name: g
description: A group.
tools: [t]
prompts: [p]
---
kind: prompt
name: p
description: A prompt.
messages:
  - content: hi
`);
    expect(tb.toolsets).toEqual({ g: ["t"] });
    expect(tb.warnings).toHaveLength(2);
    expect(tb.warnings.join("\n")).toMatch(
      /skips its prompts[\s\S]*skipped the prompt "p"/,
    );
  });

  it("names an auth service's environment variable for the MCP server", () => {
    const tb = load(
      `${SOURCE}---\nkind: authService\nname: my-auth\ntype: google\nclientId: x\n`,
    );
    expect(authEnvName("my-auth")).toBe("NF_AUTH_MY_AUTH");
    expect(identityFromEnv(tb, { NF_AUTH_MY_AUTH: "tok" })).toEqual({
      "my-auth": "tok",
    });
    const clash = load(
      `${SOURCE}---\nkind: authService\nname: a-b\ntype: google\nclientId: x\n---\nkind: authService\nname: a_b\ntype: google\nclientId: x\n`,
    );
    expect(() => identityFromEnv(clash, {})).toThrow(
      /both read their token from NF_AUTH_A_B/,
    );
  });
});

describe("what is refused at load with BAD_CONFIG", () => {
  it("refuses a source type nf has no adapter for, naming it", () => {
    expect(refusal(SOURCE.replace("type: postgres", "type: mysql"))).toMatch(
      /type "mysql"/,
    );
  });

  it("refuses a tool type other than postgres-sql, naming it", () => {
    expect(
      refusal(
        tool("SELECT 1").replace(
          "type: postgres-sql",
          "type: postgres-execute-sql",
        ),
      ),
    ).toMatch(/not "postgres-execute-sql"/);
  });

  it("refuses a statement that writes", () => {
    for (const s of [
      "INSERT INTO t VALUES (1)",
      "UPDATE t SET a = 1",
      "DELETE FROM t",
      "TRUNCATE t",
      "DROP TABLE t",
      "WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d",
      "WITH u AS (UPDATE t SET a = 1 RETURNING *) SELECT 1",
      "SELECT * INTO t2 FROM t",
      "SELECT 1; DELETE FROM t",
      "MERGE INTO t USING s ON true WHEN MATCHED THEN DELETE",
    ])
      expect(writeProblem(s), s).not.toBeNull();
    expect(refusal(tool("DELETE FROM orders"))).toMatch(/not a read/);
  });

  it("accepts reads, whatever their literals and comments say", () => {
    for (const s of [
      "SELECT 1",
      "  (SELECT 1)",
      "WITH x AS (SELECT 1) SELECT * FROM x",
      "VALUES (1)",
      "TABLE orders",
      "SELECT 1;",
      "SELECT 'DELETE FROM t' AS s",
      "SELECT 1 -- INSERT\n",
      "SELECT * FROM t FOR UPDATE",
      "SELECT * FROM t FOR NO KEY UPDATE",
      'SELECT "insert" FROM t',
      "SELECT $$DELETE$$",
      "SELECT * FROM {{.table}}",
    ])
      expect(writeProblem(s), s).toBeNull();
  });

  it("refuses MCP-wide authorization and fields that would change what a tool accepts", () => {
    expect(
      refusal(
        `${SOURCE}---\nkind: authService\nname: a\ntype: generic\naudience: x\nauthorizationServer: https://idp.example\nmcpEnabled: true\n`,
      ),
    ).toMatch(/mcpEnabled/);
    expect(
      refusal(
        tool(
          "SELECT $1",
          "parameters:\n  - name: m\n    type: map\n    description: m\n",
        ),
      ),
    ).toMatch(/type map/);
    expect(
      refusal(
        tool(
          "SELECT $1",
          "parameters:\n  - name: s\n    type: string\n    description: s\n    secure: true\n",
        ),
      ),
    ).toMatch(/secure/);
    expect(
      refusal(
        tool(
          "SELECT $1",
          "parameters:\n  - name: s\n    type: string\n    description: s\n    bogus: 1\n",
        ),
      ),
    ).toMatch(/field bogus/);
    expect(
      refusal(
        tool(
          "SELECT $1",
          "parameters:\n  - name: s\n    type: string\n    description: s\n    default: x\n    authServices:\n      - name: a\n        field: sub\n",
        ),
      ),
    ).toMatch(/cannot be optional/);
    expect(
      refusal(
        tool(
          "SELECT $1",
          "parameters:\n  - name: n\n    type: integer\n    description: n\n    default: one\n",
        ),
      ),
    ).toMatch(/not of type integer/);
  });

  it("accepts a template parameter only as {{.name}} of type string", () => {
    expect(
      load(
        tool(
          "SELECT * FROM {{.table}}",
          "templateParameters:\n  - name: table\n    type: string\n    description: t\n",
        ),
      ).tools.t!.templateParameters,
    ).toHaveLength(1);
    expect(
      refusal(
        tool(
          "SELECT {{array .cols}} FROM t",
          "templateParameters:\n  - name: cols\n    type: array\n    description: c\n    items:\n      name: c\n      type: string\n      description: c\n",
        ),
      ),
    ).toMatch(/type string/);
    expect(
      refusal(
        tool(
          "SELECT {{array .cols}} FROM t",
          "templateParameters:\n  - name: cols\n    type: string\n    description: c\n",
        ),
      ),
    ).toMatch(/\{\{array \.cols\}\} is not a template parameter/);
    expect(
      refusal(
        tool(
          "SELECT * FROM {{.other}}",
          "templateParameters:\n  - name: table\n    type: string\n    description: t\n",
        ),
      ),
    ).toMatch(/no template parameter other/);
  });

  it("lists a template parameter the statement uses as required when it has no default, whatever required says", () => {
    const tb = load(
      tool(
        "SELECT * FROM {{.tbl}}",
        "templateParameters:\n  - name: tbl\n    type: string\n    description: t\n    required: false\n  - name: spare\n    type: string\n    description: s\n    required: false\n",
      ),
    );
    expect(listTools(tb)[0]!.parameters.required).toEqual(["tbl"]);
  });

  it("refuses references to things the files do not define", () => {
    expect(
      refusal(tool("SELECT 1").replace("source: db", "source: nowhere")),
    ).toMatch(/source nowhere is not defined/);
    expect(refusal(tool("SELECT 1", "authRequired: [nobody]\n"))).toMatch(
      /nobody, which is not an authService/,
    );
    expect(
      refusal(
        `${tool("SELECT 1")}---\nkind: toolset\nname: s\ntools: [t, u]\n`,
      ),
    ).toMatch(/the tool u, which is not defined/);
  });

  it("refuses the older map format, duplicate names, and an unset variable", () => {
    expect(refusal("sources:\n  db:\n    kind: postgres\n")).toMatch(
      /older format/,
    );
    expect(refusal(`${SOURCE}---\n${SOURCE}`)).toMatch(
      /source db is defined twice/,
    );
    expect(
      refusal(
        SOURCE.replace("password: secret", "password: ${NF_UNSET_PASSWORD}"),
      ),
    ).toMatch(/NF_UNSET_PASSWORD is not set/);
  });
});

describe("a named tool through the bridge", () => {
  const tb = load(
    tool(
      "SELECT id, status FROM orders WHERE status = $1 AND id >= $2;",
      `parameters:
  - name: status
    type: string
    description: A status.
  - name: from
    type: integer
    description: The first id.
    default: 1
`,
    ),
  );
  const orders = {
    match: /FROM orders WHERE status = \$1/,
    rows: [{ id: 1, status: "open" }],
  };

  it("sends the tool's statement with its values bound in order, and records it as evidence of kind tool", async () => {
    const db = fakeAdapter("db", [orders]);
    const { exit, envelope } = await run(
      opts(
        `export default async () => { const r = await tools.t({ status: "open" }).opts({ label: "open orders" }); return r.length; }`,
        db,
        { toolbox: tb },
      ),
    );
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    expect(db.sent).toEqual([
      "SELECT id, status FROM orders WHERE status = $1 AND id >= $2",
    ]);
    expect(envelope.evidence).toEqual([
      expect.objectContaining({
        ref: "q1",
        kind: "tool",
        tool: "t",
        label: "open orders",
        params: ["open", 1],
        rows: 1,
      }),
    ]);
  });

  it("offers no tool whose source the run does not have", async () => {
    const other = fakeAdapter("other", [orders]);
    const { exit, envelope } = await run(
      opts(`export default async () => tools.t({ status: "open" })`, other, {
        toolbox: tb,
      }),
    );
    expect(exit).toBe(EXIT.script);
    // The tool exists in the configuration, so the error names its source and how to give the run that source,
    // instead of saying the tool does not exist.
    expect(envelope.error!.code).toBe("SCRIPT_ERROR");
    expect(envelope.error!.message).toBe(
      "RangeError: tool t runs on source db, which this run does not have",
    );
    expect(envelope.error!.next).toContain(
      "A run has a named tool only when it has the tool's source.",
    );
    expect(envelope.error!.next).toContain("--source other,db");
    // A tool that no Toolbox file defines still reads as missing.
    const none = await run(
      opts(`export default async () => tools.nosuch({})`, other, {
        toolbox: tb,
      }),
    );
    expect(none.envelope.error!.message).toMatch(
      /no tool nosuch in this run. Tools: none/,
    );
  });

  it("offers the run's tools while it reads the meta, so a script may read a tool at module scope", async () => {
    const db = fakeAdapter("db", [orders]);
    const script = `const t = tools.t;\nexport const meta = { name: "m", description: "m" };\nexport default async () => (await t({ status: "open" })).length;`;
    const { exit, envelope } = await run(opts(script, db, { toolbox: tb }));
    expect(exit, JSON.stringify(envelope.error)).toBe(EXIT.ok);
    expect(envelope.result).toBe(1);
  });

  it("lets nf check read a tool at module scope from the tools of --tools-file", () => {
    const file = join(tmp, `tools-${++n}.yaml`);
    writeFileSync(file, tool("SELECT 1"));
    const script = join(tmp, "module-scope.ts");
    writeFileSync(
      script,
      `const t = tools.t;\nexport const meta = { name: "m", description: "m" };\nexport default async () => t();\n`,
    );
    const cli = join(
      new URL("../..", import.meta.url).pathname,
      "dist",
      "src",
      "cli",
      "main.js",
    );
    const check = (...extra: string[]) =>
      spawnSync(process.execPath, [cli, "check", script, ...extra], {
        cwd: tmp,
        encoding: "utf8",
      });
    expect(check("--tools-file", file).status).toBe(EXIT.ok);
    // Without the file, the tool is not offered, as in a run without it.
    const without = check();
    expect(without.status).toBe(EXIT.usage);
    expect(JSON.parse(without.stdout).error.message).toMatch(
      /no tool t in this run/,
    );
  });

  it("refuses an identity for a service the files do not define", async () => {
    const { exit, envelope } = await run(
      opts(`export default async () => 1`, fakeAdapter("db", []), {
        toolbox: tb,
        identity: { nobody: "x" },
      }),
    );
    expect(exit).toBe(EXIT.usage);
    expect(envelope.error!.message).toMatch(
      /nobody, which is not an authService/,
    );
  });
});

describe("template parameters and the catalog", () => {
  const tb =
    load(`${tool("SELECT COUNT(*) AS n FROM {{.tbl}}", "templateParameters:\n  - name: tbl\n    type: string\n    description: A table.\n")}---
kind: tool
name: col
type: postgres-sql
source: db
description: The distinct values of one column of orders.
templateParameters:
  - name: c
    type: string
    description: A column.
statement: SELECT DISTINCT {{.c}} AS v FROM orders
---
kind: tool
name: pair
type: postgres-sql
source: db
description: One column of one table, the column declared first.
templateParameters:
  - name: c
    type: string
    description: A column.
  - name: tbl
    type: string
    description: A table.
statement: SELECT {{.c}} AS v FROM {{.tbl}}
`);
  /** A source of many tables, each with the columns id and t<i>_note, whose catalog counts its reads. */
  const wide = () => {
    const db = fakeAdapter("db", [
      { match: /^SELECT/, rows: [{ n: 1, v: 1 }] },
    ]);
    const reads: string[] = [];
    const names = ["orders", ...Array.from({ length: 40 }, (_, i) => `t${i}`)];
    db.catalog = {
      ...db.catalog,
      tables: async () => {
        reads.push("tables");
        return names.map((name) => ({
          schema: "public",
          name,
          kind: "table" as const,
          rows: 1,
        }));
      },
      columns: async (table: string) => {
        reads.push(`columns ${table}`);
        const name = table.split(".").pop()!;
        return ["id", `${name}_note`].map((c, i) => ({
          schema: "public",
          table: name,
          name: c,
          position: i + 1,
          type: "integer" as const,
          nativeType: "integer",
          scale: null,
          nullable: false,
          default: null,
          primaryKey: i === 0,
        }));
      },
    };
    return { db, reads };
  };

  it("checks a table with one catalog read, which spends a statement of the budget", async () => {
    const { db, reads } = wide();
    const ok = await run(
      opts(
        `export default async () => { await tools.t({ tbl: "t7" }); return (await tools.t({ tbl: "orders" }))[0].n; }`,
        db,
        { toolbox: tb },
      ),
    );
    expect(ok.exit, JSON.stringify(ok.envelope.error)).toBe(EXIT.ok);
    // The tables are read once for the run, and each tool call sends its statement.
    expect(reads).toEqual(["tables"]);
    expect(ok.envelope.budget.statements.spent).toBe(3);
    const { db: db2 } = wide();
    const over = await run(
      opts(`export default async () => tools.t({ tbl: "t7" })`, db2, {
        toolbox: tb,
        budget: { statements: 1 },
      }),
    );
    expect(over.envelope.error).toMatchObject({ code: "BUDGET_EXCEEDED" });
    expect(over.envelope.budget.statements.spent).toBe(1);
  });

  it("checks a column against the tables the statement reads only", async () => {
    const { db, reads } = wide();
    const ok = await run(
      opts(
        `export default async () => (await tools.col({ c: "orders_note" }))[0].v`,
        db,
        { toolbox: tb },
      ),
    );
    expect(ok.exit, JSON.stringify(ok.envelope.error)).toBe(EXIT.ok);
    expect(reads).toEqual(["tables", "columns public.orders"]);
    expect(db.sent).toEqual(['SELECT DISTINCT "orders_note" AS v FROM orders']);
    // A column of another table is not one the tool reads.
    const { db: db2, reads: reads2 } = wide();
    const bad = await run(
      opts(`export default async () => tools.col({ c: "t3_note" })`, db2, {
        toolbox: tb,
      }),
    );
    expect(bad.envelope.error).toMatchObject({ code: "BAD_ARGS" });
    expect(bad.envelope.error!.message).toMatch(
      /not a table of source db, nor a column of a table the tool reads/,
    );
    expect(reads2).toEqual(["tables", "columns public.orders"]);
  });

  it("checks a column against a table another parameter names, whatever their order", async () => {
    const { db, reads } = wide();
    const ok = await run(
      opts(
        `export default async () => (await tools.pair({ c: "t5_note", tbl: "t5" }))[0].v`,
        db,
        { toolbox: tb },
      ),
    );
    expect(ok.exit, JSON.stringify(ok.envelope.error)).toBe(EXIT.ok);
    expect(reads).toEqual(["tables", "columns public.t5"]);
    expect(db.sent).toEqual(['SELECT "t5_note" AS v FROM "t5"']);
  });
});
