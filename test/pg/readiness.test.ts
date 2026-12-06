// The CLI readiness audit's findings that need PostgreSQL: nf catalog and nf types refuse a table or schema the
// catalog does not list, and a named tool whose source the run lacks names that source. The commands run from dist,
// against the database of examples/nf.yaml, which NF_PGDATABASE names.
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { EXIT } from "../../src/runtime/errors.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const cli = join(root, "dist", "src", "cli", "main.js");
const config = join(root, "examples", "nf.yaml");
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "nf-pg-readiness-")));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function nf(args: string[]) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: tmp,
  };
  delete env.NF_CONFIG;
  const r = spawnSync(
    process.execPath,
    [cli, ...args, "--config", config, "--compact"],
    { cwd: tmp, encoding: "utf8", env },
  );
  return { exit: r.status, doc: JSON.parse(r.stdout) };
}

describe("nf catalog and nf types", () => {
  it("refuse a table the catalog does not list, and list the tables there", () => {
    const r = nf(["catalog", "ordrs"]);
    expect(r.exit).toBe(EXIT.query);
    expect(r.doc.error.code).toBe("UNKNOWN_TABLE");
    expect(r.doc.error.message).toBe(
      "source shop has no table ordrs. Tables: customers, order_lines, orders, regions",
    );
    expect(r.doc.error.next).toContain("nf catalog");
    const other = nf(["catalog", "nosuch.orders"]);
    expect(other.doc.error.code).toBe("UNKNOWN_TABLE");
    for (const table of ["orders", "public.orders"]) {
      const ok = nf(["catalog", table]);
      expect(ok.exit, table).toBe(EXIT.ok);
      expect(ok.doc.columns.length).toBeGreaterThan(0);
    }
  });

  it("refuse a --schema the catalog does not list, before nf types writes anything", () => {
    for (const schema of ["nosuch", "PUBLIC"]) {
      const r = nf(["catalog", "--schema", schema]);
      expect(r.exit, schema).toBe(EXIT.usage);
      expect(r.doc.error.message).toContain(
        `schema ${schema} is not in source shop. Schemas: public`,
      );
    }
    expect(nf(["catalog", "--schema", "public"]).doc.tables.length).toBe(4);
    const out = join(tmp, "types");
    mkdirSync(out);
    expect(nf(["types", "--out", out]).exit).toBe(EXIT.ok);
    const before = readFileSync(join(out, "tables.d.ts"), "utf8");
    expect(before).toContain("interface");
    const r = nf(["types", "--out", out, "--schema", "nosuch"]);
    expect(r.exit).toBe(EXIT.usage);
    expect(readFileSync(join(out, "tables.d.ts"), "utf8")).toBe(before);
  });
});

describe("a named tool whose source the run lacks", () => {
  it("names the tool's source and how to give the run that source", () => {
    const script = join(root, "examples", "scripts", "named-tool.ts");
    const tools = join(root, "examples", "tools.yaml");
    const missing = nf(["run", script, "-t", tools, "-q", "--no-journal"]);
    expect(missing.exit).toBe(EXIT.script);
    expect(missing.doc.error.message).toBe(
      "RangeError: tool revenue-by-region runs on source shop-tools, which this run does not have",
    );
    expect(missing.doc.error.next).toContain("--source shop,shop-tools");
    const ok = nf([
      "run",
      script,
      "-t",
      tools,
      "-s",
      "shop-tools",
      "-q",
      "--no-journal",
    ]);
    expect(ok.exit, JSON.stringify(ok.doc.error)).toBe(EXIT.ok);
    expect(ok.doc.result.region).toBe("Central");
  });
});
