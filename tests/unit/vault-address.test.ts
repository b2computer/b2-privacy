import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { getBase58Decoder, getBase58Encoder } from "@solana/kit";
import { ViewingKey } from "@heliuslabs/spr/keypair";
import {
  REQUEST_PREFIX,
  VAULT_ADDRESS_VERSION,
  decodeVaultAddress,
  decodeVaultPayee,
  decodeVaultRequest,
  encodeVaultAddress,
  encodeVaultRequest,
} from "b2-core";

const base58 = { encode: (bytes: Uint8Array) => getBase58Decoder().decode(bytes), decode: (text: string) => new Uint8Array(getBase58Encoder().encode(text)) };
const claim = Uint8Array.from(Buffer.from("01".padStart(64, "0"), "hex"));

function payloadOf(text: string): Uint8Array {
  return base58.decode(text.slice(REQUEST_PREFIX.length));
}

function rechecksummed(payload: Uint8Array): string {
  // Re-sign a modified head with a valid checksum, so only the field under test is wrong.
  const head = payload.subarray(0, payload.length - 4);
  const sum = createHash("sha256").update(createHash("sha256").update(head).digest()).digest().subarray(0, 4);
  return REQUEST_PREFIX + base58.encode(Buffer.concat([head, sum]));
}

describe("reusable vault address (version 3)", () => {
  const viewingPublicKey = ViewingKey.generate().publicKey();

  it("encodes V (33 bytes) then C (32 bytes) behind version 3 and round-trips", () => {
    const address = encodeVaultAddress({ viewingPublicKey, claim });
    expect(address.startsWith("b2:")).toBe(true);
    const payload = payloadOf(address);
    expect(payload[0]).toBe(VAULT_ADDRESS_VERSION);
    expect(VAULT_ADDRESS_VERSION).toBe(3);
    expect(Buffer.from(payload.subarray(1, 34))).toEqual(Buffer.from(viewingPublicKey.toBytes()));
    expect(Buffer.from(payload.subarray(34, 66))).toEqual(Buffer.from(claim));
    const decoded = decodeVaultAddress(address);
    expect(decoded.viewingPublicKey.equals(viewingPublicKey)).toBe(true);
    expect(Buffer.from(decoded.claim)).toEqual(Buffer.from(claim));
    expect(decodeVaultPayee(address).version).toBe(3);
  });

  it("refuses a wrong version, length or checksum, and keeps addresses apart from requests", () => {
    const address = encodeVaultAddress({ viewingPublicKey, claim });
    const payload = payloadOf(address);
    const wrongVersion = new Uint8Array(payload);
    wrongVersion[0] = 9;
    expect(() => decodeVaultAddress(rechecksummed(wrongVersion))).toThrow(expect.objectContaining({ code: "REQUEST_UNSUPPORTED_VERSION" }));
    expect(() => decodeVaultAddress(rechecksummed(Buffer.concat([payload.subarray(0, payload.length - 5), payload.subarray(payload.length - 4)])))).toThrow(
      expect.objectContaining({ code: "REQUEST_BAD_LENGTH" }),
    );
    const flipped = new Uint8Array(payload);
    flipped[payload.length - 1] = (flipped[payload.length - 1] ?? 0) ^ 1;
    expect(() => decodeVaultAddress(REQUEST_PREFIX + base58.encode(flipped))).toThrow(expect.objectContaining({ code: "REQUEST_BAD_CHECKSUM" }));
    const request = encodeVaultRequest({ claim, viewingPublicKey });
    expect(() => decodeVaultAddress(request)).toThrow(expect.objectContaining({ code: "REQUEST_WRONG_KIND" }));
    expect(() => decodeVaultRequest(address)).toThrow(expect.objectContaining({ code: "REQUEST_WRONG_KIND" }));
    expect(decodeVaultPayee(request).version).toBe(2);
  });
});
