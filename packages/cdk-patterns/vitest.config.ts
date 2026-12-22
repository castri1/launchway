import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    setupFiles: ["vitest.setup.ts"],
    // Synthesizing CDK stacks and bundling Python take a few seconds each.
    testTimeout: 60_000,
  },
});
