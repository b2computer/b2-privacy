// Raw transactions as the RPC returns them (public chain data only), shared
// by history and the tree mirror through one cache.
import type { Signature } from "@solana/kit";
import type { B2Connection } from "./connection.js";
import { B2Error } from "./errors.js";
import type { TransactionCache } from "./txcache.js";

export const RAW_RECORD_VERSION = 2;

export interface RawInstruction {
  readonly programIdIndex: number;
  readonly accounts: readonly number[];
  /** base58, as the RPC's JSON encoding gives it. */
  readonly data: string;
  readonly stackHeight: number;
}

export interface RawTransactionRecord {
  readonly version: typeof RAW_RECORD_VERSION;
  readonly signature: string;
  readonly slot: string;
  readonly err: unknown;
  readonly accountKeys: readonly string[];
  readonly instructions: readonly RawInstruction[];
  readonly innerInstructions: readonly { readonly index: number; readonly instructions: readonly RawInstruction[] }[];
}

interface RpcInstruction {
  programIdIndex: number | bigint;
  accounts: readonly (number | bigint)[];
  data: string;
  stackHeight?: number | bigint | null;
}

const instruction = (entry: RpcInstruction, height: number): RawInstruction => ({
  programIdIndex: Number(entry.programIdIndex),
  accounts: entry.accounts.map(Number),
  data: entry.data,
  stackHeight: entry.stackHeight === undefined || entry.stackHeight === null ? height : Number(entry.stackHeight),
});

/** `getTransaction` in JSON encoding, reduced to the public fields history and the mirror read. */
export async function fetchRawTransaction(conn: B2Connection, signature: Signature): Promise<RawTransactionRecord> {
  const fetched = await conn.client.solanaRpc.getTransaction(signature, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send();
  if (fetched === null) throw new B2Error("TRANSACTION_NOT_FOUND", "sdk", "a transaction is not on chain", { details: { signature } });
  return rawRecordFrom(signature, fetched as unknown as RpcTransaction);
}

/** A `getTransaction` answer (JSON encoding), as the RPC client or plain JSON-RPC gives it. */
export interface RpcTransaction {
  readonly slot: number | bigint;
  readonly transaction: { readonly message: unknown };
  readonly meta: unknown;
}

/**
 * The record of `signature` from its `getTransaction` answer: the form the
 * transaction cache, the snapshots and the delta feed hold, its keys in this
 * order, so `JSON.stringify` of it is the record's canonical text.
 */
export function rawRecordFrom(signature: string, fetched: RpcTransaction): RawTransactionRecord {
  const message = fetched.transaction.message as { accountKeys: string[]; instructions: RpcInstruction[] };
  const meta = fetched.meta as {
    err: unknown;
    loadedAddresses?: { writable: string[]; readonly: string[] } | null;
    innerInstructions?: { index: number | bigint; instructions: RpcInstruction[] }[] | null;
  } | null;
  const loaded = meta?.loadedAddresses;
  return {
    version: RAW_RECORD_VERSION,
    signature,
    slot: fetched.slot.toString(),
    err: meta?.err === undefined || meta?.err === null ? null : JSON.parse(JSON.stringify(meta.err, (_, value) => (typeof value === "bigint" ? value.toString() : value))),
    accountKeys: [...message.accountKeys, ...(loaded?.writable ?? []), ...(loaded?.readonly ?? [])],
    instructions: message.instructions.map((entry) => instruction(entry, 1)),
    innerInstructions: (meta?.innerInstructions ?? []).map((group) => ({ index: Number(group.index), instructions: group.instructions.map((entry) => instruction(entry, 2)) })),
  };
}

/** Bounded concurrency for fetching uncached transactions from RPC. */
const FETCH_CONCURRENCY = 4;

/**
 * The records of `signatures`, from the cache or fetched with bounded
 * concurrency (`refresh` fetches every one again and overwrites the cache),
 * returned in `signatures` order. A record from an older format is fetched again.
 */
/**
 * Like `readRawTransactions`, returning the raw JSON text of each record directly
 * without re-serializing cached entries (avoids 40,000+ JSON round-trips on full builds).
 */
export async function readRawTransactionTexts(
  conn: B2Connection,
  cache: TransactionCache,
  signatures: readonly Signature[],
  options: Readonly<{ refresh?: boolean; onFetched?: (fetched: number, missing: number) => void }> = {},
): Promise<string[]> {
  const resolved = new Map<string, string>();
  const missing: Signature[] = [];
  for (const signature of signatures) {
    if (!options.refresh) {
      const cached = await cache.get(signature);
      if (cached !== undefined && cached.includes('"version":2')) {
        resolved.set(signature, cached);
        continue;
      }
    }
    missing.push(signature);
  }
  if (missing.length > 0) {
    let cursor = 0;
    let fetched = 0;
    options.onFetched?.(0, missing.length);
    const worker = async () => {
      for (;;) {
        const index = cursor++;
        if (index >= missing.length) return;
        const signature = missing[index]!;
        const text = JSON.stringify(await fetchRawTransaction(conn, signature));
        await cache.put(signature, text);
        resolved.set(signature, text);
        options.onFetched?.(++fetched, missing.length);
      }
    };
    await Promise.all(Array.from({ length: Math.min(FETCH_CONCURRENCY, missing.length) }, () => worker()));
  }
  return signatures.map((signature) => resolved.get(signature)!);
}

export async function readRawTransactions(
  conn: B2Connection,
  cache: TransactionCache,
  signatures: readonly Signature[],
  options: Readonly<{ refresh?: boolean }> = {},
): Promise<Map<string, RawTransactionRecord>> {
  const resolved = new Map<string, RawTransactionRecord>();
  const missing: Signature[] = [];
  for (const signature of signatures) {
    if (!options.refresh) {
      const cached = await cache.get(signature);
      const parsed = cached === undefined ? undefined : (JSON.parse(cached) as Partial<RawTransactionRecord>);
      if (parsed?.version === RAW_RECORD_VERSION) {
        resolved.set(signature, parsed as RawTransactionRecord);
        continue;
      }
    }
    missing.push(signature);
  }
  if (missing.length > 0) {
    let cursor = 0;
    const worker = async () => {
      for (;;) {
        const index = cursor++;
        if (index >= missing.length) return;
        const signature = missing[index]!;
        const record = await fetchRawTransaction(conn, signature);
        await cache.put(signature, JSON.stringify(record));
        resolved.set(signature, record);
      }
    };
    await Promise.all(Array.from({ length: Math.min(FETCH_CONCURRENCY, missing.length) }, () => worker()));
  }
  const out = new Map<string, RawTransactionRecord>();
  for (const signature of signatures) out.set(signature, resolved.get(signature)!);
  return out;
}
