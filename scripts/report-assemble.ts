import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

/** Milestone sections, newest first, as REPORT.md lists them. */
export const SECTIONS = [
  { milestone: "11", title: "Milestone 11 · last indexer call, safe snapshots, clean records" },
  { milestone: "10", title: "Milestone 10 · desktop app shell" },
  { milestone: "9", title: "Milestone 9 · the wallet in a browser" },
  { milestone: "8", title: "Milestone 8 · no indexer" },
  { milestone: "7", title: "Milestone 7 · spend without telling the indexer" },
  { milestone: "6", title: "Milestone 6 · tokens" },
  { milestone: "5", title: "Milestone 5 · reusable private address" },
  { milestone: "4", title: "Milestone 4 · review hardening" },
  { milestone: "3", title: "Milestone 3 · transfers inside the vault, partial release, production rules" },
  { milestone: "2", title: "Milestone 2 · shared vault, release by secret" },
  { milestone: "1", title: "Milestone 1 · single-use private payment requests" },
] as const;

/**
 * REPORT.md from the `m<N>/report-section.md` files under `evidenceRoot`.
 * A section older than `freshSince` (when given) is marked as from an earlier run.
 */
export async function assembleReport(evidenceRoot: string, intro: string, freshSince?: number): Promise<string> {
  const parts = ["# B2 · Report", "", intro, ""];
  for (const section of SECTIONS) {
    const file = join(evidenceRoot, `m${section.milestone}`, "report-section.md");
    let text: string;
    let mtime: number;
    try {
      [text, mtime] = await Promise.all([readFile(file, "utf8"), stat(file).then((entry) => entry.mtimeMs)]);
    } catch {
      parts.push(`## ${section.title}`, "", "Not run.", "");
      continue;
    }
    parts.push(freshSince !== undefined && mtime < freshSince ? `${text}\n_(This section is from an earlier run; this run did not execute milestone ${section.milestone}.)_\n` : text);
  }
  return `${parts.join("\n").trimEnd()}\n`;
}
