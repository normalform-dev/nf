// tsc copies neither .js sources nor hand-written .d.ts files nor JSON; the runtime reads these at run time.
import { chmodSync, copyFileSync, mkdirSync } from "node:fs";

mkdirSync("dist/src/runtime", { recursive: true });
mkdirSync("dist/src/generated", { recursive: true });
mkdirSync("dist/spec", { recursive: true });
copyFileSync("src/runtime/prelude.js", "dist/src/runtime/prelude.js");
// nf guide and the MCP server read the surface that scripts/gen-surface.ts writes.
copyFileSync("src/generated/surface.json", "dist/src/generated/surface.json");
for (const f of [
  "script.d.ts",
  "adapter.d.ts",
  "envelope.schema.json",
  "card.schema.json",
  "note.schema.json",
])
  copyFileSync(`spec/${f}`, `dist/spec/${f}`);
// The nf command runs as a file of its own, such as through a symbolic link on the PATH, so it must be executable;
// tsc writes it with mode 644.
chmodSync("dist/src/cli/main.js", 0o755);
