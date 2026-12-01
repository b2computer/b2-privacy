// Amounts for people: whole units with the asset's decimals, converted to and
// from base units exactly (strings and BigInt, never floating point).

export interface AssetInfo {
  readonly asset: string;
  readonly symbol: string;
  readonly decimals: number;
}

export const NATIVE: AssetInfo = { asset: "SOL", symbol: "SOL", decimals: 9 };

export class AmountError extends Error {}

/** First 7 characters, "…", last 4. */
export const short = (text: string) => (text.length > 14 ? `${text.slice(0, 7)}…${text.slice(-4)}` : text);

const group = (digits: string) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** Base units to whole units: thousands grouped with a comma, trailing zeros trimmed, every digit kept. */
export function formatUnits(base: string, decimals: number): string {
  const value = BigInt(base);
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals);
  const fraction = digits.slice(digits.length - decimals).replace(/0+$/, "");
  return `${negative ? "-" : ""}${group(whole)}${fraction ? `.${fraction}` : ""}`;
}

/** Whole units typed by a person (digits and at most one point) to base units. */
export function parseUnits(text: string, decimals: number): string {
  const typed = text.trim();
  if (typed === "") throw new AmountError("Enter an amount.");
  if (!/^\d*\.?\d*$/.test(typed) || typed === ".") throw new AmountError("Use digits and one point, like 0.25.");
  const [whole = "", fraction = ""] = typed.split(".");
  if (fraction.length > decimals) throw new AmountError(decimals === 0 ? "This asset takes whole numbers only." : `Use at most ${decimals} digits after the point.`);
  const base = BigInt(`${whole || "0"}${fraction.padEnd(decimals, "0")}`);
  if (base === 0n) throw new AmountError("Enter an amount greater than zero.");
  return base.toString();
}

/** What an amount looks like: listed assets in whole units with their symbol, others as raw units with a short mint. */
export function display(asset: string, base: string, list: readonly AssetInfo[]): { amount: string; symbol: string } {
  const info = list.find((entry) => entry.asset === asset);
  if (!info) return { amount: base, symbol: asset === "SOL" ? "SOL" : short(asset) };
  return { amount: formatUnits(base, info.decimals), symbol: info.symbol };
}
