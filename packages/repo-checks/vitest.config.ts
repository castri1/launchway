import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    // The contract tests create git repositories and run oasdiff.
    testTimeout: 30_000,
  },
});
