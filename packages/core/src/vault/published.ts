// Vault output openings published apart from their transactions: a note whose
// on-chain ciphertext its owner cannot read (a B2 fee the treasury owns but
// that was encrypted to a lock's viewing key) re-sealed to the owner's viewing
// key, in the form the scan reads from a transaction. A wallet merges them in
// place of the chain's output with the same commitment; the scan accepts one
// only if its fields recompute to that commitment and its claim is the
// wallet's, and the commitment must be one the tree holds.

import { ViewingKey, X25519PublicKey } from "@heliuslabs/spr/keypair";
import { B2Error } from "../errors.js";
import { callVaultHelper, type VaultArtifacts } from "./helper.js";

export interface PublishedOpening {
  /** The transaction that created the output, and its slot there. */
  readonly signature: string;
  readonly slot: number;
  readonly leafIndex: string;
  /** The output's commitment, hex. */
  readonly utxoHash: string;
  /** One-time key R and V', the transaction viewing key, salt and ciphertext, hex. */
  readonly r: string;
  readonly key: string;
  readonly txViewingPk: string;
  readonly salt: string;
  readonly ciphertext: string;
}

/** What the scan reads of a vault output (`VaultScanOutput`). */
interface ScanOutput {
  readonly slotIndex: number;
  readonly key: Uint8Array;
  readonly txViewingPk: Uint8Array;
  readonly salt: Uint8Array;
  readonly ciphertext: Uint8Array;
  readonly utxoHash: Uint8Array;
  readonly r: Uint8Array;
}

const randomBytes = (length: number) => globalThis.crypto.getRandomValues(new Uint8Array(length));
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const bytesOf = (text: string, length?: number): Uint8Array => {
  if (!/^([0-9a-f]{2})*$/.test(text) || (length !== undefined && text.length !== length * 2)) throw new B2Error("SNAPSHOT_REJECTED", "network", "a published opening is malformed");
  return new Uint8Array(Buffer.from(text, "hex"));
};

const u64le = (value: bigint): Uint8Array => {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, value, true);
  return out;
};

/**
 * The confidential-output plaintext a vault SOL note's scan decrypts to
 * (asset id, amount, blinding, no ring program, then its data records). Used
 * to re-seal a fee the chain encrypted to another viewing key.
 */
export function encodeVaultOpeningPlaintext(input: Readonly<{ assetId: bigint; amount: bigint; blinding: Uint8Array; records?: readonly { kind: "ringData" | "utxoData" | "memo"; bytes: Uint8Array }[] }>): Uint8Array {
  if (input.blinding.length !== 32) throw new B2Error("SNAPSHOT_REJECTED", "network", "a published opening is malformed");
  const records = input.records ?? [];
  if (records.length > 0xff) throw new B2Error("SNAPSHOT_REJECTED", "network", "a published opening is malformed");
  const tag = (kind: "ringData" | "utxoData" | "memo") => (kind === "ringData" ? 1 : kind === "utxoData" ? 2 : 3);
  const parts: Uint8Array[] = [u64le(input.assetId), u64le(input.amount), input.blinding, Uint8Array.of(0), Uint8Array.of(records.length)];
  for (const record of records) {
    if (record.bytes.length > 0xffff) throw new B2Error("SNAPSHOT_REJECTED", "network", "a published opening is malformed");
    const len = new Uint8Array(2);
    new DataView(len.buffer).setUint16(0, record.bytes.length, true);
    parts.push(Uint8Array.of(tag(record.kind)), len, record.bytes);
  }
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/**
 * Seals a vault output's decrypted plaintext to `viewingPublicKey` (33
 * bytes): a fresh one-time key from the helper and a fresh transaction
 * viewing key, under the pool's own transfer cipher.
 */
export async function sealOpening(
  artifacts: VaultArtifacts,
  input: Readonly<{ viewingPublicKey: Uint8Array; plaintext: Uint8Array; signature: string; slot: number; leafIndex: bigint; utxoHash: Uint8Array }>,
): Promise<PublishedOpening> {
  const onetime = (await callVaultHelper(artifacts, "onetimeKey", { viewingPubkey: input.viewingPublicKey })) as { r: Uint8Array; key: Uint8Array };
  const tx = ViewingKey.fromBytes(randomBytes(32) as never);
  const salt = randomBytes(16);
  try {
    const ciphertext = tx.encryptSlot(X25519PublicKey.fromBytes(new Uint8Array(onetime.key) as never), input.plaintext as never, salt as never, input.slot) as Uint8Array;
    return {
      signature: input.signature,
      slot: input.slot,
      leafIndex: input.leafIndex.toString(),
      utxoHash: hex(input.utxoHash),
      r: hex(new Uint8Array(onetime.r)),
      key: hex(new Uint8Array(onetime.key)),
      txViewingPk: hex(tx.publicKey().toBytes()),
      salt: hex(salt),
      ciphertext: hex(new Uint8Array(ciphertext)),
    };
  } finally {
    tx.destroy();
  }
}

/**
 * `outputs` (the chain's) with each published opening in place of the output
 * with its commitment; openings for commitments not among them are dropped.
 */
export function withPublished<T extends ScanOutput>(outputs: readonly T[], published: readonly PublishedOpening[]): T[] {
  if (published.length === 0) return [...outputs];
  const byHash = new Map<string, PublishedOpening>();
  for (const entry of published) {
    try {
      bytesOf(entry.utxoHash, 32);
      byHash.set(entry.utxoHash, entry);
    } catch {
      // a malformed entry is ignored
    }
  }
  return outputs.map((output) => {
    const entry = byHash.get(hex(output.utxoHash));
    if (!entry) return output;
    try {
      return {
        ...output,
        r: bytesOf(entry.r, 33),
        key: bytesOf(entry.key, 33),
        txViewingPk: bytesOf(entry.txViewingPk, 33),
        salt: bytesOf(entry.salt, 16),
        ciphertext: bytesOf(entry.ciphertext),
        slotIndex: Number(entry.slot),
      };
    } catch {
      return output;
    }
  });
}
