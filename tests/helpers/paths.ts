import { join } from "node:path";

export const ROOT = new URL("../..", import.meta.url).pathname;
/** Where a test run writes its evidence; git-ignored and emptied at the start of each run. */
export const RUN_EVIDENCE = join(ROOT, "evidence", ".run", "latest");

/** This run's evidence directory for milestone `n`. */
export function runEvidenceDir(milestone: string): string {
  return join(RUN_EVIDENCE, `m${milestone}`);
}
