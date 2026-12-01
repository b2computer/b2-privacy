import { decode as cborDecode, encode as cborEncode } from "cborg";
import { getBase58Decoder, getBase58Encoder } from "@solana/kit";
import type { DecodedWebSnapshot } from "./mirror.js";

/**
 * The web wallet's snapshot, version 2: the state a version 1 web snapshot
 * gives once decoded, published so that nothing is rebuilt on load.
 *
 * - The core: the tree's listing and the tree mirror's full checkpoint (both
 *   trees with every node, their root histories, the nullifier queue), as
 *   `vault-prover`'s `mirror` operation reads and writes it.
 * - Scan parts: what wallets read to find their notes, each successful
 *   transaction's events (outputs with their view tags, ciphertexts,
 *   commitments and leaf indices, messages, nullifiers), in parts by listing
 *   position, so a wallet downloads only the positions it scans.
 *
 * Every file is pinned by its sha256 in the build. The core's trees are
 * trusted only once the tree account confirms them (TreeMirror.importStateSnapshot).
 *
 * Core layout (integers little-endian):
 *
 *     "WEBSNAP2" tree[32] pool_program[32]
 *     u32 n, n x (signature[64], slot u64, ok u8)
 *     u32 len, checkpoint
 *
 * Scan part: CBOR { version: 2, from, entries: [[signature[64], slot, events], ...] },
 * `from` the listing position of the part's first entry; entries are the
 * successful transactions from there to the next part's `from`.
 */
const CORE_MAGIC = "WEBSNAP2";
/** Successful transactions per scan part. */
export const SCAN_PART_TRANSACTIONS = 5000;

export interface WebSnapshotCore {
  readonly tree: Uint8Array;
  readonly poolProgram: Uint8Array;
  readonly listing: readonly { readonly signature: string; readonly ok: boolean; readonly slot: string }[];
  readonly checkpoint: Uint8Array;
}

export interface ScanPartEntry {
  readonly signature: string;
  readonly slot: string;
  readonly events: readonly unknown[];
}

export interface EncodedScanPart {
  /** Listing positions [from, to). */
  readonly from: number;
  readonly to: number;
  readonly bytes: Uint8Array;
}

export function encodeWebSnapshotCore(decoded: Pick<DecodedWebSnapshot, "tree" | "poolProgram" | "listing" | "checkpoint">): Uint8Array {
  const toBytes = getBase58Encoder();
  const out = new Uint8Array(8 + 64 + 4 + decoded.listing.length * 73 + 4 + decoded.checkpoint.length);
  const view = new DataView(out.buffer);
  let at = 0;
  out.set(new TextEncoder().encode(CORE_MAGIC), at);
  at += 8;
  out.set(decoded.tree, at);
  out.set(decoded.poolProgram, at + 32);
  at += 64;
  view.setUint32(at, decoded.listing.length, true);
  at += 4;
  for (const entry of decoded.listing) {
    const signature = toBytes.encode(entry.signature);
    if (signature.length !== 64) throw new Error("a listing signature is not 64 bytes");
    out.set(signature, at);
    view.setBigUint64(at + 64, BigInt(entry.slot), true);
    out[at + 72] = entry.ok ? 1 : 0;
    at += 73;
  }
  view.setUint32(at, decoded.checkpoint.length, true);
  at += 4;
  out.set(decoded.checkpoint, at);
  return out;
}

export function decodeWebSnapshotCore(bytes: Uint8Array): WebSnapshotCore {
  const fail = (reason: string): never => {
    throw new Error(`not a version 2 web snapshot: ${reason}`);
  };
  if (bytes.length < 80 || new TextDecoder().decode(bytes.subarray(0, 8)) !== CORE_MAGIC) fail("magic");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const toText = getBase58Decoder();
  let at = 72;
  const count = view.getUint32(at, true);
  at += 4;
  if (at + count * 73 + 4 > bytes.length) fail("cut short");
  const listing: { signature: string; ok: boolean; slot: string }[] = new Array(count);
  for (let index = 0; index < count; index++) {
    const ok = bytes[at + 72];
    if (ok !== 0 && ok !== 1) fail("a listing status is not 0 or 1");
    listing[index] = { signature: toText.decode(bytes.subarray(at, at + 64)), slot: view.getBigUint64(at + 64, true).toString(), ok: ok === 1 };
    at += 73;
  }
  const length = view.getUint32(at, true);
  at += 4;
  if (at + length !== bytes.length) fail("its length");
  return { tree: bytes.slice(8, 40), poolProgram: bytes.slice(40, 72), listing, checkpoint: bytes.slice(at, at + length) };
}

/** The events of every successful listing entry, in parts of SCAN_PART_TRANSACTIONS successful transactions. */
export function encodeScanParts(decoded: Pick<DecodedWebSnapshot, "listing" | "events">, perPart = SCAN_PART_TRANSACTIONS): EncodedScanPart[] {
  const toBytes = getBase58Encoder();
  const okPositions: number[] = [];
  decoded.listing.forEach((entry, position) => {
    if (entry.ok) okPositions.push(position);
  });
  if (okPositions.length !== decoded.events.length) throw new Error("the events do not match the listing's successful entries");
  const parts: EncodedScanPart[] = [];
  for (let start = 0; start < okPositions.length; start += perPart) {
    const from = start === 0 ? 0 : okPositions[start]!;
    const end = start + perPart;
    const to = end >= okPositions.length ? decoded.listing.length : okPositions[end]!;
    const entries = okPositions.slice(start, end).map((position, offset) => {
      const entry = decoded.listing[position]!;
      return [toBytes.encode(entry.signature), BigInt(entry.slot), decoded.events[start + offset]!.events];
    });
    parts.push({ from, to, bytes: cborEncode({ version: 2, from, entries }) });
  }
  return parts;
}

/** A scan part's entries, by signature: a reader takes an entry only for the listed transaction with that signature. */
export function decodeScanPart(bytes: Uint8Array): ScanPartEntry[] {
  const part = cborDecode(bytes) as { version?: number; from?: number; entries?: [Uint8Array, bigint | number, unknown[]][] };
  if (part?.version !== 2 || typeof part.from !== "number" || !Array.isArray(part.entries)) throw new Error("not a version 2 scan part");
  const toText = getBase58Decoder();
  return part.entries.map(([signatureBytes, slot, events]) => {
    if (!(signatureBytes instanceof Uint8Array) || signatureBytes.length !== 64 || !Array.isArray(events)) throw new Error("a scan part's entry is malformed");
    return { signature: toText.decode(signatureBytes), slot: String(slot), events };
  });
}
