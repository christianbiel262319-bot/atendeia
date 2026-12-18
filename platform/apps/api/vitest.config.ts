import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    setupFiles: ["./tests/setup.ts"],
    exclude: ["dist/**", "node_modules/**", "scripts/test-support/**/*.test.mjs"],
    coverage: {
      reporter: ["text", "json-summary"],
    },
  },
});
