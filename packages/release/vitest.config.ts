import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    // The integration test builds a temporary repository and runs git, Nx and uv in it.
    testTimeout: 120_000,
  },
});
