import { resolve } from "path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": resolve(__dirname, "src"),
    },
  },
  test: {
    include: ["tests/**/*.test.ts", "connector/tests/**/*.test.ts"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.d.ts"],
      reporter: ["text-summary", "text"],
      // Floors are the measured coverage (2026-10-28) rounded down. Raise
      // them as coverage grows; never lower them to land a change.
      thresholds: {
        lines: 83,
        functions: 86,
        branches: 73,
        statements: 81,
      },
    },
  },
});
