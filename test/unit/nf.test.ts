import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { getSource, loadConfig } from "../../src/config.js";
import { parseOutput } from "../../src/drivers.js";
import { writer } from "../../src/format.js";

const render = (
  format: "tsv" | "csv" | "json" | "ndjson",
  columns: string[],
  batches: unknown[][][],
) => {
  const w = writer(format, columns);
  let s = w.header(columns);
  let n = 0;
  for (const b of batches) {
    s += w.rows(b, n === 0);
    n += b.length;
  }
  return s + w.end(n > 0);
};

describe("formats", () => {
  it("escapes tsv and prints NULL as \\N", () => {
    expect(render("tsv", ["a", "b"], [[["x\ty\nz", null]]])).toBe(
      "a\tb\nx\\ty\\nz\t\\N\n",
    );
  });
  it("quotes csv", () => {
    expect(render("csv", ["a"], [[['say "hi", ok']]])).toBe(
      'a\n"say ""hi"", ok"\n',
    );
  });
  it("writes json across batches, and [] for no rows", () => {
    expect(JSON.parse(render("json", ["id"], [[[1]], [[2]]]))).toEqual([
      { id: 1 },
      { id: 2 },
    ]);
    expect(render("json", ["id"], [])).toBe("[]\n");
  });
  it("keeps repeated column names apart in objects", () => {
    expect(render("ndjson", ["id", "id"], [[[1, 2]]])).toBe(
      '{"id":1,"id_2":2}\n',
    );
  });
});

describe("command output", () => {
  it("reads json, ndjson, csv and tsv", () => {
    expect(parseOutput('[{"a":1,"b":null}]', "json")).toEqual({
      columns: ["a", "b"],
      rows: [[1, null]],
    });
    expect(parseOutput("", "json")).toEqual({ columns: [], rows: [] });
    expect(parseOutput('{"a":1}\n{"a":2}\n', "ndjson").rows).toEqual([
      [1],
      [2],
    ]);
    expect(parseOutput('a,b\n"x,1",2\r\n', "csv")).toEqual({
      columns: ["a", "b"],
      rows: [["x,1", "2"]],
    });
    expect(parseOutput("a\tb\n1\t2\n", "tsv").rows).toEqual([["1", "2"]]);
  });
});

describe("config", () => {
  const write = (yaml: string, env?: string) => {
    const dir = mkdtempSync(join(tmpdir(), "nf-"));
    writeFileSync(join(dir, "nf.yaml"), yaml);
    if (env) writeFileSync(join(dir, ".env"), env);
    return loadConfig(join(dir, "nf.yaml"));
  };
  it("defaults to read-only and fills variables from .env and defaults", () => {
    const cfg = write(
      "sources:\n  s:\n    driver: postgres\n    url: postgres://${NF_TEST_USER}@${NF_TEST_HOST:-h}/db\n",
      "NF_TEST_USER=u\n",
    );
    expect(getSource(cfg, "s")).toEqual({
      name: "s",
      driver: "postgres",
      readOnly: true,
      dir: join(dirname(cfg.path), ".nf", "s"),
      conn: { url: "postgres://u@h/db" },
    });
    expect(getSource(cfg, "s.model")).toMatchObject({
      driver: "model",
      readOnly: true,
      dir: join(dirname(cfg.path), ".nf", "s"),
    });
  });
  it("refuses readOnly on a command source, an unknown driver, and a missing variable", () => {
    const cfg = write(
      "sources:\n  c: {driver: command, command: [x], readOnly: true}\n  d: {driver: oracle}\n  e: {driver: postgres, url: '${NF_TEST_MISSING}'}\n",
    );
    expect(() => getSource(cfg, "c")).toThrow(/cannot enforce/);
    expect(() => getSource(cfg, "d")).toThrow(/driver must be/);
    expect(() => getSource(cfg, "e")).toThrow(/NF_TEST_MISSING/);
  });
});

describe("sdk templates", () => {
  it("uses each driver's parameter marker", async () => {
    const { placeholders } = await import("../../src/sdk.js");
    const t = (s: TemplateStringsArray, ..._v: unknown[]) => s;
    expect(placeholders("postgres", t`a ${1} b ${2}`)).toBe("a $1 b $2");
    expect(placeholders("db2i", t`a ${1} b ${2}`)).toBe("a ? b ?");
    expect(placeholders("command", t`select 1`)).toBe("select 1");
    expect(() => placeholders("command", t`a ${1}`)).toThrow(/cannot bind/);
  });
});
