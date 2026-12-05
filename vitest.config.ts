import { configDefaults, defineConfig } from "vitest/config";

// Agent worktrees live under .claude/; their copies of the tests must not run with this checkout's.
export default defineConfig({ test: { exclude: [...configDefaults.exclude, ".claude/**", "dist/**"] } });
