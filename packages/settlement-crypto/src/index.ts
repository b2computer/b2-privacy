// b2-settlement-crypto: the off-chain cryptography of split-key atomic settlement (SKAS)
// (docs/notes/skas-s2.md). Pure TypeScript, no network and no Node
// APIs; call `ready()` once before anything that hashes with Poseidon.
// Scalars are bigints, which cannot be zeroed: callers keep them no longer
// than needed; byte buffers this package creates for secrets are zeroed.

import { base8, onCurve, type BjPoint } from "./babyjub.ts";
import { bigToBytesBE, bytesToBigBE } from "./field.ts";

export { BASE8, IDENTITY, packPoint, unpackPoint, type BjPoint } from "./babyjub.ts";
export { L, P, R, SHARE_BITS, SHARE_BOUND } from "./field.ts";
export { ready, poseidon } from "./poseidon.ts";
export { deriveShare, randomShare, sharePublic, SHARE_SALT } from "./shares.ts";
export { DLEQ_PROOF_BYTES, DLEQ_TAG, H_BJ_TAG, H_ED_DST, acceptShare, dleqGenerators, proveDleq, verifyDleq } from "./dleq.ts";
export { validateBjPoint, validatePoint } from "./validate.ts";
export { NONCE_TAG, combineScalars, edPublic, scalarSigner, signTransactionAsJ, signWithScalar, splitKeyAddress, validateEdPoint } from "./ed25519.ts";
export { REVEAL_BYTES, decryptReveal, dummyReveal, encryptReveal, revealKey, revealNonce, unmaskReveal } from "./reveal.ts";

/** `scalar·Base8` for 0 <= scalar < 2^256 (a share, a key secret). */
export function bjBaseMul(scalar: bigint): BjPoint {
  return base8().mul(scalar);
}
export { DOMAIN_LOCK, VAULT_TERMS_TAG, lockNullifier, lockOwner, newAuthCode, type LockNoteOpening, type LockTerms } from "./lock.ts";

/** A BabyJubjub point as S1's lock terms carry it: x then y, 32 bytes each, big-endian. */
export function bjToBytes64(point: BjPoint): Uint8Array {
  const bytes = new Uint8Array(64);
  bytes.set(bigToBytesBE(point.x, 32));
  bytes.set(bigToBytesBE(point.y, 32), 32);
  return bytes;
}

export function bjFromBytes64(bytes: Uint8Array): BjPoint {
  if (bytes.length !== 64) throw new Error("a point is 64 bytes");
  const point = { x: bytesToBigBE(bytes.subarray(0, 32)), y: bytesToBigBE(bytes.subarray(32)) };
  if (!onCurve(point)) throw new Error("not a BabyJubjub point");
  return point;
}

export const toBytes32 = (value: bigint) => bigToBytesBE(value, 32);
export const fromBytes32 = (bytes: Uint8Array) => bytesToBigBE(bytes);
