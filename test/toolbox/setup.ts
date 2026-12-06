// A vitest setup file (test/toolbox/vitest.config.ts names it) that sends the PostgreSQL tests through the Toolbox
// path: every connectPostgres call writes the source's connection into an MCP Toolbox file and connects through nf's
// Toolbox sidecar instead. The sidecar serves the read path only, so a source's writer is dropped.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "pg-connection-string";
import { vi } from "vitest";
import type { PostgresConfig } from "../../src/adapters/postgres/index.js";
import { connectToolbox } from "../../src/adapters/toolbox/index.js";

const dir = mkdtempSync(join(tmpdir(), "nf-toolbox-test-"));
let n = 0;

/** The Toolbox file of a PostgreSQL source's connection fields. */
export function toolsFile(cfg: PostgresConfig): string {
  const u = cfg.url ? parse(String(cfg.url)) : {};
  const field = (k: "host" | "port" | "database" | "user" | "password") =>
    (cfg as Record<string, unknown>)[k] ?? (u as Record<string, unknown>)[k];
  const file = join(dir, `tools-${++n}.yaml`);
  writeFileSync(
    file,
    [
      "kind: source",
      "name: pg",
      "type: postgres",
      ...(["host", "port", "database", "user", "password"] as const).map(
        (k) => `${k}: ${JSON.stringify(String(field(k) ?? ""))}`,
      ),
      "",
    ].join("\n"),
  );
  return file;
}

vi.mock("../../src/adapters/postgres/index.js", async (importOriginal) => {
  const real =
    await importOriginal<
      typeof import("../../src/adapters/postgres/index.js")
    >();
  return {
    ...real,
    connectPostgres: (cfg: PostgresConfig) =>
      connectToolbox({ name: cfg.name, file: toolsFile(cfg) }),
  };
});
