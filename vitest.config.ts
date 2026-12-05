import { defineConfig } from "vitest/config";

// bridge-capture.ts checks every message between a script's prelude and the host against spec/bridge.schema.json.
export default defineConfig({ test: { setupFiles: ["test/unit/bridge-capture.ts"] } });
