/**
 * The one way the web app shows SOL: at most 4 decimals, rounded down,
 * trailing zeros dropped, thousands separated, then " SOL". Anything above
 * zero but below 0.0001 SOL reads "< 0.0001 SOL". The exact value (9
 * decimals, trailing zeros dropped) goes in tooltips and in what Copy copies.
 */

const LAMPORTS = 1_000_000_000n;
const STEP = 100_000n; // 0.0001 SOL

const group = (digits: string) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** "0.0993", "1,234.5", "< 0.0001": the number part, no unit. */
export function solNumber(lamports: bigint): string {
  const negative = lamports < 0n;
  const value = negative ? -lamports : lamports;
  if (value > 0n && value < STEP) return negative ? "> -0.0001" : "< 0.0001";
  const whole = value / LAMPORTS;
  const frac = ((value % LAMPORTS) / STEP).toString().padStart(4, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${group(whole.toString())}${frac ? `.${frac}` : ""}`;
}

/** "0.0993 SOL". */
export function formatSol(lamports: bigint): string {
  return `${solNumber(lamports)} SOL`;
}

/** The exact amount in SOL, 9 decimals at most, trailing zeros dropped: "0.099300374". */
export function exactSol(lamports: bigint): string {
  const negative = lamports < 0n;
  const value = negative ? -lamports : lamports;
  const frac = (value % LAMPORTS).toString().padStart(9, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${value / LAMPORTS}${frac ? `.${frac}` : ""}`;
}

/** Lamports of a decimal SOL string ("0.0993", "2"); 0 for anything unparsable. */
export function lamportsOf(text: string): bigint {
  const match = /^\s*(-)?(\d*)(?:\.(\d{0,9}))?\d*\s*$/.exec(text.replaceAll(",", ""));
  if (!match || (!match[2] && !match[3])) return 0n;
  const value = BigInt(match[2] || "0") * LAMPORTS + BigInt((match[3] ?? "").padEnd(9, "0") || "0");
  return match[1] ? -value : value;
}

/** A decimal SOL string, formatted. */
export function formatSolText(text: string): string {
  return formatSol(lamportsOf(text));
}

/** Writes a formatted amount into `node`, with the exact value as its tooltip and `data-exact`. */
export function paintSol(node: HTMLElement, lamports: bigint, unit = true): void {
  node.textContent = unit ? formatSol(lamports) : solNumber(lamports);
  node.title = `${exactSol(lamports)} SOL`;
  node.dataset["exact"] = exactSol(lamports);
}

/** Fee display: rounds UP at `decimals` decimal places (default 6), trailing zeros dropped; never below the charged fee. */
export function solFeeNumber(lamports: bigint, decimals = 6): string {
  if (lamports <= 0n) return "0";
  const step = 10n ** BigInt(9 - decimals);
  const units = (lamports + step - 1n) / step;
  const scale = 10n ** BigInt(decimals);
  const whole = units / scale;
  const frac = (units % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${group(whole.toString())}${frac ? `.${frac}` : ""}`;
}

/** "0.00075 SOL": never below the charged fee. */
export function formatSolFee(lamports: bigint, decimals = 6): string {
  return `${solFeeNumber(lamports, decimals)} SOL`;
}

/** Writes a fee into `node` (rounded up, never below charged), with exact lamports in tooltip and `data-exact`. */
export function paintSolFee(node: HTMLElement, lamports: bigint, decimals = 6, unit = true): void {
  node.textContent = unit ? formatSolFee(lamports, decimals) : solFeeNumber(lamports, decimals);
  node.title = `${exactSol(lamports)} SOL`;
  node.dataset["exact"] = exactSol(lamports);
}
