// Milestone 6 test 3: views of a transaction that must not depend on its
// asset, and milestone 4's two byte-correlation gates over pairs.
import { getAddressComparator, getBase58Encoder } from "@solana/kit";
import { rawBytes, type Evidence } from "./evidence.js";

export const WINDOW = 16;
/** A window is rare when fewer than this share of the population contains it. */
export const RARE = 0.1;
export const MIN_VARYING = 4;
export const ALPHA = 0.001;

const base58Bytes = (text: string): Uint8Array => new Uint8Array(getBase58Encoder().encode(text));
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

interface InnerGroup {
  readonly index: number;
  readonly instructions: readonly { readonly programIdIndex: number; readonly accounts: readonly number[]; readonly data: string }[];
}

function innerGroups(entry: Evidence): readonly InnerGroup[] {
  return (entry.innerInstructions as InnerGroup[] | null) ?? [];
}

/** How many of the transactions name each address anywhere in their account list. */
export function addressCounts(entries: readonly Evidence[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const entry of entries) for (const address of new Set(entry.accounts.map((account) => account.address))) counts.set(address, (counts.get(address) ?? 0) + 1);
  return counts;
}

/**
 * Every outer and inner instruction as `program | accounts`, in order. An
 * address that only this transaction names is a per-transaction address and
 * becomes `P<n>`, numbered by first appearance; every other address stays.
 */
export function instructionView(entry: Evidence, counts: ReadonlyMap<string, number>): { lines: string[]; order: string[] } {
  const keys = entry.accounts.map((account) => account.address);
  const placeholders = new Map<string, string>();
  const order: string[] = [];
  const name = (address: string): string => {
    if (!order.includes(address)) order.push(address);
    if ((counts.get(address) ?? 0) > 1) return address;
    if (!placeholders.has(address)) placeholders.set(address, `P${placeholders.size}`);
    return placeholders.get(address)!;
  };
  const lines: string[] = [];
  entry.instructions.forEach((instruction, index) => {
    lines.push(`${index} ${name(instruction.programId)} | ${instruction.accounts.map(name).join(",")}`);
    for (const group of innerGroups(entry).filter((inner) => inner.index === index)) {
      group.instructions.forEach((inner, position) => {
        lines.push(`${index}.${position} ${name(keys[inner.programIdIndex]!)} | ${inner.accounts.map((at) => name(keys[at]!)).join(",")}`);
      });
    }
  });
  for (const address of keys) if (!order.includes(address)) order.push(address);
  return { lines, order };
}

/** Data length of every outer and inner instruction, in order. */
export function dataLengths(entry: Evidence): string[] {
  const lengths: string[] = [];
  entry.instructions.forEach((instruction, index) => {
    lengths.push(`${index}:${instruction.dataLength}`);
    for (const group of innerGroups(entry).filter((inner) => inner.index === index)) {
      group.instructions.forEach((inner, position) => lengths.push(`${index}.${position}:${base58Bytes(inner.data).length}`));
    }
  });
  return lengths;
}

export function strippedLogs(entry: Evidence): string[] {
  return entry.logs.map((line) => line.replace(/\d+/g, "#"));
}

/**
 * The message's account order recomputed with one rule (`@solana/kit`'s):
 * the fee payer, then signers before non-signers, then writable before
 * read-only, then by `getAddressComparator()`. Roles come from the header.
 */
export function messageOrder(entry: Evidence): { matches: boolean; observed: string[]; recomputed: string[] } {
  const observed = entry.accounts.map((account) => account.address);
  const [payer, ...rest] = entry.accounts;
  const compare = getAddressComparator();
  const recomputed = [
    payer!.address,
    ...[...rest]
      .sort((left, right) => (left.signer !== right.signer ? (left.signer ? -1 : 1) : left.writable !== right.writable ? (left.writable ? -1 : 1) : compare(left.address, right.address)))
      .map((account) => account.address),
  ];
  return { matches: recomputed.every((address, index) => address === observed[index]), observed, recomputed };
}

