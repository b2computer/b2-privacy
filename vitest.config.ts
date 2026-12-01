import { defineConfig, type Plugin } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";

/** Unit and helper tests first, then the milestones in order: each regression test reads the earlier milestones. */
const ORDER = [/tests\/unit\//, /tests\/vault\//, /milestone1\.test/, /milestone2\.test/, /milestone3\.test/, /milestone4\.test/, /milestone5\.test/, /milestone6\.test/, /milestone7\.test/, /milestone8\.test/, /milestone9\.test/, /milestone10\.test/, /milestone11\.test/];

class MilestoneSequencer extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const rank = (file: TestSpecification) => {
      const index = ORDER.findIndex((pattern) => pattern.test(file.moduleId));
      return index === -1 ? ORDER.length : index;
    };
    return [...files].sort((a, b) => rank(a) - rank(b) || a.moduleId.localeCompare(b.moduleId));
  }
}

/**
 * Milestones 1 to 5 build every evidence path as `join(ROOT, "evidence", …)`.
 * Their files stay as committed; at load this points those paths into this
 * run's `evidence/.run/latest/`, so a test run never writes committed evidence.
 */
function runEvidence(): Plugin {
  const FROM = 'join(ROOT, "evidence", ';
  const TO = 'join(ROOT, "evidence", ".run", "latest", ';
  return {
    name: "b2-run-evidence",
    enforce: "pre",
    transform(code, id) {
      if (!/tests\/localnet\/milestone[1-5]\.test\.ts$/.test(id)) return null;
      if (!code.includes(FROM)) throw new Error(`${id}: no evidence path to redirect`);
      const out = code.replaceAll(FROM, TO);
      if (/["']evidence["']\s*,\s*["']m\d/.test(out.replaceAll(TO, ""))) throw new Error(`${id}: an evidence path is not redirected`);
      return { code: out, map: null };
    },
  };
}

export default defineConfig({
  plugins: [runEvidence()],
  test: {
    include: ["tests/**/*.test.ts", "packages/*/tests/**/*.test.ts", "apps/desktop/tests/**/*.test.ts", "apps/web/tests/unit/**/*.test.ts", "apps/relay/tests/unit/**/*.test.ts", "apps/feed/tests/unit/**/*.test.ts"],
    // The mainnet beta's tests run with vitest.mainnet.config.ts.
    exclude: ["**/node_modules/**", "tests/mainnet/**"],
    globalSetup: ["tests/global-setup.ts"],
    setupFiles: ["tests/indexer-reads-setup.ts"],
    // The localnet tests share one chain and build on each other's transactions.
    fileParallelism: false,
    sequence: { concurrent: false, sequencer: MilestoneSequencer },
    testTimeout: 300_000,
    hookTimeout: 300_000,
    reporters: ["verbose"],
  },
});
