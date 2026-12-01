import { defineConfig } from "vitest/config";

/**
 * The web wallet's acceptance tests (`pnpm test:web`): headless Chromium
 * against the localnet build, the localnet stack and the relay under
 * `wrangler dev`. Not part of test:quick (they need the localnet).
 */
export default defineConfig({
  test: {
    include: ["apps/web/tests/**/*.test.ts"],
    fileParallelism: false,
    sequence: { concurrent: false },
    testTimeout: 900_000,
    hookTimeout: 900_000,
    reporters: ["verbose"],
  },
});
