import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// Tool_Core is read from its TypeScript sources so dev, test, and build need no separate build step.
const TOOL_CORE_ENTRY = decodeURIComponent(
  new URL("../packages/tool-core/src/index.ts", import.meta.url).pathname,
);

export default defineConfig({
  base: "/",
  plugins: [react()],
  resolve: {
    alias: [{ find: /^@necro-kernel\/tool-core$/, replacement: TOOL_CORE_ENTRY }],
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
  },
  build: {
    rollupOptions: {
      onwarn(warning, defaultHandler) {
        // Zod v4 ships annotation comments that Rollup cannot place. They are harmless and come only from node_modules.
        if (warning.code === "INVALID_ANNOTATION" && warning.id?.includes("node_modules")) return;
        defaultHandler(warning);
      },
    },
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
  },
});
