import { describe, expect, it } from "vitest";
import { initializePoseidon } from "@heliuslabs/spr";
import { poseidon } from "@heliuslabs/spr/keypair";
import { DEFAULT_VAULT_ARTIFACTS, DEFAULT_VAULT_CONFIG, B2Error, callVaultHelper, vaultClaim } from "b2-core";

const TAG_CLAIM = 0x766c_7463_6c61_696dn;

function fieldBytes(value: bigint): Uint8Array {
  return Uint8Array.from(Buffer.from(value.toString(16).padStart(64, "0"), "hex"));
}

describe("vault-prover (native helper, needs scripts/build-vault.sh)", () => {
  it("computes claims with the same Poseidon as the TypeScript SDK", async () => {
    await initializePoseidon();
    for (const secret of [1n, 2n ** 247n + 12345n]) {
      const fromCircuit = await vaultClaim(DEFAULT_VAULT_CONFIG, fieldBytes(secret));
      const fromSdk = poseidon([fieldBytes(TAG_CLAIM), fieldBytes(secret)]);
      expect(Buffer.from(fromCircuit).toString("hex")).toBe(Buffer.from(fromSdk).toString("hex"));
    }
  });

  it("refuses a non-canonical secret and unknown operations with typed errors", async () => {
    await expect(vaultClaim(DEFAULT_VAULT_CONFIG, new Uint8Array(32).fill(0xff))).rejects.toMatchObject({
      code: "VAULT_HELPER_FAILED",
      stage: "circuit",
    });
    const error = await callVaultHelper(DEFAULT_VAULT_ARTIFACTS, "unknown", {}).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(B2Error);
  });
});