/** Lamport change of each account, in the instruction view's order of first appearance. */
export function lamportChanges(entry: Evidence, order: readonly string[]): number[] {
  const byAddress = new Map(entry.accounts.map((account) => [account.address, (account.postLamports ?? 0) - (account.preLamports ?? 0)]));
  return order.map((address) => byAddress.get(address) ?? 0);
}

export function overlap(a: readonly number[], b: readonly number[]): boolean {
  return a.length > 0 && b.length > 0 && Math.min(...a) <= Math.max(...b) && Math.min(...b) <= Math.max(...a);
}

/** True if the bytes or text contain the mint's 32 bytes, any 16-byte window of them, or its base58 form. */
export function containsMint(haystack: Uint8Array | string, mint: string): boolean {
  const needle = Buffer.from(base58Bytes(mint));
  const buffer = Buffer.from(haystack);
  if (buffer.includes(Buffer.from(mint))) return true;
  for (let start = 0; start + WINDOW <= needle.length; start++) if (buffer.includes(needle.subarray(start, start + WINDOW))) return true;
  return false;
}

/** The blockhash and every signature, found by value, are masked out of the windows. */
export function maskOf(entry: Evidence, bytes: Uint8Array): Uint8Array {
  const masked = new Uint8Array(bytes.length);
  const buffer = Buffer.from(bytes);
  for (const needle of [base58Bytes((entry.message as { recentBlockhash: string }).recentBlockhash), ...entry.signatures.map(base58Bytes)]) {
    for (let at = buffer.indexOf(needle); at >= 0; at = buffer.indexOf(needle, at + 1)) masked.fill(1, at, at + needle.length);
  }
  return masked;
}

export interface GateTx {
  readonly id: string;
  readonly label: string;
  readonly group: string;
  readonly bytes: Uint8Array;
  readonly masked: Uint8Array;
}

export function gateTx(entry: Evidence, group: string, bytes: Uint8Array = rawBytes(entry)): GateTx {
  return { id: entry.signature, label: entry.label, group, bytes, masked: maskOf(entry, rawBytes(entry)) };
}

export interface GateResult {
  readonly threshold: number;
  readonly gate1: { readonly hits: readonly { a: string; b: string; window: string; varying: number }[] };
  readonly gate2: { readonly n: number; readonly k: number; readonly p0: number; readonly diffN: number; readonly diffK: number; readonly probability: number; readonly sharingPairs: readonly string[] };
  /** Evidence only: pairs that share a rare window with at least `WEAK_VARYING` varying bytes, related (same group) and unrelated. */
  readonly weak: { readonly minVarying: number; readonly relatedN: number; readonly relatedK: number; readonly unrelatedN: number; readonly unrelatedK: number };
}

/** The weak-link count's threshold: a rare shared window with at least this many varying bytes. */
export const WEAK_VARYING = 2;

/** P(X >= k) for X ~ Binomial(n, p). */
export function binomialTail(k: number, n: number, p: number): number {
  if (k <= 0) return 1;
  if (p <= 0) return 0;
  if (p >= 1) return 1;
  const logChoose = (m: number, x: number) => {
    let total = 0;
    for (let i = 1; i <= x; i++) total += Math.log(m - x + i) - Math.log(i);
    return total;
  };
  let sum = 0;
  for (let x = k; x <= n; x++) sum += Math.exp(logChoose(n, x) + x * Math.log(p) + (n - x) * Math.log(1 - p));
  return Math.min(1, sum);
}

/**
 * Milestone 4's gates over pairs of a population split into groups (assets).
 * Gate 1: rare windows shared by a same-group pair with at least
 * `MIN_VARYING` varying bytes (a byte is fixed when a common window covers
 * it). Gate 2: k of n same-group pairs share a rare window; p0 is the share
 * of different-group pairs that do; P(X >= k | n, p0).
 */
