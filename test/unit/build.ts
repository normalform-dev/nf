// A vitest global setup (vitest.config.ts names it): build nf into dist once, before any test file runs. Test
// files run in parallel, so a file that built dist itself could rewrite it while another file's nf command
// was reading it.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export default function setup() {
  // Other files may have type errors while they are being edited; tsc still emits, so a failed build is tolerated.
  try {
    execFileSync("npm", ["run", "build"], {
      cwd: fileURLToPath(new URL("../..", import.meta.url)),
      stdio: "ignore",
    });
  } catch {}
}
