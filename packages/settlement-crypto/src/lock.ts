// Lock notes as S1 defines them (circuits/lock.rs): the lock hash a lock
// note's claim carries, the authorization code, and the note's SPR nullifier.

import { initializePoseidon } from "@heliuslabs/spr";
import { ProgramOwner } from "@heliuslabs/spr/program";
import { ownerUtxoHash } from "@heliuslabs/spr/transaction";
import { sha256 } from "@noble/hashes/sha2.js";
import type { Address } from "@solana/kit";
import type { BjPoint } from "./babyjub.ts";
import { bigToBytesBE, bytesToBigBE, P, randomBytes, utf8 } from "./field.ts";
import { poseidon } from "./poseidon.ts";

/** `DOMAIN_LOCK`, ASCII "vltlockh" as a u64 (programs/vault/program/src/lib.rs). */
export const DOMAIN_LOCK = 0x766c_746c_6f63_6b68n;
/** SPR's data hash domain, ASCII "DATA" as a u32. */
const DATA_HASH_DOMAIN = 0x4441_5441n;
/** The `VaultTerms` state discriminator: the first 8 bytes of SHA-256("account:VaultTerms"). */
export const VAULT_TERMS_TAG = bytesToBigBE(sha256(utf8("account:VaultTerms")).subarray(0, 8));

export interface LockTerms {
  /** S_c and P_c: the claimant's share point, and the key its reveal is made to. */
  readonly claimantShare: BjPoint;
  readonly claimantKey: BjPoint;
  /** S_r and P_r: the refunder's share point, and the key its reveal is made to. */
  readonly refunderShare: BjPoint;
  readonly refunderKey: BjPoint;
  /** W = Poseidon(w). */
  readonly codeHash: bigint;
  /** T1: the first slot of a REFUND. */
  readonly refundSlot: bigint;
  /** T2: the first slot of a LATE CLAIM; 0 is never. */
  readonly lateClaimSlot: bigint;
  /** O_r: the claim of the REFUND output. */
  readonly refundOwner: bigint;
  /** 0 (entry) or 25 (exit). */
  readonly feeBps: number;
}

/**
 * owner = Poseidon(DOMAIN_LOCK, H_c, H_r, W, T1, T2, O_r, fee_bps), with
 * H_c = Poseidon(S_c.x, S_c.y, P_c.x, P_c.y) and H_r = Poseidon(S_r.x, S_r.y, P_r.x, P_r.y).
 * 32 bytes, big-endian. Poseidon must be `ready()`.
 */
export function lockOwner(terms: LockTerms): Uint8Array {
  const claimant = poseidon(terms.claimantShare.x, terms.claimantShare.y, terms.claimantKey.x, terms.claimantKey.y);
  const refunder = poseidon(terms.refunderShare.x, terms.refunderShare.y, terms.refunderKey.x, terms.refunderKey.y);
  const owner = poseidon(DOMAIN_LOCK, claimant, refunder, terms.codeHash, terms.refundSlot, terms.lateClaimSlot, terms.refundOwner, BigInt(terms.feeBps));
  return bigToBytesBE(owner, 32);
}

/** An authorization code w (31 random bytes as a field element) and W = Poseidon(w). */
export function newAuthCode(): { code: bigint; codeHash: bigint } {
  const bytes = randomBytes(31);
  const code = bytesToBigBE(bytes);
  bytes.fill(0);
  return { code, codeHash: poseidon(code) };
}

/** What both parties of a lock note know: its claim (the lock hash), amount, asset, blinding and tree. */
export interface LockNoteOpening {
  readonly claim: Uint8Array;
  readonly amount: bigint;
  /** The asset's mint address (the SDK's SOL mint for SOL). */
  readonly asset: Address;
  readonly blinding: Uint8Array;
  readonly treeId: number;
  /** The vault PDA's owner hash (`vaultAuthority(programId).ownerHash()`). */
  readonly vaultOwnerHash: Uint8Array;
}

/**
 * The SPR nullifier the pool publishes when the lock note is spent, by any
 * path: Poseidon(utxo_hash, blinding, 0) under the vault PDA's zero nullifier
 * key, with the note's commitment recomputed from its opening.
 */
export async function lockNullifier(opening: LockNoteOpening): Promise<Uint8Array> {
  await initializePoseidon();
  const claim = bytesToBigBE(opening.claim);
  if (claim >= P) throw new Error("the claim is not a field element");
  const dataHash = bigToBytesBE(poseidon(DATA_HASH_DOMAIN, poseidon(VAULT_TERMS_TAG, claim)), 32);
  const utxoHash = ownerUtxoHash({
    owner: opening.vaultOwnerHash as never,
    asset: opening.asset,
    amount: opening.amount,
    blinding: opening.blinding as never,
    treeId: opening.treeId,
    dataHash: dataHash as never,
  });
  const key = ProgramOwner.nullifierKey();
  try {
    return new Uint8Array(key.nullifier(utxoHash, opening.blinding as never));
  } finally {
    key.destroy();
  }
}
