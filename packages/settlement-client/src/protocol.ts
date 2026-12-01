// The market maker API (JSON over HTTP) and the amounts both sides compute.
// Bytes travel as hex, integers as decimal strings. Every request names a
// random 32-byte session id, which is also the DLEQ context; each call is
// idempotent per session.

import * as sc from "b2-settlement-crypto";

export type Side = "entry" | "exit";

/** Lamports. */
export const LIMITS = Object.freeze({ minMove: 10_000_000n, maxMove: 1_000_000_000n, minPartPayout: 2_000_000n });
/** The network fee of a one-signature sweep out of J. */
export const SWEEP_FEE = 5_000n;
export const EXIT_FEE_BPS = 25;

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
const max = (a: bigint, b: bigint) => (a > b ? a : b);

/** A market maker's spread: `per100k` of the amount (75 is 7.5 basis points), and at least `min` lamports. */
export interface Spread {
  readonly per100k: bigint;
  readonly min: bigint;
}
export const DEFAULT_SPREAD: Spread = Object.freeze({ per100k: 75n, min: 150_000n });

/** Entry of `amount`: spread = max(ceil(a·per100k/100000), min); lock value v = a − spread. */
export function entryAmounts(amount: bigint, spread: Spread = DEFAULT_SPREAD): { spread: bigint; value: bigint } {
  const taken = max(ceilDiv(amount * spread.per100k, 100_000n), spread.min);
  return { spread: taken, value: amount - taken };
}

/** Exit part of lock value v: fee = ceil(v·25/10000); spread = max(ceil(v·per100k/100000), min); payout p = v − fee − spread. */
export function exitAmounts(value: bigint, spread: Spread = DEFAULT_SPREAD): { fee: bigint; spread: bigint; payout: bigint } {
  const fee = ceilDiv(value * BigInt(EXIT_FEE_BPS), 10_000n);
  const taken = max(ceilDiv(value * spread.per100k, 100_000n), spread.min);
  return { fee, spread: taken, payout: value - fee - taken };
}

/** GET /config: a market maker's public terms. Lamports and slots as decimal strings. */
export interface Terms {
  readonly role: "entry" | "exit" | "both";
  /** The spread, in basis points (7.5 is 0.075%). */
  readonly spreadBps: number;
  readonly minSpreadLamports: string;
  /** The B2 protocol fee every exit part pays the treasury, in basis points. */
  readonly protocolFeeBps: number;
  readonly minMoveLamports: string;
  readonly maxMoveLamports: string;
  /** "busy": the hourly cap is reached (maxMoveLamports is 0). */
  readonly reason?: "busy";
  readonly minPartPayoutLamports: string;
  readonly deadlines: { readonly entryRefundSlots: string; readonly entryLateClaimSlots: string; readonly exitRefundSlots: string; readonly exitLateClaimSlots?: string };
}

export function spreadOf(terms: Pick<Terms, "spreadBps" | "minSpreadLamports">): Spread {
  return { per100k: BigInt(Math.round(terms.spreadBps * 10)), min: BigInt(terms.minSpreadLamports) };
}

/** GET /health: whether the market maker can take a maximum move now (no amounts), and when its watcher last finished a round (ms). */
export interface Health {
  readonly role: "entry" | "exit" | "both";
  readonly inventory: "enough" | "low";
  readonly lastWatch: number | null;
  /** Whether new quotes are refused while running sessions finish. */
  readonly paused: boolean;
}

export interface LockTermsJson {
  readonly claimantShare: string;
  readonly claimantKey: string;
  readonly refunderShare: string;
  readonly refunderKey: string;
  readonly codeHash: string;
  readonly refundSlot: string;
  readonly lateClaimSlot: string;
  readonly refundOwner: string;
  readonly feeBps: number;
}

export interface QuoteRequest {
  readonly sessionId: string;
  readonly side: Side;
  /** Entry: the amount to deposit. Exit: the lock value. */
  readonly amount: string;
}

