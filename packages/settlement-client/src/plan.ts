// How a move leaves the vault: its parts and when each starts, drawn from the
// move's seed, so a resumed move recomputes the same plan.

import { derive } from "./chain.ts";
import { exitAmounts, LIMITS } from "./protocol.ts";

export type Level = "fast" | "standard" | "maximum";

export interface Part {
  /** The exit lock value. */
  readonly value: bigint;
  /** Milliseconds after the move starts. */
  readonly at: number;
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const LEVELS: Record<Level, { parts: [number, number]; span: [number, number] }> = {
  fast: { parts: [1, 2], span: [0, 0] },
  standard: { parts: [2, 4], span: [20 * MINUTE, 90 * MINUTE] },
  maximum: { parts: [3, 4], span: [DAY, 3 * DAY] },
};

/** A deterministic stream of 32-bit draws from the seed. */
function draws(seed: Uint8Array): () => number {
  let counter = 0;
  let pool: number[] = [];
  return () => {
    if (pool.length === 0) {
      const bytes = derive(seed, "plan", counter++);
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      pool = Array.from({ length: 8 }, (_, at) => view.getUint32(at * 4));
    }
    return pool.shift()!;
  };
}

/** The smallest lock value whose payout is at least `payout`. */
function valueFor(payout: bigint): bigint {
  let value = payout;
  while (exitAmounts(value).payout < payout) value += 1_000n;
  while (exitAmounts(value - 1n).payout >= payout) value -= 1n;
  return value;
}

/**
 * The parts of `total` (the private value after entry): a count within the
 * level's range, each at least 15% of the total and at least the value whose
 * payout is the minimum part payout, random sizes, and random start times
 * within the level's span (all at once for fast).
 */
export function planParts(seed: Uint8Array, total: bigint, level: Level): Part[] {
  const next = draws(seed);
  const { parts: [low, high], span: [shortest, longest] } = LEVELS[level];
  const minimum = [(total * 15n + 99n) / 100n, valueFor(LIMITS.minPartPayout)].reduce((a, b) => (a > b ? a : b));
  let count = low + (next() % (high - low + 1));
  while (count > 1 && minimum * BigInt(count) > total) count--;
  if (minimum > total) throw new Error("the move is too small for one part");
  const weights = Array.from({ length: count }, () => BigInt(1 + (next() % 1000)));
  const spare = total - minimum * BigInt(count);
  const weightSum = weights.reduce((a, b) => a + b, 0n);
  const values = weights.map((weight) => minimum + (spare * weight) / weightSum);
  values[count - 1]! += total - values.reduce((a, b) => a + b, 0n);
  const span = shortest + (next() % (longest - shortest + 1));
  const times = values.map(() => (span === 0 ? 0 : next() % (span + 1))).sort((a, b) => a - b);
  return values.map((value, at) => ({ value, at: times[at]! }));
}
