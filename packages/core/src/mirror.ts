// A local mirror of the pool tree account's UTXO tree and nullifier tree.
// It is built only from chain-wide reads (the tree account and every
// transaction that wrote to it, in order), replayed by `vault-prover` with the
// pool's own tree code, and checked against the tree account's root history
// after every sync. Spends prove inclusion and non-inclusion from it, so no
// request names the coin being spent.
import { lookup } from "node:dns/promises";
import { compressProof, type MerkleProof, type NonInclusionProof, type ProofAuthority, type SpendProof } from "@heliuslabs/spr/client";
import { assemble } from "@heliuslabs/spr/internal";
import { bytes16, bytes32, X25519PublicKey } from "@heliuslabs/spr/keypair";
import type { IndexedShieldedTransaction, SppProofInputs } from "@heliuslabs/spr/transaction";
import type { TransactInstructionData } from "@heliuslabs/spr/interface";
import { readFile, writeFile } from "node:fs/promises";
import { getAddressDecoder, getAddressEncoder, getBase58Encoder, type Address, type Signature } from "@solana/kit";
import type { B2Connection } from "./connection.js";
import { B2Error } from "./errors.js";
import { readRawTransactionTexts, readRawTransactions, type RawInstruction, type RawTransactionRecord } from "./rawtx.js";
import { MemoryTransactionCache, type TransactionCache } from "./txcache.js";
import { callVaultHelper, type VaultArtifacts } from "./vault/helper.js";

const SHIELDED_POOL = "ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW";
/** `treeType` in a proof's context, as the indexer reports it for this pool's trees. */
export const STATE_TREE_TYPE = 1;
export const NULLIFIER_TREE_TYPE = 2;
/** How often a sync whose transactions end before the account's state reads again. */
const BEHIND_RETRIES = 8;

const base58Bytes = (text: string): Uint8Array => new Uint8Array(getBase58Encoder().encode(text));
const addressBytes = (value: string): Uint8Array => new Uint8Array(getAddressEncoder().encode(value as Address));

export interface MirrorQuery {
  /** Output commitments to prove included. */
  readonly leaves?: readonly Uint8Array[];
  /** Values to prove absent from the nullifier tree. */
  readonly values?: readonly Uint8Array[];
  /** Also return every leaf and queued nullifier. */
  readonly trees?: boolean;
}

/** One general event (deposit, transact or merge) of a tree transaction, in the SDK's indexed form, rebuilt locally. */
export interface ChainShieldedTransaction extends IndexedShieldedTransaction {
  readonly kind: "deposit" | "transact" | "merge";
  readonly splTransfers: readonly Readonly<{ isDeposit: boolean; amount: bigint; asset?: Uint8Array }>[];
}

/** Where a signature stands in the tree's listing after the latest sync. */
export type ListedStatus = "landed" | "failed" | undefined;

export const SNAPSHOT_FORMAT = "tree-mirror-snapshot";
export const SNAPSHOT_VERSION = 1;

export interface SnapshotImport {
  readonly accepted: boolean;
  /** Why the snapshot was rejected (`SNAPSHOT_REJECTED`); the mirror was then rebuilt from the chain. */
  readonly rejection?: B2Error;
  readonly state: MirrorState;
  /** Transactions the snapshot held, and those fetched to reach the tip (or to rebuild). */
  readonly fromSnapshot: number;
}

export interface MirrorInclusion {
  readonly leaf: Uint8Array;
  readonly leafIndex: bigint;
  readonly path: readonly Uint8Array[];
  readonly root: Uint8Array;
  readonly rootIndex: number;
  readonly rootSeq: bigint;
}

export interface MirrorNonInclusion {
  readonly value: Uint8Array;
  readonly spent: boolean;
  readonly inTree: boolean;
  readonly queued: boolean;
  readonly lowElement: Uint8Array;
  readonly lowElementIndex: bigint;
  readonly highElement: Uint8Array;
  readonly highElementIndex: bigint;
  readonly path: readonly Uint8Array[];
  readonly root: Uint8Array;
  readonly rootIndex: number;
  readonly rootSeq: bigint;
}

export interface MirrorState {
  readonly status: "match" | "behind" | "mismatch";
  readonly detail: string;
  readonly utxo: Readonly<{ mirrorRoot: Uint8Array; chainRoot: Uint8Array; mirrorNextIndex: number; chainNextIndex: number; rootIndex: number; rootSlot: number; historyEqual: boolean }>;
  readonly nullifier: Readonly<{ mirrorRoot: Uint8Array; chainRoot: Uint8Array; mirrorNextIndex: number; chainNextIndex: number; mirrorSequence: number; chainSequence: number; queued: number; chainQueueNextIndex: number; rootIndex: number; historyEqual: boolean; batchUpdates: number }>;
  readonly inclusion: readonly (MirrorInclusion | null)[];
  readonly nonInclusion: readonly MirrorNonInclusion[];
  readonly counts: Readonly<{ transactions: number; outputEvents: number; outputs: number; nullifiers: number; batchUpdates: number }>;
  /** With `trees`: every leaf in leaf order and every queued nullifier in queue order. */
  readonly trees?: Readonly<{ leaves: readonly Uint8Array[]; queue: readonly Uint8Array[] }>;
  /** True when this sync dropped the cached transactions and read them all again. */
  readonly rebuilt: boolean;
  /** Raw transactions fetched by this sync (the rest came from the cache). */
  readonly fetched: number;
}

interface HelperIx {
  programId: Uint8Array;
  accounts: Uint8Array[];
  data: Uint8Array;
  stackHeight: number;
}

/** A transaction's instructions with their inner instructions, accounts resolved to addresses. */
export function instructionGroups(record: RawTransactionRecord): { outer: HelperIx; inner: HelperIx[] }[] {
  const keys = record.accountKeys.map(addressBytes);
  const ix = (entry: RawInstruction): HelperIx => ({
    programId: keys[entry.programIdIndex]!,
    accounts: entry.accounts.map((index) => keys[index]!),
    data: base58Bytes(entry.data),
    stackHeight: entry.stackHeight,
  });
  return record.instructions.map((outer, index) => ({ outer: ix(outer), inner: (record.innerInstructions.find((group) => group.index === index)?.instructions ?? []).map(ix) }));
}

const toBigint = (value: unknown): bigint => (typeof value === "bigint" ? value : BigInt(value as number));

function decodeState(response: Record<string, unknown>, rebuilt: boolean, fetched: number): MirrorState {
  const bytes = (value: unknown) => new Uint8Array(value as Uint8Array);
  const inclusion = (response["inclusion"] as (Record<string, unknown> | null)[]).map((entry) =>
    entry === null
      ? null
      : { leaf: bytes(entry["leaf"]), leafIndex: toBigint(entry["leafIndex"]), path: (entry["path"] as Uint8Array[]).map(bytes), root: bytes(entry["root"]), rootIndex: Number(entry["rootIndex"]), rootSeq: toBigint(entry["rootSeq"]) },
  );
  const nonInclusion = (response["nonInclusion"] as Record<string, unknown>[]).map((entry) => ({
    value: bytes(entry["value"]),
    spent: entry["spent"] === true,
    inTree: entry["inTree"] === true,
    queued: entry["queued"] === true,
    lowElement: bytes(entry["lowElement"]),
    lowElementIndex: toBigint(entry["lowElementIndex"]),
    highElement: bytes(entry["highElement"]),
    highElementIndex: toBigint(entry["highElementIndex"]),
    path: (entry["path"] as Uint8Array[]).map(bytes),
    root: bytes(entry["root"]),
    rootIndex: Number(entry["rootIndex"]),
    rootSeq: toBigint(entry["rootSeq"]),
  }));
  const numbers = (value: unknown) => Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, entry]) => [key, entry instanceof Uint8Array ? new Uint8Array(entry) : typeof entry === "bigint" ? Number(entry) : entry]));
  const trees = response["trees"] as { leaves: Uint8Array[]; queue: Uint8Array[] } | null | undefined;
  return {
    ...(trees ? { trees: { leaves: trees.leaves.map(bytes), queue: trees.queue.map(bytes) } } : {}),
    status: response["status"] as MirrorState["status"],
    detail: response["detail"] as string,
    utxo: numbers(response["utxo"]) as MirrorState["utxo"],
    nullifier: numbers(response["nullifier"]) as MirrorState["nullifier"],
    inclusion,
    nonInclusion,
    counts: numbers(response["counts"]) as MirrorState["counts"],
    rebuilt,
    fetched,
  };
}

interface Listed {
  readonly signature: Signature;
  readonly ok: boolean;
  readonly slot: bigint;
}

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const HEX32 = /^[0-9a-f]{64}$/;
/** Transactions per `events` call to the helper. */
const EVENT_CHUNK = 5_000;

/** Offsets in the tree account (`spr-tree`'s `repr(C)` layout): the header, then the state tree, then the nullifier tree. */
const UTXO_OFFSET = 72;
const UTXO_HISTORY_OFFSET = UTXO_OFFSET + 56 + 32 * 32;
const UTXO_HISTORY_BYTES = 500 * 32;
const NULLIFIER_OFFSET = UTXO_OFFSET + 17080;
const NULLIFIER_ROOTS_OFFSET = NULLIFIER_OFFSET + 80;
const NULLIFIER_ROOTS_COUNT = 100;
const NULLIFIER_ROOTS_BYTES = NULLIFIER_ROOTS_COUNT * 32;
const CHECKPOINT_MAGIC = "MIRRCHKP";
const CHECKPOINT_REPLICA_OFFSET = 12;

