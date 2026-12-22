import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
    setupFiles: ["vitest.setup.ts"],
    // Synthesizing every pipeline takes a few seconds.
    testTimeout: 120_000,
  },
});
