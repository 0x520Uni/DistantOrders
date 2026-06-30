import { defineConfig } from "vitest/config";

// Node environment: the simulation core is server-only and has no DOM/browser
// dependencies (see .claude/rules/typescript-sim.md, ADR-002/ADR-015).
export default defineConfig({
  test: {
    environment: "node",
    globals: true,
    include: [
      "server/**/*.{test,spec}.ts",
      "shared/**/*.{test,spec}.ts",
      // Pure-value client tests (no DOM), e.g. render constants (DIS-65).
      "client/**/*.{test,spec}.ts",
    ],
    passWithNoTests: true,
  },
});