/**
 * Compares an on-chain `TreeAccount` directly against the replica embedded in
 * a persisted `checkpoint` when zero new transactions were listed, without
 * spawning `vault-prover`. Checks both roots, all 500 UTXO root-history
 * entries, all 100 nullifier root-history entries, and every sequence/index.
 */
function checkCheckpointAtTip(chainBytes: Buffer, checkpoint: Uint8Array): Record<string, unknown> | undefined {
  const countsOffset = CHECKPOINT_REPLICA_OFFSET + chainBytes.length;
  if (checkpoint.length < countsOffset + 48 || chainBytes.length < NULLIFIER_ROOTS_OFFSET + NULLIFIER_ROOTS_BYTES) return undefined;
  const cpBuf = Buffer.from(checkpoint.buffer, checkpoint.byteOffset, checkpoint.byteLength);
  if (cpBuf.subarray(0, 8).toString("utf8") !== CHECKPOINT_MAGIC || cpBuf.readUInt32LE(8) !== 1) return undefined;
  const replica = cpBuf.subarray(CHECKPOINT_REPLICA_OFFSET, countsOffset);

  const mUtxoNext = replica.readBigUInt64LE(UTXO_OFFSET);
  const cUtxoNext = chainBytes.readBigUInt64LE(UTXO_OFFSET);
  const mUtxoRoot = new Uint8Array(replica.subarray(UTXO_OFFSET + 8, UTXO_OFFSET + 40));
  const cUtxoRoot = new Uint8Array(chainBytes.subarray(UTXO_OFFSET + 8, UTXO_OFFSET + 40));
  const mUtxoCursor = replica.readUInt16LE(UTXO_OFFSET + 40);
  const cUtxoCursor = chainBytes.readUInt16LE(UTXO_OFFSET + 40);
  const mUtxoLen = replica.readUInt16LE(UTXO_OFFSET + 42);
  const cUtxoLen = chainBytes.readUInt16LE(UTXO_OFFSET + 42);
  const mUtxoSlot = replica.readBigUInt64LE(UTXO_OFFSET + 48);
  const cUtxoSlot = chainBytes.readBigUInt64LE(UTXO_OFFSET + 48);
  const utxoHistoryEqual =
    mUtxoCursor === cUtxoCursor &&
    mUtxoLen === cUtxoLen &&
    mUtxoSlot === cUtxoSlot &&
    replica.subarray(UTXO_HISTORY_OFFSET, UTXO_HISTORY_OFFSET + UTXO_HISTORY_BYTES).equals(chainBytes.subarray(UTXO_HISTORY_OFFSET, UTXO_HISTORY_OFFSET + UTXO_HISTORY_BYTES));

  const mNSeq = replica.readBigUInt64LE(NULLIFIER_OFFSET);
  const cNSeq = chainBytes.readBigUInt64LE(NULLIFIER_OFFSET);
  const mNNext = replica.readBigUInt64LE(NULLIFIER_OFFSET + 8);
  const cNNext = chainBytes.readBigUInt64LE(NULLIFIER_OFFSET + 8);
  const mNQueueNext = replica.readBigUInt64LE(NULLIFIER_OFFSET + 56);
  const cNQueueNext = chainBytes.readBigUInt64LE(NULLIFIER_OFFSET + 56);
  const mNCur = replica.readBigUInt64LE(NULLIFIER_OFFSET + 72);
  const cNCur = chainBytes.readBigUInt64LE(NULLIFIER_OFFSET + 72);

  const mLatest = (Number(mNCur) + NULLIFIER_ROOTS_COUNT - 1) % NULLIFIER_ROOTS_COUNT;
  const cLatest = (Number(cNCur) + NULLIFIER_ROOTS_COUNT - 1) % NULLIFIER_ROOTS_COUNT;
  const mNRoot = new Uint8Array(replica.subarray(NULLIFIER_ROOTS_OFFSET + mLatest * 32, NULLIFIER_ROOTS_OFFSET + (mLatest + 1) * 32));
  const cNRoot = new Uint8Array(chainBytes.subarray(NULLIFIER_ROOTS_OFFSET + cLatest * 32, NULLIFIER_ROOTS_OFFSET + (cLatest + 1) * 32));
  const nHistoryEqual =
    mNCur === cNCur &&
    replica.subarray(NULLIFIER_ROOTS_OFFSET, NULLIFIER_ROOTS_OFFSET + NULLIFIER_ROOTS_BYTES).equals(chainBytes.subarray(NULLIFIER_ROOTS_OFFSET, NULLIFIER_ROOTS_OFFSET + NULLIFIER_ROOTS_BYTES));

  const behind: string[] = [];
  if (mUtxoNext < cUtxoNext) behind.push(`state tree: ${mUtxoNext} of ${cUtxoNext} leaves`);
  if (mNQueueNext < cNQueueNext) behind.push(`nullifier queue: ${mNQueueNext - 1n} of ${cNQueueNext - 1n} values`);
  if (mNSeq < cNSeq) behind.push(`nullifier tree: ${mNSeq} of ${cNSeq} batch updates`);

  const utxoOk = Buffer.from(mUtxoRoot).equals(Buffer.from(cUtxoRoot)) && mUtxoNext === cUtxoNext && utxoHistoryEqual;
  const nullifierOk = Buffer.from(mNRoot).equals(Buffer.from(cNRoot)) && mNNext === cNNext && mNSeq === cNSeq && mNQueueNext === cNQueueNext && nHistoryEqual;
  const status = behind.length > 0 ? "behind" : utxoOk && nullifierOk ? "match" : "mismatch";
  const detail = behind.length > 0 ? behind.join("; ") : status === "match" ? "" : `state tree equal: ${utxoOk}; nullifier tree equal: ${nullifierOk}`;

  const transactions = cpBuf.readBigUInt64LE(countsOffset);
  const outputEvents = cpBuf.readBigUInt64LE(countsOffset + 8);
  const outputs = cpBuf.readBigUInt64LE(countsOffset + 16);
  const nullifiers = cpBuf.readBigUInt64LE(countsOffset + 24);
  const batchUpdates = cpBuf.readBigUInt64LE(countsOffset + 32);
  const appliedUpdates = cpBuf.readBigUInt64LE(countsOffset + 40);
  const queued = mNQueueNext > mNNext ? mNQueueNext - mNNext : 0n;

  return {
    status,
    detail,
    utxo: {
      mirrorRoot: mUtxoRoot,
      chainRoot: cUtxoRoot,
      mirrorNextIndex: mUtxoNext,
      chainNextIndex: cUtxoNext,
      rootIndex: cUtxoCursor,
      rootSlot: cUtxoSlot,
      historyEqual: utxoHistoryEqual,
    },
    nullifier: {
      mirrorRoot: mNRoot,
      chainRoot: cNRoot,
      mirrorNextIndex: mNNext,
      chainNextIndex: cNNext,
      mirrorSequence: mNSeq,
      chainSequence: cNSeq,
      queued,
      chainQueueNextIndex: cNQueueNext,
      rootIndex: cLatest,
      historyEqual: nHistoryEqual,
      batchUpdates: appliedUpdates,
    },
    inclusion: [],
    nonInclusion: [],
    counts: {
      transactions,
      outputEvents,
      outputs,
      nullifiers,
      batchUpdates: batchUpdates > appliedUpdates ? batchUpdates : appliedUpdates,
    },
  };
}

/** A raw record with its keys in one fixed order, so equal chain data serializes to equal bytes. */
function canonicalRecord(record: RawTransactionRecord): RawTransactionRecord {
  const ix = (entry: RawInstruction): RawInstruction => ({ programIdIndex: entry.programIdIndex, accounts: [...entry.accounts], data: entry.data, stackHeight: entry.stackHeight });
  return {
    version: record.version,
    signature: record.signature,
    slot: record.slot,
    err: record.err ?? null,
    accountKeys: [...record.accountKeys],
    instructions: record.instructions.map(ix),
    innerInstructions: record.innerInstructions.map((group) => ({ index: group.index, instructions: group.instructions.map(ix) })),
  };
}

interface HelperEvent {
  kind: "deposit" | "transact" | "merge";
  inputs: { tree: Uint8Array; queueSeq: bigint | number; nullifier: Uint8Array }[];
  outputs: { viewTag: Uint8Array; utxoHash: Uint8Array; data: Uint8Array; leafIndex: bigint | number }[];
  messages: { viewTag: Uint8Array; data: Uint8Array }[];
  txViewingPk: Uint8Array;
  salt: Uint8Array;
  outputTree: Uint8Array;
  splTransfers: { isDeposit: boolean; amount: bigint | number; asset: Uint8Array | null }[];
}

const zero = (bytes: Uint8Array) => bytes.every((byte) => byte === 0);

