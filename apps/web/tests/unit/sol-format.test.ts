import { describe, expect, it } from "vitest";
import { exactSol, formatSol, formatSolText, lamportsOf } from "../../src/sol-format.ts";

describe("UX1-A: the shared SOL formatter", () => {
  it("TA1 at most 4 decimals rounded down, separators, < 0.0001, always SOL", () => {
    expect(formatSolText("0.099300374")).toBe("0.0993 SOL");
    expect(formatSolText("2.048176")).toBe("2.0481 SOL");
    expect(formatSolText("1234.5")).toBe("1,234.5 SOL");
    expect(formatSolText("0.00004")).toBe("< 0.0001 SOL");
    expect(formatSolText("1")).toBe("1 SOL");
    expect(formatSol(0n)).toBe("0 SOL");
    expect(formatSol(2_049_999_999n)).toBe("2.0499 SOL");
  });

  it("keeps the exact value for tooltips and Copy", () => {
    expect(exactSol(99_300_374n)).toBe("0.099300374");
    expect(exactSol(1_000_000_000n)).toBe("1");
    expect(lamportsOf("0.099300374")).toBe(99_300_374n);
    expect(lamportsOf("1,234.5")).toBe(1_234_500_000_000n);
  });
});
