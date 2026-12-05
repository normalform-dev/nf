import { configDefaults, defineConfig } from "vitest/config";

// Agent worktrees live under .claude/; their copies of the tests must not run with this checkout's.
// bridge-capture.ts checks every message between a script's prelude and the host against spec/bridge.schema.json.
// build.ts builds dist once, before the test files that run the built nf command start in parallel.
export default defineConfig({
  test: { exclude: [...configDefaults.exclude, ".claude/**", "dist/**"], setupFiles: ["test/unit/bridge-capture.ts"], globalSetup: ["test/unit/build.ts"] },
});
