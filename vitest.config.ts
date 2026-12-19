import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    passWithNoTests: false,
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov", "json-summary"],
      reportsDirectory: "./coverage",
      include: ["src/**/*.ts", "apps/web/app/**/*.{ts,tsx}", "apps/web/lib/**/*.ts"],
      exclude: [
        "**/*.d.ts",
        "**/node_modules/**",
        "src/database/schema/**",
        "src/orchestration/session/run-session.ts",
        "scripts/**"
      ]
    }
  },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url))
    }
  }
});
