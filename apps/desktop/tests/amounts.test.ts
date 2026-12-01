import { describe, expect, it } from "vitest";
import { AmountError, display, formatUnits, parseUnits, type AssetInfo } from "../src/renderer/amounts.js";

const U64_MAX = "18446744073709551615";

describe("amounts: decimal units to base units and back", () => {
  const nine: [string, string][] = [
    ["1", "1000000000"],
    ["0.25", "250000000"],
    ["0.000000001", "1"],
    ["1234.5", "1234500000000"],
  ];
  const six: [string, string][] = [
    ["1", "1000000"],
    ["0.25", "250000"],
    ["0.000001", "1"],
    ["1234.5", "1234500000"],
  ];
  for (const [decimals, pairs] of [[9, nine], [6, six]] as const) {
    it(`${decimals} decimals: both ways`, () => {
      for (const [units, base] of pairs) {
        expect(parseUnits(units, decimals)).toBe(base);
        expect(formatUnits(base, decimals).replaceAll(",", "")).toBe(units);
      }
    });

    it(`${decimals} decimals: the largest u64 value round-trips`, () => {
      const shown = formatUnits(U64_MAX, decimals);
      expect(parseUnits(shown.replaceAll(",", ""), decimals)).toBe(U64_MAX);
    });

    it(`${decimals} decimals: rejected`, () => {
      for (const text of [`0.${"0".repeat(decimals)}1`, "-1", "1e3", "1,5", "0", ""]) expect(() => parseUnits(text, decimals), text).toThrow(AmountError);
    });
  }

  it("groups thousands, trims trailing zeros, never rounds", () => {
    expect(formatUnits("1234500000000", 9)).toBe("1,234.5");
    expect(formatUnits("1000000123", 9)).toBe("1.000000123");
    expect(formatUnits("0", 9)).toBe("0");
    expect(formatUnits(U64_MAX, 9)).toBe("18,446,744,073.709551615");
  });
});

describe("amounts: display", () => {
  const list: AssetInfo[] = [{ asset: "SOL", symbol: "SOL", decimals: 9 }];
  it("a listed asset shows its symbol and whole units", () => {
    expect(display("SOL", "250000000", list)).toEqual({ amount: "0.25", symbol: "SOL" });
  });

  it("an asset not on the list shows its short mint and raw units", () => {
    const mint = "B3pFkDwKAfS2F7uK95xaVJHucDkDCNTUCgRVnvQ2b2dd";
    expect(display(mint, "100000", list)).toEqual({ amount: "100000", symbol: "B3pFkDw…b2dd" });
  });
});
