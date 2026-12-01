import { defineConfig } from "vitest/config";

/**
 * The mainnet beta's tests (tests/mainnet/), apart from `pnpm test:local`:
 * relay, RPC and snapshot run against loopback fakes; caps.test.ts needs the
 * localnet of scripts/mainnet-localnet.sh. No run evidence, no global setup.
 */
export default defineConfig({
  test: {
    include: ["tests/mainnet/**/*.test.ts"],
    fileParallelism: false,
    sequence: { concurrent: false },
    testTimeout: 300_000,
    hookTimeout: 300_000,
    reporters: ["verbose"],
  },
});