export function gates(txs: readonly GateTx[]): GateResult {
  const starts = new Map<string, Map<string, number[]>>();
  for (const tx of txs) {
    const map = new Map<string, number[]>();
    for (let start = 0; start + WINDOW <= tx.bytes.length; start++) {
      if (tx.masked.subarray(start, start + WINDOW).some((flag) => flag === 1)) continue;
      const key = hex(tx.bytes.subarray(start, start + WINDOW));
      map.set(key, [...(map.get(key) ?? []), start]);
    }
    starts.set(tx.id, map);
  }
  const counts = new Map<string, number>();
  for (const map of starts.values()) for (const key of map.keys()) counts.set(key, (counts.get(key) ?? 0) + 1);
  const threshold = RARE * txs.length;
  const varying = new Map<string, Uint8Array>();
  for (const tx of txs) {
    const flags = new Uint8Array(tx.bytes.length).fill(1);
    for (const [key, offsets] of starts.get(tx.id)!) if ((counts.get(key) ?? 0) >= threshold) for (const offset of offsets) flags.fill(0, offset, offset + WINDOW);
    varying.set(tx.id, flags);
  }
  const rareShared = (a: string, b: string) => [...starts.get(a)!.keys()].filter((key) => (counts.get(key) ?? 0) < threshold && starts.get(b)!.has(key));
  const varyingAt = (id: string, offset: number) => varying.get(id)!.subarray(offset, offset + WINDOW).reduce((sum, flag) => sum + flag, 0);
  const hits: { a: string; b: string; window: string; varying: number }[] = [];
  const sharingPairs: string[] = [];
  let n = 0;
  let k = 0;
  let diffN = 0;
  let diffK = 0;
  let weakRelated = 0;
  let weakUnrelated = 0;
  const weakly = (a: GateTx, shared: readonly string[]) => shared.some((window) => Math.max(...starts.get(a.id)!.get(window)!.map((offset) => varyingAt(a.id, offset))) >= WEAK_VARYING);
  for (let i = 0; i < txs.length; i++) {
    for (let j = i + 1; j < txs.length; j++) {
      const [a, b] = [txs[i]!, txs[j]!];
      const shared = rareShared(a.id, b.id);
      if (weakly(a, shared)) {
        if (a.group === b.group) weakRelated++;
        else weakUnrelated++;
      }
      if (a.group !== b.group) {
        diffN++;
        if (shared.length > 0) diffK++;
        continue;
      }
      n++;
      if (shared.length === 0) continue;
      k++;
      sharingPairs.push(`${a.label}~${b.label}`);
      for (const window of shared) {
        const count = Math.max(...starts.get(a.id)!.get(window)!.map((offset) => varyingAt(a.id, offset)));
        if (count >= MIN_VARYING) hits.push({ a: a.label, b: b.label, window, varying: count });
      }
    }
  }
  const p0 = diffN === 0 ? 0 : diffK / diffN;
  return {
    threshold,
    gate1: { hits },
    gate2: { n, k, p0, diffN, diffK, probability: binomialTail(k, n, p0), sharingPairs },
    weak: { minVarying: WEAK_VARYING, relatedN: n, relatedK: weakRelated, unrelatedN: diffN, unrelatedK: weakUnrelated },
  };
}

/**
 * Where each vault output's commitment ends in the raw bytes: its last 2
 * bytes sit right before the owner tag (0, then the vault PDA's 32 bytes).
 */
export function commitmentTails(entry: Evidence, vaultTag: string): number[] {
  const bytes = Buffer.from(rawBytes(entry));
  const pda = Buffer.from(base58Bytes(vaultTag));
  const tails: number[] = [];
  for (const output of entry.shielded.flatMap((event) => event.outputs)) {
    if (output.ownerTag !== vaultTag) continue;
    const at = bytes.indexOf(Buffer.from(output.hash, "hex"));
    if (at >= 0 && bytes[at + 32] === 0 && bytes.subarray(at + 33, at + 65).equals(pda)) tails.push(at + 30);
  }
  return tails;
}
