// Ed25519 for the SOL side of a swap: points received from a counterparty,
// the split-key address J = U + M, and signatures from the combined scalar
// x = (u + m) mod L that standard Ed25519 verification (and the Solana
// runtime) accepts.

import { ed25519 } from "@noble/curves/ed25519.js";
import { sha512 } from "@noble/hashes/sha2.js";
import { getAddressDecoder, type Address, type SignatureBytes, type Transaction, type TransactionPartialSigner } from "@solana/kit";
import { bigToBytesLE, bytesToBigLE, concatBytes, equalBytes, L, mod, utf8 } from "./field.ts";

export const EdPoint = ed25519.Point;
export type EdPoint = InstanceType<typeof ed25519.Point>;

export const NONCE_TAG = "b2/settlement/nonce/v1";

/**
 * A counterparty's Ed25519 point: 32 bytes, canonical (y < p, and the encoding
 * it decodes to re-encodes to the same bytes), on the curve, not the identity,
 * and in the prime-order subgroup (no torsion component). Throws otherwise.
 */
export function validateEdPoint(bytes: Uint8Array): EdPoint {
  if (bytes.length !== 32) throw new Error("an Ed25519 point is 32 bytes");
  let point: EdPoint;
  try {
    point = EdPoint.fromBytes(bytes, false);
  } catch {
    throw new Error("not an Ed25519 point");
  }
  if (!equalBytes(point.toBytes(), bytes)) throw new Error("not a canonical Ed25519 encoding");
  if (point.is0()) throw new Error("the identity");
  if (!point.isTorsionFree()) throw new Error("an Ed25519 point with a torsion component");
  return point;
}

/** `scalar·B` as 32 bytes. */
export function edPublic(scalar: bigint): Uint8Array {
  if (scalar <= 0n || scalar >= L) throw new Error("an Ed25519 scalar is in [1, L)");
  return EdPoint.BASE.multiply(scalar).toBytes();
}

/**
 * The split-key address J = U + M of two validated shares, as a Solana
 * address. Refuses J if it is the identity or of small order.
 */
export function splitKeyAddress(userShare: Uint8Array, makerShare: Uint8Array): { address: Address; point: Uint8Array } {
  const j = validateEdPoint(userShare).add(validateEdPoint(makerShare));
  if (j.is0() || j.isSmallOrder()) throw new Error("the split key is the identity or of small order");
  const point = j.toBytes();
  return { address: getAddressDecoder().decode(point), point };
}

/** The combined scalar `x = (u + m) mod L` that signs for J. */
export function combineScalars(u: bigint, m: bigint): bigint {
  const x = mod(u + m, L);
  if (x === 0n) throw new Error("the combined scalar is zero");
  return x;
}

/**
 * An Ed25519 signature by scalar `x` for public key A = x·B:
 * r = SHA-512(NONCE_TAG || x as 32 bytes LE || message) mod L, R = r·B,
 * S = (r + SHA-512(R || A || message)·x) mod L. Verifies as a standard Ed25519 signature.
 */
export function signWithScalar(x: bigint, message: Uint8Array): Uint8Array {
  if (x <= 0n || x >= L) throw new Error("the signing scalar is in [1, L)");
  const secret = bigToBytesLE(x, 32);
  const nonceHash = sha512(concatBytes(utf8(NONCE_TAG), secret, message));
  secret.fill(0);
  const r = mod(bytesToBigLE(nonceHash), L);
  nonceHash.fill(0);
  const big = EdPoint.BASE.multiply(r === 0n ? 1n : r).toBytes();
  const publicKey = EdPoint.BASE.multiply(x).toBytes();
  const k = mod(bytesToBigLE(sha512(concatBytes(big, publicKey, message))), L);
  const s = mod((r === 0n ? 1n : r) + k * x, L);
  return concatBytes(big, bigToBytesLE(s, 32));
}

/** A kit signer for J that signs with scalar `x` (the address is x·B). */
export function scalarSigner(x: bigint): TransactionPartialSigner {
  const address = getAddressDecoder().decode(edPublic(x));
  return Object.freeze({
    address,
    signTransactions: async (transactions: readonly Transaction[]) =>
      transactions.map((transaction) => Object.freeze({ [address]: signWithScalar(x, new Uint8Array(transaction.messageBytes)) as SignatureBytes })),
  });
}

/** Signs a compiled transaction message as J with scalar `x`: its signature slot for J is filled. */
export function signTransactionAsJ<T extends Transaction>(transaction: T, x: bigint): T {
  const address = getAddressDecoder().decode(edPublic(x));
  if (!(address in transaction.signatures)) throw new Error("the transaction does not need J's signature");
  return Object.freeze({ ...transaction, signatures: Object.freeze({ ...transaction.signatures, [address]: signWithScalar(x, new Uint8Array(transaction.messageBytes)) as SignatureBytes }) });
}
