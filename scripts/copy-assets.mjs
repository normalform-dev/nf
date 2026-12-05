// tsc copies neither .js sources nor hand-written .d.ts files; the runtime reads these two at run time.
import { copyFileSync, mkdirSync } from "node:fs";
mkdirSync("dist/src/runtime", { recursive: true });
mkdirSync("dist/spec", { recursive: true });
copyFileSync("src/runtime/prelude.js", "dist/src/runtime/prelude.js");
for (const f of ["script.d.ts", "adapter.d.ts", "envelope.schema.json"]) copyFileSync(`spec/${f}`, `dist/spec/${f}`);
