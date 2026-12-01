// Every point received from a counterparty goes through here: a canonical
// encoding, on the curve, not the identity, in the prime-order subgroup.

import { inSubgroup, isIdentity, packPoint, unpackPoint, type BjPoint } from "./babyjub.ts";
import { validateEdPoint, type EdPoint } from "./ed25519.ts";
import { equalBytes } from "./field.ts";

/** A 32-byte packed BabyJubjub point, validated. Throws otherwise. */
export function validateBjPoint(bytes: Uint8Array): BjPoint {
  const point = unpackPoint(bytes);
  if (!point || !equalBytes(packPoint(point), bytes)) throw new Error("not a canonical BabyJubjub point");
  if (isIdentity(point)) throw new Error("the identity");
  if (!inSubgroup(point)) throw new Error("a BabyJubjub point outside the prime-order subgroup");
  return point;
}

export function validatePoint(group: "ed25519", bytes: Uint8Array): EdPoint;
export function validatePoint(group: "babyjub", bytes: Uint8Array): BjPoint;
export function validatePoint(group: "ed25519" | "babyjub", bytes: Uint8Array): EdPoint | BjPoint {
  return group === "ed25519" ? validateEdPoint(bytes) : validateBjPoint(bytes);
}
