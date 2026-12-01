// The forced reveal of S1 (circuits/universal.rs, `reveal`): a share s
// encrypted to a BabyJubjub key P = ρ·Base8 as
//
//   R = k·Base8,  c = (s + Poseidon(x, y)) mod p,  (x, y) = k·P,
//
// 64 bytes on the wire as S1's transfer instruction carries it: R packed
// (32 bytes, circomlib) then c (32 bytes, big-endian). The holder of ρ
// recomputes (x, y) = ρ·R. As in S1, k is below 2^250: the circuit
// decomposes it into 250 bits.

import { base8, bjEquals, bjMul, inSubgroup, isIdentity, onCurve, packPoint, type BjPoint } from "./babyjub.ts";
import { bigToBytesBE, bytesToBigBE, concatBytes, mod, P, R, randomBytes, randomScalar, SHARE_BOUND } from "./field.ts";
import { poseidon } from "./poseidon.ts";
import { checkShare } from "./shares.ts";
import { validateBjPoint } from "./validate.ts";

export const REVEAL_BYTES = 64;

/** A reveal nonce k with 1 <= k < 2^250, as S1 draws it. */
export function revealNonce(): bigint {
  for (;;) {
    const bytes = randomBytes(32);
    bytes[0]! &= 0x03;
    const k = bytesToBigBE(bytes);
    bytes.fill(0);
    if (k !== 0n) return k;
  }
}

/** The key a reveal is made to: P = ρ·Base8. */
export function revealKey(rho: bigint): BjPoint {
  if (rho <= 0n || rho >= R) throw new Error("a reveal key secret is in [1, r)");
  return base8().mul(rho);
}

function mask(shared: BjPoint): bigint {
  return poseidon(shared.x, shared.y);
}

/** Encrypts share `s` to `key`; `nonce` (k) is random when absent. Poseidon must be `ready()`. */
export function encryptReveal(s: bigint, key: BjPoint, nonce: bigint = revealNonce()): Uint8Array {
  checkShare(s);
  if (!onCurve(key) || isIdentity(key) || !inSubgroup(key)) throw new Error("the reveal key is not a subgroup point");
  if (nonce < 1n || nonce >= SHARE_BOUND) throw new Error("a reveal nonce is in [1, 2^250)");
  const c = mod(s + mask(bjMul(key, nonce)), P);
  return concatBytes(packPoint(base8().mul(nonce)), bigToBytesBE(c, 32));
}

/**
 * The share a reveal carries, for the holder of ρ, accepted only if it is in
 * [1, 2^250) and its point is `expected` (S_bj). Throws otherwise.
 */
export function decryptReveal(reveal: Uint8Array, rho: bigint, expected: BjPoint): bigint {
  if (reveal.length !== REVEAL_BYTES) throw new Error("a reveal is 64 bytes");
  const r = validateBjPoint(reveal.subarray(0, 32));
  const c = bytesToBigBE(reveal.subarray(32));
  if (c >= P) throw new Error("c is not a field element");
  const s = mod(c - mask(bjMul(r, rho)), P);
  if (s < 1n || s >= SHARE_BOUND || !bjEquals(base8().mul(s), expected)) throw new Error("the reveal does not open to the expected share");
  return s;
}

/**
 * Whether a reveal's R is a valid subgroup point, and with ρ, c minus the
 * mask, unchecked: `decryptReveal` is the check a recipient relies on.
 */
export function unmaskReveal(reveal: Uint8Array, rho?: bigint): { valid: boolean; share?: bigint } {
  let r: BjPoint;
  try {
    if (reveal.length !== REVEAL_BYTES) throw new Error("a reveal is 64 bytes");
    r = validateBjPoint(reveal.subarray(0, 32));
  } catch {
    return { valid: false };
  }
  const c = bytesToBigBE(reveal.subarray(32));
  return rho === undefined || c >= P ? { valid: true } : { valid: true, share: mod(c - mask(bjMul(r, rho)), P) };
}

/** An ordinary transfer's reveal: R a uniform subgroup point, c a uniform field element. */
export function dummyReveal(): Uint8Array {
  return concatBytes(packPoint(base8().mul(randomScalar(R))), bigToBytesBE(randomScalar(P), 32));
}
