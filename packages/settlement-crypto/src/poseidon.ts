// The repo's Poseidon: the pool SDK's (circom parameters, BN254, big-endian
// 32-byte inputs), which packages/core/src/keys.ts initializes and the S1
// circuit's `spr_program::poseidon` matches.

import { initializePoseidon } from "@heliuslabs/spr";
import { poseidon as sdkPoseidon } from "@heliuslabs/spr/internal";
import { bigToBytesBE, bytesToBigBE, P } from "./field.ts";

/** Loads the Poseidon hasher; every function that hashes needs it first. Idempotent. */
export async function ready(): Promise<void> {
  await initializePoseidon();
}

/** Poseidon over field elements (1 to 12 inputs). */
export function poseidon(...inputs: readonly bigint[]): bigint {
  for (const input of inputs) if (input < 0n || input >= P) throw new Error("a Poseidon input is a field element");
  return bytesToBigBE(sdkPoseidon(inputs.map((input) => bigToBytesBE(input, 32))));
}
