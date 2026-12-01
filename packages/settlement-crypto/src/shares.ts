// Key shares: scalars 1 <= s < 2^250, so the same integer is a scalar of both
// Ed25519 (S_ed = s·B) and BabyJubjub (S_bj = s·Base8).

import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { base8, type BjPoint } from "./babyjub.ts";
import { edPublic } from "./ed25519.ts";
import { bytesToBigBE, concatBytes, randomBytes, SHARE_BOUND, u32be, utf8 } from "./field.ts";

export const SHARE_SALT = "b2/settlement/v1";
const SHARE_MODULUS = SHARE_BOUND - 1n;

/** 64 bytes as a big-endian integer, mod (2^250 − 1), plus 1: a share in [1, 2^250). */
function toShare(bytes: Uint8Array): bigint {
  return (bytesToBigBE(bytes) % SHARE_MODULUS) + 1n;
}

/** s = (HKDF-SHA256(seed, salt "b2/settlement/v1", info "share" || u32be(index), 64 bytes) mod (2^250 − 1)) + 1. */
export function deriveShare(seed: Uint8Array, index: number): bigint {
  if (seed.length === 0) throw new Error("an empty seed");
  const okm = hkdf(sha256, seed, utf8(SHARE_SALT), concatBytes(utf8("share"), u32be(index)), 64);
  try {
    return toShare(okm);
  } finally {
    okm.fill(0);
  }
}

/** A share from 64 random bytes, for a market maker that keeps no seed. */
export function randomShare(): bigint {
  const bytes = randomBytes(64);
  try {
    return toShare(bytes);
  } finally {
    bytes.fill(0);
  }
}

export function checkShare(s: bigint): void {
  if (s < 1n || s >= SHARE_BOUND) throw new Error("a share is in [1, 2^250)");
}

/** A share's public forms: S_ed = s·B (32 bytes) and S_bj = s·Base8. */
export function sharePublic(s: bigint): { ed: Uint8Array; bj: BjPoint } {
  checkShare(s);
  return { ed: edPublic(s), bj: base8().mul(s) };
}
