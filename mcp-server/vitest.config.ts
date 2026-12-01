import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Tests import Tool_Core from its TypeScript source, so they do not need a prior build of packages/tool-core.
export default defineConfig({
  resolve: {
    alias: {
      "@necro-kernel/tool-core": fileURLToPath(new URL("../packages/tool-core/src/index.ts", import.meta.url)),
    },
  },
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
  },
});