/** One transaction's events in the SDK's indexed form: what an indexer would return for its signature. */
function shieldedTransactions(conn: B2Connection, slot: string, signature: Signature, events: readonly HelperEvent[]): ChainShieldedTransaction[] {
  const decoder = getAddressDecoder();
  return events.map((event, eventIndex) => {
    let txViewingPublicKey: X25519PublicKey | undefined;
    if (!zero(event.txViewingPk)) {
      try {
        txViewingPublicKey = X25519PublicKey.fromBytes(new Uint8Array(event.txViewingPk));
      } catch {
        txViewingPublicKey = undefined;
      }
    }
    const tree = decoder.decode(event.outputTree);
    return Object.freeze({
      kind: event.kind,
      slot: BigInt(slot),
      txSignature: signature,
      eventIndex,
      ...(txViewingPublicKey === undefined ? {} : { txViewingPublicKey }),
      ...(zero(event.salt) ? {} : { salt: bytes16(new Uint8Array(event.salt)) }),
      outputSlots: event.outputs.map((output) => ({
        viewTag: bytes32(new Uint8Array(output.viewTag)),
        outputContext: { hash: bytes32(new Uint8Array(output.utxoHash)), tree, ...(tree === conn.client.tree ? { treeId: conn.client.treeId } : {}), leafIndex: BigInt(output.leafIndex) },
        payload: new Uint8Array(output.data),
      })),
      messages: event.messages.map((message) => ({ viewTag: bytes32(new Uint8Array(message.viewTag)), data: new Uint8Array(message.data) })),
      nullifiers: event.inputs.map((input) => bytes32(new Uint8Array(input.nullifier))),
      proofless: event.kind === "deposit",
      splTransfers: event.splTransfers.map((transfer) => ({ isDeposit: transfer.isDeposit, amount: BigInt(transfer.amount), ...(transfer.asset ? { asset: new Uint8Array(transfer.asset) } : {}) })),
    });
  });
}

function encodeRawRecords(records: readonly RawTransactionRecord[]): Uint8Array {
  return new Uint8Array(Buffer.from(records.map((record) => JSON.stringify(record)).join("\n"), "utf8"));
}

/** Every transaction's events from the pool's own parser, in `vault-prover`. */
export async function parseShieldedTransactions(conn: B2Connection, artifacts: VaultArtifacts, records: readonly RawTransactionRecord[]): Promise<ChainShieldedTransaction[][]> {
  const out: ChainShieldedTransaction[][] = [];
  for (let start = 0; start < records.length; start += EVENT_CHUNK) {
    const chunk = records.slice(start, start + EVENT_CHUNK);
    const response = (await callVaultHelper(artifacts, "events", {
      poolProgram: addressBytes(SHIELDED_POOL),
      rawTransactions: encodeRawRecords(chunk),
    })) as { transactions: { events: HelperEvent[]; undecodable: string[] }[] };
    response.transactions.forEach((tx, position) => {
      const record = chunk[position]!;
      out.push(shieldedTransactions(conn, record.slot, record.signature as Signature, tx.events));
    });
  }
  return out;
}

const rejected = (reason: string, cause?: unknown) => new B2Error("SNAPSHOT_REJECTED", "state", reason, cause === undefined ? {} : { cause });

/** The delta feed's transactions after a web snapshot: every listed one in chain order, and each successful one's record (canonical JSON) in that order. */
export interface WebFeed {
  readonly listing: readonly { readonly signature: string; readonly ok: boolean; readonly slot: string }[];
  readonly records: readonly string[];
}

/** A web snapshot as the helper decodes it (`decodeWebSnapshot`): checked against its own roots, not yet against the chain. */
export interface DecodedWebSnapshot {
  readonly tree: Uint8Array;
  readonly poolProgram: Uint8Array;
  readonly listing: readonly { readonly signature: string; readonly ok: boolean; readonly slot: string }[];
  /** One JSON record per successful listing entry, newline-separated. */
  readonly records: Uint8Array;
  readonly events: readonly { readonly events: readonly unknown[] }[];
  readonly checkpoint: Uint8Array;
}

/** Decodes a web snapshot with the vault helper (no network): what `TreeMirror.importWebSnapshot` then checks against the chain. */
export async function decodeWebSnapshot(artifacts: VaultArtifacts, bytes: Uint8Array): Promise<DecodedWebSnapshot> {
  return (await callVaultHelper(artifacts, "webSnapshotDecode", { bytes })) as DecodedWebSnapshot;
}

/** The snapshot file, as `TreeMirror.snapshot` writes it (see docs/SNAPSHOT_FORMAT.md). */
interface Snapshot {
  readonly format: typeof SNAPSHOT_FORMAT;
  readonly version: typeof SNAPSHOT_VERSION;
  readonly tree: string;
  readonly poolProgram: string;
  readonly position: { readonly signatures: number; readonly lastSignature: string | null; readonly lastSlot: string | null; readonly finalizedSlot?: string | null };
  readonly utxoTree: { readonly nextIndex: number; readonly root: string; readonly leaves: readonly string[] };
  readonly nullifierTree: { readonly nextIndex: number; readonly sequence: number; readonly root: string; readonly queue: readonly string[] };
  readonly listing: readonly { readonly signature: string; readonly ok: boolean; readonly slot: string }[];
  readonly transactions: readonly RawTransactionRecord[];
}

export class TreeMirror {
  readonly #conn: B2Connection;
  readonly #artifacts: VaultArtifacts;
  readonly #cache: TransactionCache;
  /** Every signature that touched the tree, oldest first. */
  #listed: Listed[] = [];
  #index = new Map<string, Listed>();
  /** Each successful transaction's events, parsed once. */
  readonly #events = new Map<string, readonly ChainShieldedTransaction[]>();
  /** Leaf hex -> signature that appended it, for checking spent inputs' cached records. */
  readonly #leafTx = new Map<string, Signature>();
  /** Binary tree checkpoint after `#listed.slice(0, #checkpointListedLen)`. */
  #checkpoint: Uint8Array | undefined;
  #checkpointListedLen = 0;
  #loaded = false;
  #syncing: Promise<MirrorState> | undefined;
  #treeReplays = 0;
  #incrementalReplays = 0;
  #fullReplays = 0;
  /** Hears a sync's progress fetching transactions it has not cached: `fetched` of `missing`. */
  onFetchProgress: ((fetched: number, missing: number) => void) | undefined;
  /**
   * Events of listed transactions from somewhere other than their raw records
   * (a version 2 web snapshot's scan parts): asked first for the ones the
   * mirror has not parsed, each by its listing position and signature.
   */
  eventSource: ((wanted: readonly { readonly position: number; readonly signature: string }[]) => Promise<ReadonlyMap<string, readonly unknown[]>>) | undefined;
  /**
   * When the stored state disagrees with the tree account: brings the mirror
   * back from a snapshot (the mirror is empty when it is called) instead of
   * replaying every transaction from the chain. Undefined when it could not.
   */
  recover: (() => Promise<MirrorState | undefined>) | undefined;
  #recovering = false;

  constructor(conn: B2Connection, artifacts: VaultArtifacts, cache: TransactionCache) {
    this.#conn = conn;
    this.#artifacts = artifacts;
    this.#cache = cache;
  }

  /** Total `vault-prover` `mirror` replays executed by this instance (`0` on a sync with nothing new). */
  get treeReplays(): number {
    return this.#treeReplays;
  }

  get incrementalReplays(): number {
    return this.#incrementalReplays;
  }

  get fullReplays(): number {
    return this.#fullReplays;
  }

  get listedCount(): number {
    return this.#listed.length;
  }

  get lastSignature(): Signature | undefined {
    return this.#listed.at(-1)?.signature;
  }

  signatureAt(index: number): Signature | undefined {
    return this.#listed[index]?.signature;
  }

  async #ensureLoaded(): Promise<void> {
    if (this.#loaded) return;
    this.#loaded = true;
    const saved = await this.#cache.loadMirrorState?.();
    if (!saved || saved.tree !== this.#conn.client.tree || saved.poolProgram !== SHIELDED_POOL) return;
    const listing: Listed[] = [];
    for (const entry of saved.listing) {
      if (typeof entry?.signature !== "string" || !SIGNATURE.test(entry.signature) || typeof entry.ok !== "boolean" || typeof entry.slot !== "string") return;
      listing.push({ signature: entry.signature as Signature, ok: entry.ok, slot: BigInt(entry.slot) });
    }
    this.#listed = listing;
    this.#index = new Map(listing.map((entry) => [entry.signature, entry]));
    this.#checkpoint = new Uint8Array(saved.checkpoint);
    this.#checkpointListedLen = listing.length;
  }

  #reset(listing: Listed[] = []): void {
    this.#listed = listing;
    this.#index = new Map(listing.map((entry) => [entry.signature, entry]));
    this.#events.clear();
    this.#leafTx.clear();
    this.#checkpoint = undefined;
    this.#checkpointListedLen = 0;
  }

  /** `fromScan`: events from the event source, with no cached raw record behind them, so their leaves are not checked against one. */
  #recordEvents(signature: Signature, slot: string, events: readonly HelperEvent[], fromScan = false): void {
    const built = shieldedTransactions(this.#conn, slot, signature, events);
    this.#events.set(signature, built);
    if (fromScan) return;
    for (const tx of built) {
      for (const out of tx.outputSlots) this.#leafTx.set(hex(out.outputContext.hash), signature);
    }
  }

