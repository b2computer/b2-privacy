import { defineConfig } from "vitest/config";

/** The relay's unit tests: no wrangler, no localnet (`pnpm --filter b2-relay test:unit`). */
export default defineConfig({
  test: {
    include: ["tests/unit/**/*.test.ts"],
    testTimeout: 60_000,
  },
});
