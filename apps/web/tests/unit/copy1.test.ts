// COPY1 unit acceptance tests (A, B, C):
//   A  Each page in decision 1 contains the two market-maker disclosure paragraphs verbatim, exactly once.
//   B  No web app source file contains any of the forbidden overstating phrases.
//   C  Displayed fees are never lower than charged fees for 0.1, 1 and 2.5 SOL; 1 SOL to a b2: address shows 0.00075 SOL.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { entryAmounts, exitAmounts, planParts, DEFAULT_SPREAD } from "b2-settlement-client";
import { formatSolFee, lamportsOf, solFeeNumber } from "../../src/sol-format.ts";

const ROOT = new URL("../../../..", import.meta.url).pathname;

export const DISCLOSURE_P1 =
  "By design, the entry market maker sees the sender and the exit market maker sees the recipient. Neither needs to see both.";
export const DISCLOSURE_P2 =
  "Today, in the launch phase, B2 operates both market makers. That means B2 itself could connect the two ends of a transfer. Independent operators will remove this, and until then you are trusting B2 not to.";

const FORBIDDEN = [
  "nobody can connect",
  "no one can connect",
  "cannot be linked",
  "untraceable",
  "unlinkable",
  "anonymous",
  "impossible to trace",
];

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name === "tests") continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walkFiles(full));
    else if (/\.(html|ts|tsx|js|mjs|css)$/.test(name)) out.push(full);
  }
  return out;
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count++;
    pos += needle.length;
  }
  return count;
}

function extractSection(html: string, testId: string): string {
  const marker = `data-testid="${testId}"`;
  const start = html.indexOf(marker);
  if (start === -1) throw new Error(`missing section ${testId}`);
  const openTag = html.lastIndexOf("<section", start);
  let depth = 0;
  let i = openTag;
  while (i < html.length) {
    const nextOpen = html.indexOf("<section", i);
    const nextClose = html.indexOf("</section>", i);
    if (nextClose === -1) break;
    if (nextOpen !== -1 && nextOpen < nextClose) {
      depth++;
      i = nextOpen + 8;
    } else {
      depth--;
      i = nextClose + 10;
      if (depth === 0) return html.slice(openTag, i);
    }
  }
  throw new Error(`unclosed section ${testId}`);
}

const normalize = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

describe("COPY1 unit: disclosure paragraphs (A), forbidden phrases (B), exact/round-up fees (C)", () => {
  it("A: landing page, How it works, Send privately, and Add funds each contain the two disclosure paragraphs verbatim, together, exactly once", () => {
    const combined = `${DISCLOSURE_P1} ${DISCLOSURE_P2}`;
    const sitePath = join(ROOT, "apps", "site", "index.html");
    if (existsSync(sitePath)) {
      const siteText = normalize(readFileSync(sitePath, "utf8"));
      expect(countOccurrences(siteText, DISCLOSURE_P1), "landing page P1").toBe(1);
      expect(countOccurrences(siteText, DISCLOSURE_P2), "landing page P2").toBe(1);
      expect(countOccurrences(siteText, combined), "landing page together").toBe(1);
    }

    const appHtml = readFileSync(join(ROOT, "apps", "desktop", "src", "renderer", "index.html"), "utf8");
    for (const screen of ["screen-send-privately", "screen-how-it-works", "screen-add-funds"] as const) {
      const text = normalize(extractSection(appHtml, screen));
      expect(countOccurrences(text, DISCLOSURE_P1), `${screen} P1`).toBe(1);
      expect(countOccurrences(text, DISCLOSURE_P2), `${screen} P2`).toBe(1);
      expect(countOccurrences(text, combined), `${screen} together`).toBe(1);
    }
  });

  it("B: web app sources contain none of the forbidden overstating phrases", () => {
    const siteDir = join(ROOT, "apps", "site");
    const files = [
      ...walkFiles(join(ROOT, "apps", "web", "src")),
      ...walkFiles(join(ROOT, "apps", "desktop", "src", "renderer")),
      ...(existsSync(siteDir) ? walkFiles(siteDir) : []),
    ];
    const hits: string[] = [];
    for (const file of files) {
      const lower = readFileSync(file, "utf8").toLowerCase();
      for (const phrase of FORBIDDEN) {
        if (lower.includes(phrase)) hits.push(`${file.slice(ROOT.length)}: "${phrase}"`);
      }
    }
    expect(hits).toEqual([]);
  });

  it("C: 1 SOL to a b2: address formats as 0.00075 SOL and displayed fees for 0.1, 1 and 2.5 SOL are never below charged fees", () => {
    const seed = new Uint8Array(32).fill(7);
    const amounts = [100_000_000n, 1_000_000_000n, 2_500_000_000n]; // 0.1, 1, 2.5 SOL

    // 1 SOL to b2: address (entry spread 7.5 bps = 750,000 lamports) -> exactly 0.00075 SOL.
    const oneSolEntry = entryAmounts(1_000_000_000n, DEFAULT_SPREAD);
    expect(formatSolFee(oneSolEntry.spread)).toBe("0.00075 SOL");

    for (const amount of amounts) {
      const entry = entryAmounts(amount, DEFAULT_SPREAD);
      for (const decimals of [4, 6]) {
        const shownEntry = lamportsOf(solFeeNumber(entry.spread, decimals));
        expect(shownEntry, `entry ${amount} @ ${decimals}dp`).toBeGreaterThanOrEqual(entry.spread);
      }
      for (const level of ["fast", "standard", "maximum"] as const) {
        const parts = planParts(seed, entry.value, level);
        let receiver = 0n;
        let b2 = 0n;
        let exitSpreads = 0n;
        for (const part of parts) {
          const ex = exitAmounts(part.value, DEFAULT_SPREAD);
          receiver += ex.payout;
          b2 += ex.fee;
          exitSpreads += ex.spread;
        }
        const totalFee = amount - receiver;
        for (const fee of [totalFee, b2, entry.spread, exitSpreads]) {
          for (const decimals of [4, 6]) {
            expect(lamportsOf(solFeeNumber(fee, decimals)), `${level} ${amount} fee ${fee} @ ${decimals}dp`).toBeGreaterThanOrEqual(fee);
          }
        }
      }
    }
  });
});
