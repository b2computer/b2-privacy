// How amounts and assets read on screen: digits grouped by thousands with every
// digit kept, and an asset without a symbol named by its short mint, never the
// bare mint.

import type { AssetInfo } from "./amounts.js";

/** A decimal string with its whole part grouped by thousands ("1234567.891" → "1,234,567.891"); already grouped text stays the same. */
export function groupDigits(text: string): string {
  const match = /^([-+−]?)([\d,]+)(\.\d+)?$/.exec(text);
  if (!match) return text;
  return `${match[1]}${match[2]!.replace(/,/g, "").replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${match[3] ?? ""}`;
}

/** First 4 characters, "…", last 4. */
export const shortMint = (mint: string) => (mint.length > 9 ? `${mint.slice(0, 4)}…${mint.slice(-4)}` : mint);

/** A listed asset by its symbol; any other by its short mint. */
export type AssetLabel = { readonly symbol: string } | { readonly mint: string };

export function assetLabel(asset: string, list: readonly AssetInfo[]): AssetLabel {
  const info = list.find((entry) => entry.asset === asset);
  if (info) return { symbol: info.symbol };
  if (asset === "SOL") return { symbol: "SOL" };
  return { mint: shortMint(asset) };
}

export const labelText = (label: AssetLabel) => ("symbol" in label ? label.symbol : `Token ${label.mint}`);