export interface Quote {
  readonly sessionId: string;
  readonly side: Side;
  readonly amount: string;
  readonly spread: string;
  /** Entry: the lock value. Exit: the amount itself. */
  readonly value: string;
  /** Exit only. */
  readonly fee?: string;
  readonly payout?: string;
  readonly refundSlot: string;
  readonly lateClaimSlot: string;
  readonly makerShareEd: string;
  readonly makerShareBj: string;
  /** The market maker's reveal key P (packed). */
  readonly makerKey: string;
  readonly proof: string;
  /** Entry only: W of the market maker's code. */
  readonly codeHash?: string;
}

export interface SessionRequest {
  readonly sessionId: string;
  readonly userShareEd: string;
  readonly userShareBj: string;
  readonly userKey: string;
  readonly proof: string;
  /** The secret of the lock note's single-use viewing key, so both parties find the note. */
  readonly lockViewingSecret: string;
}

export interface Opening {
  readonly terms: LockTermsJson;
  readonly value: string;
  readonly signature: string;
}

export interface Status {
  readonly sessionId: string;
  readonly side: Side;
  readonly state: string;
  readonly quote: Quote;
  readonly address?: string;
  readonly opening?: Opening;
  readonly funded?: { readonly signature: string };
  readonly claimSignature?: string;
}

export const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

export function fromHex(text: string): Uint8Array {
  if (!/^(?:[0-9a-f]{2})*$/.test(text)) throw new Error("not hex");
  return Uint8Array.from(text.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
}

export function termsToJson(terms: sc.LockTerms): LockTermsJson {
  return {
    claimantShare: hex(sc.bjToBytes64(terms.claimantShare)),
    claimantKey: hex(sc.bjToBytes64(terms.claimantKey)),
    refunderShare: hex(sc.bjToBytes64(terms.refunderShare)),
    refunderKey: hex(sc.bjToBytes64(terms.refunderKey)),
    codeHash: hex(sc.toBytes32(terms.codeHash)),
    refundSlot: terms.refundSlot.toString(),
    lateClaimSlot: terms.lateClaimSlot.toString(),
    refundOwner: hex(sc.toBytes32(terms.refundOwner)),
    feeBps: terms.feeBps,
  };
}

export function termsFromJson(json: LockTermsJson): sc.LockTerms {
  return {
    claimantShare: sc.bjFromBytes64(fromHex(json.claimantShare)),
    claimantKey: sc.bjFromBytes64(fromHex(json.claimantKey)),
    refunderShare: sc.bjFromBytes64(fromHex(json.refunderShare)),
    refunderKey: sc.bjFromBytes64(fromHex(json.refunderKey)),
    codeHash: sc.fromBytes32(fromHex(json.codeHash)),
    refundSlot: BigInt(json.refundSlot),
    lateClaimSlot: BigInt(json.lateClaimSlot),
    refundOwner: sc.fromBytes32(fromHex(json.refundOwner)),
    feeBps: json.feeBps,
  };
}

export function sameTerms(a: sc.LockTerms, b: sc.LockTerms): boolean {
  return JSON.stringify(termsToJson(a)) === JSON.stringify(termsToJson(b));
}

/** S1's wire form of lock terms, for `prepareVaultTransfer`'s `lock` option. */
export function vaultLockTerms(terms: sc.LockTerms) {
  return {
    claimantShare: sc.bjToBytes64(terms.claimantShare),
    claimantKey: sc.bjToBytes64(terms.claimantKey),
    refunderShare: sc.bjToBytes64(terms.refunderShare),
    refunderKey: sc.bjToBytes64(terms.refunderKey),
    codeHash: sc.toBytes32(terms.codeHash),
    refundSlot: terms.refundSlot,
    lateClaimSlot: terms.lateClaimSlot,
    refundOwner: sc.toBytes32(terms.refundOwner),
    feeBps: terms.feeBps,
  };
}
