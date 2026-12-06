// A source's block list in nf.yaml: how loadConfig reads it, and that it reaches the run's source spec.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig, resolveSource } from "../../src/cli/config.js";

const tmp = mkdtempSync(join(tmpdir(), "nf-block-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;

const write = (source: string, body: string) => {
  const file = join(tmp, `nf${++n}.yaml`);
  writeFileSync(file, `sources:\n  db:\n${source}${body}`);
  return file;
};
const PG =
  "    type: postgres\n    host: h\n    database: d\n    user: u\n    password: p\n";
const DB2I =
  "    type: mapepire\n    engine: db2i\n    host: h\n    user: u\n    password: p\n    allowWritableReader: true\n";

describe("block in nf.yaml", () => {
  it("is absent by default", () => {
    expect(
      resolveSource(loadConfig(write(PG, "")), "db").block,
    ).toBeUndefined();
  });

  it("keeps statements in upper case and routines in lower case, on a postgres or a Db2 for i source", () => {
    const body =
      "    block:\n      statements: [call, 'update', '  set   path ']\n      routines: [QSYS2.QCMDEXC, dblink]\n";
    for (const source of [PG, DB2I])
      expect(
        resolveSource(loadConfig(write(source, body)), "db").block,
      ).toEqual({
        statements: ["CALL", "UPDATE", "SET PATH"],
        routines: ["qsys2.qcmdexc", "dblink"],
      });
  });

  it("takes one list without the other", () => {
    expect(
      resolveSource(
        loadConfig(write(DB2I, "    block:\n      routines: [qcmdexc]\n")),
        "db",
      ).block,
    ).toEqual({ statements: [], routines: ["qcmdexc"] });
  });

  it("uses the lists as written, without filling variables", () => {
    expect(() =>
      loadConfig(write(PG, "    block:\n      routines: ['${ROUTINE}']\n")),
    ).toThrow(/is not a routine name/);
  });

  it("refuses any other shape with BAD_CONFIG", () => {
    for (const [body, message] of [
      ["    block: [CALL]\n", /takes statements and routines/],
      [
        "    block:\n      commands: [DLTLIB]\n",
        /does not know the field commands/,
      ],
      ["    block:\n      statements: CALL\n", /statements must be a list/],
      [
        "    block:\n      statements: ['CALL;']\n",
        /is not a statement's leading keywords/,
      ],
      [
        "    block:\n      routines: ['qsys2.qcmdexc(x)']\n",
        /is not a routine name/,
      ],
      ["    block:\n      routines: [1]\n", /is not a routine name/],
    ] as const)
      expect(() => loadConfig(write(PG, body)), body).toThrow(message);
  });
});
