// Permanent fee ledger helpers: seal a claim's treasury fee opening and record it.

import { SOL_ASSET_ID, VAULT_SLOTS, encodeVaultOpeningPlaintext, sealOpening, type PreparedVaultTransfer, type PublishedOpening, type VaultConfig } from "b2-core";
import type { Store } from "./store.ts";

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

/** Seals the change (fee) output of a claim transfer to the treasury viewing key and records it. */
export async function recordFeeOpening(
  store: Store,
  config: VaultConfig,
  prepared: PreparedVaultTransfer,
  signature: string,
  treasuryViewingKey: Uint8Array,
): Promise<PublishedOpening | undefined> {
  const slot = VAULT_SLOTS.transfer.change;
  const output = prepared.created[slot];
  const utxoHash = prepared.outputHashes[slot];
  if (!output || !utxoHash || output.amount <= 0n) return undefined;
  if (store.hasFee(hex(utxoHash))) return undefined;
  const assetId = output.mint?.assetId ?? SOL_ASSET_ID;
  const records = [...output.data.records()].map((record) => ({ kind: record.kind as "ringData" | "utxoData" | "memo", bytes: record.bytes }));
  const plaintext = encodeVaultOpeningPlaintext({ assetId, amount: output.amount, blinding: output.blinding, records });
  // leafIndex is filled when the tx is mirrored; 0 is fine for seal metadata (scan matches on commitment).
  const opening = await sealOpening(config.artifacts, {
    viewingPublicKey: treasuryViewingKey,
    plaintext,
    signature,
    slot,
    leafIndex: 0n,
    utxoHash,
  });
  store.putFee(signature, opening.utxoHash, opening, output.amount);
  return opening;
}
