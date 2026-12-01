import { defineConfig } from "vitest/config";

/**
 * `pnpm test:quick`'s tests: every test that needs no localnet and no browser.
 * No global setup, so a quick run leaves the full suite's run evidence
 * (`evidence/.run/latest/`) alone. `pnpm test:local` still runs all of these.
 */
export default defineConfig({
  test: {
    testTimeout: 300_000,
    hookTimeout: 300_000,
    projects: [
      {
        test: {
          name: "unit",
          include: ["tests/unit/**/*.test.ts", "packages/*/tests/**/*.test.ts", "tests/vault/helper.test.ts", "tests/vault/mirror.test.ts", "tests/vault/wallet-rules.test.ts", "apps/desktop/tests/amounts.test.ts", "apps/desktop/tests/restyle.test.ts", "apps/web/tests/unit/**/*.test.ts", "apps/relay/tests/unit/**/*.test.ts", "apps/feed/tests/unit/**/*.test.ts"],
          testTimeout: 300_000,
        },
      },
      {
        // The vault crate's tests that run without a localnet; the localnet one stays in test:local.
        test: { name: "vault-rust", include: ["tests/vault/rust.test.ts"], testNamePattern: "no localnet", testTimeout: 300_000 },
      },
      {
        // The mainnet beta's tests against loopback fakes; caps.test.ts needs scripts/mainnet-localnet.sh.
        // The replay of the local mainnet recording (minutes long, its data under .cache/) runs only with vitest.mainnet.config.ts.
        test: { name: "mainnet-fakes", include: ["tests/mainnet/{snapshot,incremental-sync,rpc,history,relay}.test.ts"], testNamePattern: "^(?!.*recorded mainnet history)", testTimeout: 300_000 },
      },
    ],
  },
});
