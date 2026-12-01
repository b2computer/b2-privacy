import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  REQUEST_PREFIX,
  VAULT_REQUEST_VERSION,
  B2Error,
  B2Keys,
  decodeRequest,
  decodeVaultRequest,
  encodeRequest,
  encodeVaultRequest,
} from "b2-core";
import { OLD_REQUEST_PREFIXES } from "../helpers/old-names.js";

// Public BIP39 test vector only.
const MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const BN254_SCALAR_ORDER = BigInt("21888242871839275222246405745257275088548364400416034343698204186575808495617");

function fieldBytes(value: bigint): Uint8Array {
  return Uint8Array.from(Buffer.from(value.toString(16).padStart(64, "0"), "hex"));
}

describe("vault requests and secrets", () => {
  let keys: B2Keys;

  beforeAll(async () => {
    keys = await B2Keys.fromMnemonic(MNEMONIC);
  });
  afterAll(() => keys.destroy());

  it("round-trips a version-2 request: claim and viewing public key", () => {
    const viewingPublicKey = keys.receiveKeypair(1).viewingPublicKey();
    const claim = fieldBytes(123456789n);
    const request = encodeVaultRequest({ claim, viewingPublicKey });
    expect(request.startsWith("b2:")).toBe(true);
    const decoded = decodeVaultRequest(request);
    expect(decoded.version).toBe(VAULT_REQUEST_VERSION);
    expect(Buffer.from(decoded.claim)).toEqual(Buffer.from(claim));
    expect(decoded.viewingPublicKey.equals(viewingPublicKey)).toBe(true);
  });

  it("rejects a version-2 request with an old prefix", () => {
    const request = encodeVaultRequest({ claim: fieldBytes(7n), viewingPublicKey: keys.receiveKeypair(1).viewingPublicKey() });
    for (const old of OLD_REQUEST_PREFIXES) {
      expect(() => decodeVaultRequest(old + request.slice(REQUEST_PREFIX.length)), old).toThrow(
        expect.objectContaining({ name: "B2Error", code: "REQUEST_MISSING_PREFIX" }),
      );
    }
  });

  it("keeps the two request kinds apart", () => {
    const vaultRequest = encodeVaultRequest({ claim: fieldBytes(1n), viewingPublicKey: keys.receiveKeypair(1).viewingPublicKey() });
    const oneTime = encodeRequest(keys.receiveKeypair(1).shieldedAddress());
    expect(() => decodeRequest(vaultRequest)).toThrow(expect.objectContaining({ code: "REQUEST_WRONG_KIND" }));
    expect(() => decodeVaultRequest(oneTime)).toThrow(expect.objectContaining({ code: "REQUEST_WRONG_KIND" }));
    expect(() => decodeVaultRequest(keys.solanaAddress(1))).toThrow(expect.objectContaining({ code: "REQUEST_MISSING_PREFIX" }));
  });

  it("refuses a claim outside the field", () => {
    const viewingPublicKey = keys.receiveKeypair(1).viewingPublicKey();
    expect(() => encodeVaultRequest({ claim: fieldBytes(BN254_SCALAR_ORDER), viewingPublicKey })).toThrow(
      expect.objectContaining({ code: "REQUEST_BAD_CLAIM" }),
    );
    expect(() => encodeVaultRequest({ claim: new Uint8Array(31), viewingPublicKey })).toThrow(B2Error);
  });

  it("derives a deterministic per-key vault secret that fits the field", async () => {
    const again = await B2Keys.fromMnemonic(MNEMONIC);
    try {
      const one = keys.vaultSecret(1);
      expect(Buffer.from(again.vaultSecret(1))).toEqual(Buffer.from(one));
      expect(Buffer.from(keys.vaultSecret(2))).not.toEqual(Buffer.from(one));
      expect(one).toHaveLength(32);
      expect(one[0]).toBe(0);
      expect(() => keys.vaultSecret(0)).toThrow(expect.objectContaining({ code: "KEY_INDEX_INVALID" }));
    } finally {
      again.destroy();
    }
  });
});
