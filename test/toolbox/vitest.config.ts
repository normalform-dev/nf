// npm run test:toolbox: the Toolbox tests of this folder, and the PostgreSQL tests of test/pg that connect in this
// process, run through nf's Toolbox sidecar (setup.ts) instead of the native adapter. The tests that cannot pass on a
// Toolbox source are skipped by name (not-on-toolbox.ts). Build the sidecar first with npm run build:toolbox.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, mergeConfig } from "vitest/config";
import base from "../../vitest.config.js";
import { notOnToolbox } from "./not-on-toolbox.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
// The files that call connectPostgres themselves; the others run the built nf command, which setup.ts cannot reach.
const inProcess = readdirSync(`${root}/test/pg`)
  .filter(
    (f) =>
      f.endsWith(".test.ts") &&
      readFileSync(`${root}/test/pg/${f}`, "utf8").includes("connectPostgres("),
  )
  .map((f) => `test/pg/${f}`);
const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const skipped = Object.values(notOnToolbox).flat().map(literal).join("|");

export default mergeConfig(
  base,
  defineConfig({
    test: {
      root,
      include: ["test/toolbox/**/*.test.ts", ...inProcess],
      setupFiles: ["test/toolbox/setup.ts"],
      testNamePattern: new RegExp(`^(?!(?:${skipped})$)`),
      fileParallelism: false,
    },
  }),
);