  async #persistCheckpoint(): Promise<void> {
    if (!this.#checkpoint || this.#checkpointListedLen !== this.#listed.length) return;
    await this.#cache.saveMirrorState?.({
      version: 1,
      tree: this.#conn.client.tree,
      poolProgram: SHIELDED_POOL,
      listing: this.#listed.map((entry) => ({ signature: entry.signature, ok: entry.ok, slot: entry.slot.toString() })),
      checkpoint: this.#checkpoint,
    });
  }

  /** New signatures of the tree account, newest page first until the last one already listed. */
  async #list(): Promise<void> {
    const rpc = this.#conn.client.solanaRpc;
    const known = this.#listed.at(-1)?.signature;
    const fresh: Listed[] = [];
    let before: Signature | undefined;
    for (;;) {
      const page = await rpc.getSignaturesForAddress(this.#conn.client.tree, { commitment: "confirmed", limit: 1000, ...(before ? { before } : {}), ...(known ? { until: known } : {}) }).send();
      for (const entry of page) fresh.push({ signature: entry.signature, ok: entry.err === null, slot: entry.slot });
      if (page.length < 1000) break;
      before = page.at(-1)!.signature;
    }
    for (const entry of fresh.reverse()) {
      if (this.#index.has(entry.signature)) continue;
      this.#listed.push(entry);
      this.#index.set(entry.signature, entry);
    }
  }

  /** Checks that the cached transaction of any queried leaf still holds that leaf on disk. */
  async #verifyQueriedLeaves(leaves: readonly Uint8Array[] | undefined, store: TransactionCache): Promise<boolean> {
    if (!leaves || leaves.length === 0) return true;
    for (const leaf of leaves) {
      const leafHex = hex(leaf);
      const signature = this.#leafTx.get(leafHex);
      if (!signature) continue;
      const raw = await store.get(signature);
      if (!raw) return false;
      try {
        const parsed = JSON.parse(raw) as RawTransactionRecord;
        const parsedTxs = (await parseShieldedTransactions(this.#conn, this.#artifacts, [parsed]))[0] ?? [];
        if (!parsedTxs.some((tx) => tx.outputSlots.some((slot) => hex(slot.outputContext.hash) === leafHex))) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  async #compute(query: MirrorQuery, refresh: boolean, store: TransactionCache): Promise<{ response: Record<string, unknown>; fetched: number }> {
    await this.#list();
    if (!(await this.#verifyQueriedLeaves(query.leaves, store))) {
      return { response: { status: "mismatch", detail: "a cached transaction was altered", utxo: {}, nullifier: {}, inclusion: [], nonInclusion: [], counts: {} }, fetched: 0 };
    }
    const emptyQuery = !query.leaves?.length && !query.values?.length && !query.trees;
    const useIncremental = !refresh && this.#checkpoint !== undefined && this.#checkpointListedLen <= this.#listed.length;

    // Zero-tree-work fast path: nothing new listed and no proof/trees requested.
    if (useIncremental && this.#checkpointListedLen === this.#listed.length && emptyQuery) {
      const account = (await this.#conn.client.solanaRpc.getAccountInfo(this.#conn.client.tree, { encoding: "base64", commitment: "confirmed" }).send()).value;
      if (account === null) throw new B2Error("MIRROR_MISMATCH", "sdk", "the tree account does not exist");
      const checked = checkCheckpointAtTip(Buffer.from(account.data[0], "base64"), this.#checkpoint!);
      if (checked) return { response: checked, fetched: 0 };
      // Corrupted checkpoint header: clear and fall through to full replay.
      this.#checkpoint = undefined;
      this.#checkpointListedLen = 0;
    }

    let fetched = 0;
    const cache: TransactionCache = refresh
      ? store
      : {
          get: async (signature) => store.get(signature),
          put: async (signature, record) => {
            fetched++;
            await store.put(signature, record);
          },
        };

    const startListed = useIncremental && this.#checkpoint !== undefined ? this.#checkpointListedLen : 0;
    const deltaEntries = this.#listed.slice(startListed).filter((entry) => entry.ok);
    const signatures = deltaEntries.map((entry) => entry.signature);
    const rawTexts = await readRawTransactionTexts(this.#conn, cache, signatures, { refresh, ...(this.onFetchProgress ? { onFetched: this.onFetchProgress } : {}) });
    if (refresh) fetched = signatures.length;

    const account = (await this.#conn.client.solanaRpc.getAccountInfo(this.#conn.client.tree, { encoding: "base64", commitment: "confirmed" }).send()).value;
    if (account === null) throw new B2Error("MIRROR_MISMATCH", "sdk", "the tree account does not exist");

    const usingCheckpoint = startListed > 0 || (useIncremental && this.#checkpoint !== undefined);
    const response = (await callVaultHelper(this.#artifacts, "mirror", {
      treeAccount: new Uint8Array(Buffer.from(account.data[0], "base64")),
      tree: addressBytes(this.#conn.client.tree),
      poolProgram: addressBytes(SHIELDED_POOL),
      ...(rawTexts.length > 0 ? { rawTransactions: new Uint8Array(Buffer.from(rawTexts.join("\n"), "utf8")) } : { transactions: [] }),
      leaves: [...(query.leaves ?? [])],
      values: [...(query.values ?? [])],
      trees: query.trees === true,
      ...(usingCheckpoint && this.#checkpoint ? { checkpoint: this.#checkpoint } : {}),
      wantCheckpoint: true,
      wantEvents: rawTexts.length > 0,
    })) as Record<string, unknown>;

    this.#treeReplays++;
    if (usingCheckpoint) this.#incrementalReplays++;
    else this.#fullReplays++;

    const returnedEvents = response["events"] as { events: HelperEvent[]; undecodable: string[] }[] | undefined;
    if (returnedEvents && returnedEvents.length === deltaEntries.length) {
      deltaEntries.forEach((entry, pos) => this.#recordEvents(entry.signature, entry.slot.toString(), returnedEvents[pos]!.events));
    }
    if (response["checkpoint"] instanceof Uint8Array) {
      this.#checkpoint = new Uint8Array(response["checkpoint"]);
      this.#checkpointListedLen = this.#listed.length;
    }
    return { response, fetched };
  }

  async #settled(query: MirrorQuery, refresh: boolean, store: TransactionCache = this.#cache): Promise<{ response: Record<string, unknown>; fetched: number }> {
    let result = await this.#compute(query, refresh, store);
    for (let attempt = 0; attempt < BEHIND_RETRIES && result.response["status"] === "behind"; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 400));
      const next = await this.#compute(query, false, store);
      result = { response: next.response, fetched: result.fetched + next.fetched };
    }
    return result;
  }

  /** Drops everything (including any persisted checkpoint), then brings the mirror back through `recover` if set, else replays every tree transaction from the chain. */
  async #rebuild(query: MirrorQuery, earlier: number, firstDetail?: unknown): Promise<MirrorState> {
    this.#reset();
    await this.#cache.saveMirrorState?.(undefined);
    if (this.recover && !this.#recovering) {
      this.#recovering = true;
      let recovered: MirrorState | undefined;
      try {
        recovered = await this.recover();
      } finally {
        this.#recovering = false;
      }
      if (!recovered) throw new B2Error("SNAPSHOT_REJECTED", "state", "the stored tree state disagreed with the chain and no snapshot replaced it", { details: { first: firstDetail } });
      const emptyQuery = !query.leaves?.length && !query.values?.length && !query.trees;
      if (emptyQuery) return { ...recovered, rebuilt: true };
      const settled = await this.#settled(query, false);
      const state = decodeState(settled.response, true, settled.fetched);
      if (state.status !== "match") throw new B2Error("MIRROR_MISMATCH", "sdk", "the mirror's roots do not match the tree account after a recovery", { details: { status: state.status } });
      await this.#persistCheckpoint();
      return state;
    }
    const second = await this.#settled(query, true);
    const state = decodeState(second.response, true, earlier + second.fetched);
    if (state.status !== "match") {
      throw new B2Error("MIRROR_MISMATCH", "sdk", "the mirror's roots do not match the tree account after a rebuild", { details: { first: firstDetail, second: state.detail, status: state.status } });
    }
    await this.#persistCheckpoint();
    return state;
  }

  async #runSync(query: MirrorQuery): Promise<MirrorState> {
    await this.#ensureLoaded();
    let first: { response: Record<string, unknown>; fetched: number };
    try {
      first = await this.#settled(query, false);
    } catch (error) {
      // A stored checkpoint the helper cannot load is a stored state that disagrees.
      const unreadable = error instanceof B2Error && (error.code === "VAULT_HELPER_FAILED" || error.code === "PROGRAM_REQUIREMENT_FAILED") && this.#checkpoint !== undefined;
      if (!unreadable) throw error;
      return this.#rebuild(query, 0, error.message);
    }
    if (first.response["status"] === "match") {
      await this.#persistCheckpoint();
      return decodeState(first.response, false, first.fetched);
    }
    return this.#rebuild(query, first.fetched, first.response["detail"]);
  }

  /**
   * Syncs to the tip and checks both mirror roots against the tree account.
   * Concurrent empty-query syncs share the in-flight run. On any disagreement
   * it falls back to a full replay from genesis (`rebuilt: true`); if that
   * still differs it throws `MIRROR_MISMATCH`.
   */
  async sync(query: MirrorQuery = {}): Promise<MirrorState> {
    const emptyQuery = !query.leaves?.length && !query.values?.length && !query.trees;
    if (emptyQuery) {
      this.#syncing ??= this.#runSync({}).finally(() => {
        this.#syncing = undefined;
      });
      return this.#syncing;
    }
    await this.#syncing?.catch(() => undefined);
    return this.#runSync(query);
  }

  /** The slot of the newest transaction in the tree's listing as of the latest sync (0 when empty). */
  listedThrough(): bigint {
    return this.#listed.reduce((highest, entry) => (entry.slot > highest ? entry.slot : highest), 0n);
  }

  /** Whether `signature` is in the tree's listing as of the latest sync, and whether it succeeded there. */
  listedStatus(signature: string): ListedStatus {
    const entry = this.#index.get(signature);
    return entry === undefined ? undefined : entry.ok ? "landed" : "failed";
  }

  async #loadMissingEvents(signatures: readonly Signature[]): Promise<void> {
    let missing = signatures.filter((signature) => !this.#events.has(signature));
    if (missing.length === 0) return;
    if (this.eventSource) {
      const positions = new Map<string, number>();
      this.#listed.forEach((entry, position) => positions.set(entry.signature, position));
      const found = await this.eventSource(missing.map((signature) => ({ signature, position: positions.get(signature)! }))).catch(() => new Map<string, readonly unknown[]>());
      for (const signature of missing) {
        const events = found.get(signature);
        if (events) this.#recordEvents(signature, this.#index.get(signature)!.slot.toString(), events as HelperEvent[], true);
      }
      missing = missing.filter((signature) => !this.#events.has(signature));
      if (missing.length === 0) return;
    }
    const records = await readRawTransactions(this.#conn, this.#cache, missing);
    const ordered = missing.map((signature) => records.get(signature)!);
    const parsed = await parseShieldedTransactions(this.#conn, this.#artifacts, ordered);
    missing.forEach((signature, position) => {
      const built = parsed[position]!;
      this.#events.set(signature, built);
      for (const tx of built) {
        for (const out of tx.outputSlots) this.#leafTx.set(hex(out.outputContext.hash), signature);
      }
    });
  }

  /**
   * Incremental event stream for wallet note scanning: syncs the mirror, then
   * returns only the events of transactions listed at or after `cursor` (or all
   * transactions with `fullReset: true` when `cursor === 0`, out of range,
   * `expectedPrevSignature` differs, or the mirror rebuilt from genesis).
   */
  async shieldedTransactionsSince(
    cursor: number,
    expectedPrevSignature: string | null,
    fromSlot = 0n,
  ): Promise<{ transactions: ChainShieldedTransaction[]; nextCursor: number; lastSignature: string | null; state: MirrorState; fullReset: boolean }> {
    const state = await this.sync();
    const prevMatches = cursor > 0 && cursor <= this.#listed.length && this.#listed[cursor - 1]?.signature === expectedPrevSignature;
    const fullReset = state.rebuilt || cursor <= 0 || !prevMatches;
    const from = fullReset ? 0 : cursor;
    const signatures = this.#listed
      .slice(from)
      .filter((entry) => entry.ok && entry.slot >= fromSlot)
      .map((entry) => entry.signature);
    if (signatures.length > 0) await this.#loadMissingEvents(signatures);
    return {
      transactions: signatures.flatMap((signature) => this.#events.get(signature)!),
      nextCursor: this.#listed.length,
      lastSignature: this.#listed.at(-1)?.signature ?? null,
      state,
      fullReset,
    };
  }

  /**
   * Every general event of every successful tree transaction, in chain order,
   * after a sync whose roots match the tree account: what a full scan, history
   * or recovery reads instead of the indexer.
   */
  /** `fromSlot`: only transactions at or after that slot (a wallet created then has nothing before it). */
  async shieldedTransactions(query: MirrorQuery = {}, fromSlot = 0n): Promise<{ transactions: ChainShieldedTransaction[]; state: MirrorState }> {
    const state = await this.sync(query);
    const signatures = this.#listed.filter((entry) => entry.ok && entry.slot >= fromSlot).map((entry) => entry.signature);
    await this.#loadMissingEvents(signatures);
    return { transactions: signatures.flatMap((signature) => this.#events.get(signature)!), state };
  }

  /**
   * The mirror as a snapshot (format in docs/SNAPSHOT_FORMAT.md): the tree's
   * listing, every successful transaction's raw record, and both trees'
   * contents, synced to the tip first. Public chain data only, in a fixed
   * key order, so every exporter at the same position writes the same bytes.
   */
  async snapshot(): Promise<string> {
    return (await this.#finalizedSnapshot()).text;
  }

  async #finalizedSnapshot(injectedFinalizedSlot?: bigint): Promise<{ text: string; checkpoint: Uint8Array | undefined; transactions: number; lastSignature: string | null; finalizedSlot: bigint | null; newestFinalizedSlot: bigint; checkedAgainst: "finalized tree account" | "tip prefix" }> {
    const rpc = this.#conn.client.solanaRpc;
    const tip = await this.sync({ trees: true });
    for (let attempt = 0; ; attempt++) {
      const read = await rpc.getAccountInfo(this.#conn.client.tree, { encoding: "base64", commitment: "finalized" }).send();
      if (read.value === null) throw new B2Error("MIRROR_MISMATCH", "sdk", "the tree account does not exist at finalized commitment");
      const newestFinalizedSlot = injectedFinalizedSlot ?? read.context.slot;
      const listing = (await this.#listAll("finalized")).filter((entry) => entry.slot <= newestFinalizedSlot);
      const signatures = listing.filter((entry) => entry.ok).map((entry) => entry.signature);
      const records = await readRawTransactions(this.#conn, this.#cache, signatures);
      const ordered = signatures.map((signature) => records.get(signature)!);
      const response = (await callVaultHelper(this.#artifacts, "mirror", {
        treeAccount: new Uint8Array(Buffer.from(read.value.data[0], "base64")),
        tree: addressBytes(this.#conn.client.tree),
        poolProgram: addressBytes(SHIELDED_POOL),
        ...(ordered.length > 0 ? { rawTransactions: encodeRawRecords(ordered) } : { transactions: [] }),
        leaves: [],
        values: [],
        trees: true,
        wantCheckpoint: true,
      })) as Record<string, unknown>;
      const state = decodeState(response, false, 0);
      let checkedAgainst: "finalized tree account" | "tip prefix";
      if (injectedFinalizedSlot === undefined) {
        if (state.status !== "match") {
          if (attempt < BEHIND_RETRIES) {
            await new Promise((resolve) => setTimeout(resolve, 400));
            continue;
          }
          throw new B2Error("MIRROR_MISMATCH", "sdk", "the listing read at finalized does not replay to the tree account read at finalized", { details: { status: state.status, detail: state.detail } });
        }
        checkedAgainst = "finalized tree account";
      } else {
        const prefix = (cut: readonly Uint8Array[], full: readonly Uint8Array[]) => cut.length <= full.length && cut.every((value, index) => hex(value) === hex(full[index]!));
        if (!prefix(state.trees!.leaves, tip.trees!.leaves) || !prefix(state.trees!.queue, tip.trees!.queue)) {
          throw new B2Error("MIRROR_MISMATCH", "sdk", "the mirror cut at the injected finalized slot is not a prefix of the mirror checked at the tip");
        }
        checkedAgainst = "tip prefix";
      }
      const last = listing.at(-1);
      const snapshot: Snapshot = {
        format: SNAPSHOT_FORMAT,
        version: SNAPSHOT_VERSION,
        tree: this.#conn.client.tree,
        poolProgram: SHIELDED_POOL,
        position: { signatures: listing.length, lastSignature: last?.signature ?? null, lastSlot: last?.slot.toString() ?? null, finalizedSlot: last?.slot.toString() ?? null },
        utxoTree: { nextIndex: state.utxo.mirrorNextIndex, root: hex(state.utxo.mirrorRoot), leaves: state.trees!.leaves.map(hex) },
        nullifierTree: { nextIndex: state.nullifier.mirrorNextIndex, sequence: state.nullifier.mirrorSequence, root: hex(state.nullifier.mirrorRoot), queue: state.trees!.queue.map(hex) },
        listing: listing.map((entry) => ({ signature: entry.signature, ok: entry.ok, slot: entry.slot.toString() })),
        transactions: signatures.map((signature) => canonicalRecord(records.get(signature)!)),
      };
      const checkpoint = response["checkpoint"] instanceof Uint8Array ? new Uint8Array(response["checkpoint"]) : undefined;
      return { text: `${JSON.stringify(snapshot)}\n`, checkpoint, transactions: signatures.length, lastSignature: last?.signature ?? null, finalizedSlot: last?.slot ?? null, newestFinalizedSlot, checkedAgainst };
    }
  }

  /** Every signature of the tree account at `commitment`, oldest first. */
  async #listAll(commitment: "confirmed" | "finalized"): Promise<Listed[]> {
    const rpc = this.#conn.client.solanaRpc;
    const out: Listed[] = [];
    let before: Signature | undefined;
    for (;;) {
      const page = await rpc.getSignaturesForAddress(this.#conn.client.tree, { commitment, limit: 1000, ...(before ? { before } : {}) }).send();
      for (const entry of page) out.push({ signature: entry.signature, ok: entry.err === null, slot: entry.slot });
      if (page.length < 1000) break;
      before = page.at(-1)!.signature;
    }
    return out.reverse();
  }

  /** `mirror export <file>`: the snapshot cut at the newest finalized slot F; F is in the result. */
  async exportTo(file: string, options: Readonly<{ injectedFinalizedSlot?: bigint }> = {}): Promise<{ bytes: number; transactions: number; finalizedSlot: string | null; newestFinalizedSlot: string; checkedAgainst: string }> {
    const cut = await this.#finalizedSnapshot(options.injectedFinalizedSlot);
    await writeFile(file, cut.text);
    return { bytes: Buffer.byteLength(cut.text), transactions: cut.transactions, finalizedSlot: cut.finalizedSlot?.toString() ?? null, newestFinalizedSlot: cut.newestFinalizedSlot.toString(), checkedAgainst: cut.checkedAgainst };
  }

  /**
   * The web wallet's snapshot of the same cut as `exportTo` (format in
   * programs/vault/prover/src/websnapshot.rs): compact, with the mirror's
   * checkpoint, so an import replays only what came after it.
   */
  async webSnapshot(options: Readonly<{ injectedFinalizedSlot?: bigint }> = {}): Promise<{ bytes: Uint8Array; transactions: number; lastSignature: string | null; finalizedSlot: string | null; newestFinalizedSlot: string; checkedAgainst: string }> {
    const cut = await this.#finalizedSnapshot(options.injectedFinalizedSlot);
    if (!cut.checkpoint) throw new B2Error("MIRROR_MISMATCH", "sdk", "the replay of the cut gave no checkpoint");
    const encoded = (await callVaultHelper(this.#artifacts, "webSnapshotEncode", { snapshot: new TextEncoder().encode(cut.text), checkpoint: cut.checkpoint })) as { bytes: Uint8Array };
    return { bytes: new Uint8Array(encoded.bytes), transactions: cut.transactions, lastSignature: cut.lastSignature, finalizedSlot: cut.finalizedSlot?.toString() ?? null, newestFinalizedSlot: cut.newestFinalizedSlot.toString(), checkedAgainst: cut.checkedAgainst };
  }

  /**
   * Loads a web snapshot (`webSnapshot`): its checkpoint's trees are rebuilt
   * and checked against their roots, then only the transactions listed after
   * it are fetched and replayed, and both roots (and their histories) must
   * equal the tree account's. Persists the transactions and the checkpoint on
   * success. On a rejection the mirror is left empty: nothing is replayed from
   * the chain unless `rebuild` is set. A failed network read is thrown.
   *
   * `feed`: the transactions after the snapshot from the delta feed (in chain
   * order, the successful ones' records in the same order). They are replayed
   * from the snapshot's checkpoint first, and kept only if the UTXO root they
   * give is the tree account's current root or one in its history; otherwise
   * all of them are dropped (`feed.rejected`) and the RPC catches up alone.
   */
  async importWebSnapshot(
    input: Uint8Array | DecodedWebSnapshot,
    options: Readonly<{ rebuild?: boolean; feed?: WebFeed }> = {},
  ): Promise<{
    accepted: boolean;
    rejection?: B2Error;
    state?: MirrorState;
    fromSnapshot: number;
    feed?: { applied: number } | { rejected: string };
    /** Milliseconds: the root check's read of the tree account and the feed's replay, then the RPC's catch-up of the rest. */
    timings?: { rootReadMs: number; feedReplayMs: number; remainderMs: number };
  }> {
    this.#loaded = true;
    const refuse = async (rejection: B2Error, fromSnapshot: number) => {
      if (options.rebuild) return this.#reject(rejection, fromSnapshot);
      this.#reset();
      return { accepted: false, rejection, fromSnapshot };
    };
    let decoded: DecodedWebSnapshot & { events: readonly { events: HelperEvent[] }[] };
    try {
      decoded = (input instanceof Uint8Array ? await decodeWebSnapshot(this.#artifacts, input) : input) as typeof decoded;
    } catch (cause) {
      return refuse(rejected(`the snapshot does not decode: ${cause instanceof Error ? cause.message : String(cause)}`, cause), 0);
    }
    const decoder = getAddressDecoder();
    if (decoder.decode(decoded.tree) !== this.#conn.client.tree || decoder.decode(decoded.poolProgram) !== SHIELDED_POOL) return refuse(rejected("the snapshot is of another tree or pool"), 0);
    const listing: Listed[] = decoded.listing.map((entry) => ({ signature: entry.signature as Signature, ok: entry.ok, slot: BigInt(entry.slot) }));
    const ok = listing.filter((entry) => entry.ok);
    const lines = new TextDecoder().decode(decoded.records).split("\n");
    lines.pop();
    if (lines.length !== ok.length || decoded.events.length !== ok.length || new Set(listing.map((entry) => entry.signature)).size !== listing.length) return refuse(rejected("the snapshot's records do not match its listing"), 0);
    const staged = new Map<string, string>(ok.map((entry, index) => [entry.signature, lines[index]!]));
    const store: TransactionCache = { get: async (signature) => staged.get(signature), put: async (signature, record) => void staged.set(signature, record) };
    this.#reset(listing);
    this.#checkpoint = new Uint8Array(decoded.checkpoint);
    this.#checkpointListedLen = listing.length;
    let feed: { applied: number } | { rejected: string } | undefined;
    const timings = { rootReadMs: 0, feedReplayMs: 0, remainderMs: 0 };
    if (options.feed && options.feed.listing.length > 0) {
      feed = await this.#applyFeed(options.feed, staged, timings).then(
        (applied) => ({ applied }),
        (error: unknown) => {
          if (!(error instanceof B2Error) || error.code !== "SNAPSHOT_REJECTED") throw error;
          return { rejected: error.message };
        },
      );
    }
    let state: MirrorState;
    const remainder = Date.now();
    try {
      const settled = await this.#settled({}, false, store);
      state = decodeState(settled.response, false, settled.fetched);
      timings.remainderMs = Date.now() - remainder;
      if (state.status !== "match") throw rejected(`synced to the tip, the snapshot's mirror is ${state.status}: ${state.detail}`);
    } catch (error) {
      this.#reset();
      if (error instanceof B2Error && (error.code === "SNAPSHOT_REJECTED" || error.code === "MIRROR_MISMATCH")) return refuse(error.code === "SNAPSHOT_REJECTED" ? error : rejected(error.message, error), ok.length);
      throw error;
    }
    ok.forEach((entry, position) => this.#recordEvents(entry.signature, entry.slot.toString(), decoded.events[position]!.events));
    if (this.#cache.putMany) {
      await this.#cache.putMany(staged);
    } else {
      for (const [signature, record] of staged) await this.#cache.put(signature, record);
    }
    await this.#persistCheckpoint();
    return { accepted: true, state, fromSnapshot: ok.length, ...(feed ? { feed } : {}), timings };
  }

  /**
   * Loads a version 2 web snapshot's core (websnapshot2.ts): the listing and
   * the full checkpoint, with no transaction replayed. Before anything is
   * applied, the checkpoint's UTXO root must be the tree account's current
   * root or one in its history; then the feed (as for `importWebSnapshot`)
   * and the RPC remainder, and both roots must equal the tree account's.
   * Persists the listing, the feed's records and the checkpoint on success;
   * on a rejection the mirror is left empty. Events come later, from
   * `eventSource` or the raw records.
   */
  async importStateSnapshot(
    core: Readonly<{ tree: Uint8Array; poolProgram: Uint8Array; listing: readonly { signature: string; ok: boolean; slot: string }[]; checkpoint: Uint8Array }>,
    options: Readonly<{ feed?: WebFeed }> = {},
  ): Promise<{ accepted: boolean; rejection?: B2Error; state?: MirrorState; fromSnapshot: number; feed?: { applied: number } | { rejected: string }; timings?: { rootReadMs: number; feedReplayMs: number; remainderMs: number } }> {
    this.#loaded = true;
    const refuse = (rejection: B2Error) => {
      this.#reset();
      return { accepted: false, rejection, fromSnapshot: 0 };
    };
    const decoder = getAddressDecoder();
    if (decoder.decode(core.tree) !== this.#conn.client.tree || decoder.decode(core.poolProgram) !== SHIELDED_POOL) return refuse(rejected("the snapshot is of another tree or pool"));
    const listing: Listed[] = core.listing.map((entry) => ({ signature: entry.signature as Signature, ok: entry.ok, slot: BigInt(entry.slot) }));
    if (new Set(listing.map((entry) => entry.signature)).size !== listing.length) return refuse(rejected("the snapshot's listing repeats a transaction"));
    this.#reset(listing);
    this.#checkpoint = new Uint8Array(core.checkpoint);
    this.#checkpointListedLen = listing.length;
    const timings = { rootReadMs: 0, feedReplayMs: 0, remainderMs: 0 };
    try {
      const read = Date.now();
      const account = (await this.#conn.client.solanaRpc.getAccountInfo(this.#conn.client.tree, { encoding: "base64", commitment: "confirmed" }).send()).value;
      if (account === null) throw new B2Error("MIRROR_MISMATCH", "sdk", "the tree account does not exist");
      const response = (await callVaultHelper(this.#artifacts, "mirror", {
        treeAccount: new Uint8Array(Buffer.from(account.data[0], "base64")),
        tree: addressBytes(this.#conn.client.tree),
        poolProgram: addressBytes(SHIELDED_POOL),
        transactions: [],
        leaves: [],
        values: [],
        trees: false,
        checkpoint: this.#checkpoint,
        wantCheckpoint: false,
      })) as Record<string, unknown>;
      timings.rootReadMs = Date.now() - read;
      const utxo = response["utxo"] as { mirrorRoot: Uint8Array; chainRoot: Uint8Array; mirrorRootInHistory?: number | null } | undefined;
      const onChain = utxo !== undefined && (hex(utxo.mirrorRoot) === hex(utxo.chainRoot) || (utxo.mirrorRootInHistory !== undefined && utxo.mirrorRootInHistory !== null));
      if (!onChain) return refuse(rejected("the snapshot's UTXO root is not the tree account's current root or one in its history"));
      if (response["status"] === "mismatch") return refuse(rejected(`the snapshot's tree state does not hold together: ${String(response["detail"] ?? "")}`));
    } catch (error) {
      if (error instanceof B2Error && error.code === "MIRROR_MISMATCH") return refuse(rejected(error.message, error));
      if (error instanceof B2Error && (error.code === "VAULT_HELPER_FAILED" || error.code === "PROGRAM_REQUIREMENT_FAILED")) return refuse(rejected(`the snapshot's checkpoint does not load: ${error.message}`, error));
      this.#reset();
      throw error;
    }
    const staged = new Map<string, string>();
    let feed: { applied: number } | { rejected: string } | undefined;
    if (options.feed && options.feed.listing.length > 0) {
      feed = await this.#applyFeed(options.feed, staged, timings).then(
        (applied) => ({ applied }),
        (error: unknown) => {
          if (!(error instanceof B2Error) || error.code !== "SNAPSHOT_REJECTED") throw error;
          return { rejected: error.message };
        },
      );
    }
    const store: TransactionCache = { get: async (signature) => staged.get(signature) ?? (await this.#cache.get(signature)), put: async (signature, record) => void staged.set(signature, record) };
    let state: MirrorState;
    const remainder = Date.now();
    try {
      const settled = await this.#settled({}, false, store);
      state = decodeState(settled.response, false, settled.fetched);
      timings.remainderMs = Date.now() - remainder;
      if (state.status !== "match") throw rejected(`synced to the tip, the snapshot's mirror is ${state.status}: ${state.detail}`);
    } catch (error) {
      if (error instanceof B2Error && (error.code === "SNAPSHOT_REJECTED" || error.code === "MIRROR_MISMATCH")) return refuse(error.code === "SNAPSHOT_REJECTED" ? error : rejected(error.message, error));
      this.#reset();
      throw error;
    }
    if (this.#cache.putMany) await this.#cache.putMany(staged);
    else for (const [signature, record] of staged) await this.#cache.put(signature, record);
    await this.#persistCheckpoint();
    return { accepted: true, state, fromSnapshot: listing.filter((entry) => entry.ok).length, ...(feed ? { feed } : {}), timings };
  }

  /**
   * A returning visit: the stored state is at or after the feed's base
   * (`basePosition`, the snapshot's listing length). The feed's entries the
   * mirror has not listed yet are applied onto the stored checkpoint, kept
   * only if the UTXO root they give is on chain. Returns how many were
   * applied; 0 when the feed does not continue the stored listing.
   */
  async catchUpFromFeed(feed: WebFeed, basePosition: number): Promise<number> {
    await this.#ensureLoaded();
    if (!this.#checkpoint || this.#checkpointListedLen !== this.#listed.length || this.#listed.length < basePosition) return 0;
    let skip = 0;
    while (skip < feed.listing.length && this.#index.has(feed.listing[skip]!.signature as Signature)) skip++;
    if (skip === feed.listing.length || skip !== this.#listed.length - basePosition) return 0;
    const okBefore = feed.listing.slice(0, skip).filter((entry) => entry.ok).length;
    const rest: WebFeed = { listing: feed.listing.slice(skip), records: feed.records.slice(okBefore) };
    const staged = new Map<string, string>();
    let applied: number;
    try {
      applied = await this.#applyFeed(rest, staged, { rootReadMs: 0, feedReplayMs: 0 });
    } catch (error) {
      if (error instanceof B2Error && error.code === "SNAPSHOT_REJECTED") return 0;
      throw error;
    }
    if (this.#cache.putMany) await this.#cache.putMany(staged);
    else for (const [signature, record] of staged) await this.#cache.put(signature, record);
    await this.#persistCheckpoint();
    return applied;
  }

  /**
   * Replays the feed's transactions after the snapshot's checkpoint, against
   * the tree account read now; keeps them (listing, records, events, the new
   * checkpoint) only if the UTXO root is on chain (current or in its history).
   * Returns how many listed transactions it added; throws SNAPSHOT_REJECTED
   * and changes nothing otherwise.
   */
  async #applyFeed(feed: WebFeed, staged: Map<string, string>, timings: { rootReadMs: number; feedReplayMs: number }): Promise<number> {
    const ok = feed.listing.filter((entry) => entry.ok);
    if (ok.length !== feed.records.length) throw rejected("the feed's records do not match its listing");
    const seen = new Set<string>();
    for (const entry of feed.listing) {
      if (!SIGNATURE.test(entry.signature) || !/^\d+$/.test(entry.slot) || seen.has(entry.signature) || this.#index.has(entry.signature as Signature)) throw rejected("a feed entry is malformed, repeated or already in the snapshot");
      seen.add(entry.signature);
    }
    ok.forEach((entry, index) => {
      const record = JSON.parse(feed.records[index]!) as Partial<RawTransactionRecord>;
      if (record.version !== 2 || record.signature !== entry.signature || record.slot !== entry.slot || record.err !== null) throw rejected("a feed record is not its listing entry's successful record");
    });
    const read = Date.now();
    const account = (await this.#conn.client.solanaRpc.getAccountInfo(this.#conn.client.tree, { encoding: "base64", commitment: "confirmed" }).send()).value;
    timings.rootReadMs = Date.now() - read;
    if (account === null) throw new B2Error("MIRROR_MISMATCH", "sdk", "the tree account does not exist");
    const replay = Date.now();
    const response = (await callVaultHelper(this.#artifacts, "mirror", {
      treeAccount: new Uint8Array(Buffer.from(account.data[0], "base64")),
      tree: addressBytes(this.#conn.client.tree),
      poolProgram: addressBytes(SHIELDED_POOL),
      ...(ok.length > 0 ? { rawTransactions: new TextEncoder().encode(feed.records.join("\n")) } : { transactions: [] }),
      leaves: [],
      values: [],
      trees: false,
      ...(this.#checkpoint ? { checkpoint: this.#checkpoint } : {}),
      wantCheckpoint: true,
      wantEvents: ok.length > 0,
    })) as Record<string, unknown>;
    timings.feedReplayMs = Date.now() - replay;
    const utxo = response["utxo"] as { mirrorRoot: Uint8Array; chainRoot: Uint8Array; mirrorRootInHistory?: number | null };
    if (response["status"] === "mismatch" || !(response["checkpoint"] instanceof Uint8Array)) throw rejected(`the feed does not replay onto the snapshot: ${String(response["detail"] ?? response["status"])}`);
    const onChain = hex(utxo.mirrorRoot) === hex(utxo.chainRoot) || (utxo.mirrorRootInHistory !== undefined && utxo.mirrorRootInHistory !== null);
    if (!onChain) throw rejected("the feed's UTXO root is not the tree account's current root or one in its history");
    for (const entry of feed.listing) {
      const listed: Listed = { signature: entry.signature as Signature, ok: entry.ok, slot: BigInt(entry.slot) };
      this.#listed.push(listed);
      this.#index.set(listed.signature, listed);
    }
    ok.forEach((entry, index) => staged.set(entry.signature, feed.records[index]!));
    const events = response["events"] as { events: HelperEvent[] }[] | undefined;
    if (events) ok.forEach((entry, index) => this.#recordEvents(entry.signature as Signature, entry.slot, events[index]!.events));
    this.#checkpoint = new Uint8Array(response["checkpoint"]);
    this.#checkpointListedLen = this.#listed.length;
    return feed.listing.length;
  }

  /** `mirror import <file>`; an unreadable file is rejected like a bad one. */
  async importFrom(file: string): Promise<SnapshotImport> {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (cause) {
      return this.#reject(rejected("the snapshot file cannot be read", cause), 0);
    }
    return this.import(text);
  }

  /** Parses and checks a snapshot's shape, without the network. */
  #read(text: string): { snapshot: Snapshot; listing: Listed[]; staged: Map<string, string> } {
    let snapshot: Snapshot;
    try {
      snapshot = JSON.parse(text) as Snapshot;
    } catch (cause) {
      throw rejected("the snapshot is not valid JSON (cut short?)", cause);
    }
    if (snapshot === null || typeof snapshot !== "object" || snapshot.format !== SNAPSHOT_FORMAT || snapshot.version !== SNAPSHOT_VERSION) throw rejected("not a version 1 tree mirror snapshot");
    if (snapshot.tree !== this.#conn.client.tree || snapshot.poolProgram !== SHIELDED_POOL) throw rejected("the snapshot is of another tree or pool");
    if (!Array.isArray(snapshot.listing) || !Array.isArray(snapshot.transactions) || !Array.isArray(snapshot.utxoTree?.leaves) || !Array.isArray(snapshot.nullifierTree?.queue)) throw rejected("the snapshot is missing a section");
    if (![...snapshot.utxoTree.leaves, ...snapshot.nullifierTree.queue].every((value) => typeof value === "string" && HEX32.test(value))) throw rejected("a leaf or queued value is not 32 bytes of hex");
    if (snapshot.utxoTree.leaves.length !== snapshot.utxoTree.nextIndex) throw rejected("the leaf count differs from the state tree's next index");
    const listing: Listed[] = [];
    const seen = new Set<string>();
    for (const entry of snapshot.listing) {
      if (typeof entry?.signature !== "string" || !SIGNATURE.test(entry.signature) || typeof entry.ok !== "boolean" || typeof entry.slot !== "string" || !/^\d+$/.test(entry.slot) || seen.has(entry.signature)) throw rejected("a listing entry is malformed or repeated");
      seen.add(entry.signature);
      listing.push({ signature: entry.signature as Signature, ok: entry.ok, slot: BigInt(entry.slot) });
    }
    const wanted = new Map(listing.filter((entry) => entry.ok).map((entry) => [entry.signature as string, entry]));
    const staged = new Map<string, string>();
    for (const record of snapshot.transactions) {
      let canonical: RawTransactionRecord;
      try {
        canonical = canonicalRecord(record);
      } catch (cause) {
        throw rejected("a cached transaction is malformed", cause);
      }
      const entry = wanted.get(canonical.signature);
      if (canonical.version !== 2 || entry === undefined || staged.has(canonical.signature)) throw rejected("a cached transaction is not one of the listing's successful transactions");
      if (canonical.slot !== entry.slot.toString() || canonical.err !== null) throw rejected("a cached transaction's slot or status differs from the listing");
      staged.set(canonical.signature, JSON.stringify(canonical));
    }
    if (staged.size !== wanted.size) throw rejected(`the listing has ${wanted.size} successful transactions, the snapshot caches ${staged.size}`);
    return { snapshot, listing, staged };
  }

  async #reject(rejection: B2Error, fromSnapshot: number): Promise<SnapshotImport> {
    this.#loaded = true;
    const state = await this.#rebuild({}, 0, rejection.message);
    return { accepted: false, rejection, state, fromSnapshot };
  }

  /**
   * Loads a snapshot, syncs it to the tip, then requires: both roots (and
   * their histories) equal the tree account's, every replayed leaf and
   * queued value equals the snapshot's, and every leaf comes from a cached
   * or newly listed transaction. Persists the transaction archive and the
   * mirror checkpoint on success; otherwise reports `SNAPSHOT_REJECTED`,
   * discards the snapshot and rebuilds from the chain.
   */
  async import(text: string): Promise<SnapshotImport> {
    this.#loaded = true;
    let parsed: { snapshot: Snapshot; listing: Listed[]; staged: Map<string, string> };
    try {
      parsed = this.#read(text);
    } catch (error) {
      if (error instanceof B2Error) return this.#reject(error, 0);
      throw error;
    }
    const { snapshot, listing, staged } = parsed;
    const store: TransactionCache = { get: async (signature) => staged.get(signature), put: async (signature, record) => void staged.set(signature, record) };
    this.#reset(listing);
    let state: MirrorState;
    try {
      const settled = await this.#settled({ trees: true }, false, store);
      state = decodeState(settled.response, false, settled.fetched);
      if (state.status !== "match") throw rejected(`synced to the tip, the snapshot's mirror is ${state.status}: ${state.detail}`);
      const leaves = state.trees!.leaves.map(hex);
      const queue = state.trees!.queue.map(hex);
      const leaf = snapshot.utxoTree.leaves.findIndex((value, index) => leaves[index] !== value);
      if (leaf >= 0) throw rejected(`leaf ${leaf} of the snapshot differs from the output its cached transaction holds`);
      const queued = snapshot.nullifierTree.queue.findIndex((value, index) => queue[index] !== value);
      if (queued >= 0) throw rejected(`queued nullifier ${queued + 1} of the snapshot differs from its cached transaction`);
    } catch (error) {
      if (error instanceof B2Error) return this.#reject(error.code === "SNAPSHOT_REJECTED" ? error : rejected(error.message, error), snapshot.transactions.length);
      this.#reset();
      throw error;
    }
    if (this.#cache.putMany) {
      await this.#cache.putMany(staged);
    } else {
      for (const [signature, record] of staged) await this.#cache.put(signature, record);
    }
    await this.#persistCheckpoint();
    return { accepted: true, state, fromSnapshot: snapshot.transactions.length };
  }
}

const mirrors = new WeakMap<B2Connection, Map<TransactionCache, TreeMirror>>();
const defaultCaches = new WeakMap<B2Connection, TransactionCache>();

/** The mirror of `conn`'s tree over `cache` (the connection's own in-memory cache when none is given); `conn.mirrorOf`'s when it names one. */
export function mirrorFor(connection: B2Connection, artifacts: VaultArtifacts, cache?: TransactionCache): TreeMirror {
  const conn = connection.mirrorOf ?? connection;
  let store = cache;
  if (store === undefined) {
    store = defaultCaches.get(conn) ?? new MemoryTransactionCache();
    defaultCaches.set(conn, store);
  }
  let byCache = mirrors.get(conn);
  if (!byCache) mirrors.set(conn, (byCache = new Map()));
  let mirror = byCache.get(store);
  if (!mirror) byCache.set(store, (mirror = new TreeMirror(conn, artifacts, store)));
  return mirror;
}

/**
 * Refuses a prover that is not on this machine: its URL must name 127.0.0.1
 * or ::1, or a name that resolves only to them. The prover sees the whole
 * witness.
 */
export async function assertLocalProver(conn: B2Connection): Promise<void> {
  const host = new URL(conn.endpoints.proverUrl).hostname.replace(/^\[|\]$/g, "");
  const local = (address: string) => address === "127.0.0.1" || address === "::1";
  let addresses: string[];
  try {
    addresses = local(host) ? [host] : (await lookup(host, { all: true })).map((entry) => entry.address);
  } catch {
    addresses = [];
  }
  if (addresses.length === 0 || !addresses.every(local)) {
    throw new B2Error("PROVER_NOT_LOCAL", "policy", "the prover must be on this machine (127.0.0.1 or ::1)", { details: { host } });
  }
}

/** The roots a locally proved transaction was built on. */
export interface ProofRoots {
  readonly utxoRoot: Uint8Array;
  readonly utxoRootIndex: number;
  readonly nullifierRoot: Uint8Array;
  readonly nullifierRootIndex: number;
}

/**
 * Refuses inputs the mirror finds spent, in the nullifier tree or queued by a
 * transaction, with `ALREADY_SPENT`: nothing is sent.
 */
export function assertUnspent(inputs: readonly Pick<MirrorNonInclusion, "spent" | "inTree" | "queued">[]): void {
  const spent = inputs.filter((entry) => entry.spent);
  if (spent.length > 0) {
    throw new B2Error("ALREADY_SPENT", "request", "an input of this transaction is already spent", { details: { inTree: spent.some((entry) => entry.inTree), queued: spent.some((entry) => entry.queued) } });
  }
}

/**
 * Proves a privacy-pool transaction with proofs from the mirror: syncs to
 * the tip, refuses a spent input with `ALREADY_SPENT`, builds every input's
 * inclusion and non-inclusion proof (and the dummy inputs' non-inclusion
 * proofs) against the newest roots in history, assembles the witness with the
 * SDK and sends it to the local prover through `authority`.
 */
export async function proveWithMirror(conn: B2Connection, mirror: TreeMirror, inputs: SppProofInputs, authority: ProofAuthority): Promise<{ transact: TransactInstructionData; roots: ProofRoots; state: MirrorState }> {
  await assertLocalProver(conn);
  const contexts = inputs.inputContexts();
  const dummies = inputs.dummyNullifiers();
  const state = await mirror.sync({ leaves: contexts.map((context) => context.utxoHash), values: [...contexts.map((context) => context.nullifier), ...dummies] });
  const tree = conn.client.tree;
  assertUnspent(state.nonInclusion.slice(0, contexts.length));
  const nonInclusion = (entry: MirrorNonInclusion): NonInclusionProof => ({
    leaf: bytes32(entry.value),
    merkleContext: { treeType: NULLIFIER_TREE_TYPE, tree },
    path: entry.path.map((element) => bytes32(element)),
    lowElement: bytes32(entry.lowElement),
    lowElementIndex: entry.lowElementIndex,
    highElement: bytes32(entry.highElement),
    highElementIndex: entry.highElementIndex,
    root: bytes32(entry.root),
    rootSeq: entry.rootSeq,
    rootIndex: entry.rootIndex,
  });
  const proofs: SpendProof[] = contexts.map((context, position) => {
    const included = state.inclusion[position];
    if (!included) throw new B2Error("MIRROR_MISMATCH", "sdk", "an input's commitment is not in the mirrored tree", { details: { index: context.index } });
    const merkle: MerkleProof = {
      leaf: bytes32(included.leaf),
      merkleContext: { treeType: STATE_TREE_TYPE, tree },
      path: included.path.map((element) => bytes32(element)),
      leafIndex: included.leafIndex,
      root: bytes32(included.root),
      rootSeq: included.rootSeq,
      rootIndex: included.rootIndex,
    };
    return { state: merkle, nullifier: nonInclusion(state.nonInclusion[position]!) };
  });
  const dummyProofs = state.nonInclusion.slice(contexts.length).map(nonInclusion);
  let assembled: ReturnType<typeof assemble>;
  try {
    assembled = assemble(inputs, proofs, dummyProofs, { kind: "confidential" });
  } catch (cause) {
    throw new B2Error("BUILD_FAILED", "sdk", cause instanceof Error ? cause.message : String(cause), { cause });
  }
  let proof: Awaited<ReturnType<ProofAuthority["prove"]>>;
  try {
    proof = await authority.prove(assembled.proverInputs);
  } catch (cause) {
    throw new B2Error("PROVE_FAILED", "prover", cause instanceof Error ? cause.message : String(cause), { cause });
  }
  return {
    transact: assembled.withProof(compressProof(proof)),
    roots: { utxoRoot: state.utxo.mirrorRoot, utxoRootIndex: state.utxo.rootIndex, nullifierRoot: state.nullifier.mirrorRoot, nullifierRootIndex: state.nullifier.rootIndex },
    state,
  };
}

/** Whether the roots a transaction was built on still sit at their history positions. */
export async function rootsStillInHistory(conn: B2Connection, roots: ProofRoots): Promise<boolean> {
  const account = (await conn.client.solanaRpc.getAccountInfo(conn.client.tree, { encoding: "base64", commitment: "confirmed" }).send()).value;
  if (account === null) return false;
  const data = Buffer.from(account.data[0], "base64");
  const at = (offset: number) => data.subarray(offset, offset + 32);
  return at(UTXO_HISTORY_OFFSET + 32 * roots.utxoRootIndex).equals(Buffer.from(roots.utxoRoot)) && at(NULLIFIER_ROOTS_OFFSET + 32 * roots.nullifierRootIndex).equals(Buffer.from(roots.nullifierRoot));
}
