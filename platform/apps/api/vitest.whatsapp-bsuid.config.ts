import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    setupFiles: ["./tests/whatsapp-isolated.setup.ts"],
    include: ["tests/whatsapp-bsuid.isolated.acceptance.ts"],
    fileParallelism: false,
    hookTimeout: 30_000,
    testTimeout: 90_000,
  },
});
