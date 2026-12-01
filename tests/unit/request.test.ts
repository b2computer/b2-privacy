import { beforeAll, describe, expect, it } from "vitest";
import type { ShieldedAddress } from "@heliuslabs/spr";
import { getBase58Decoder, getBase58Encoder } from "@solana/kit";
import {
  REQUEST_PREFIX,
  REQUEST_VERSION,
  B2Error,
  B2Keys,
  decodeRequest,
  encodeRequest,
} from "b2-core";
import { OLD_REQUEST_PREFIXES } from "../helpers/old-names.js";

const PUBLIC_TEST_MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

const base58 = {
  encode: (bytes: Uint8Array): string => getBase58Decoder().decode(bytes),
  decode: (text: string): Uint8Array => new Uint8Array(getBase58Encoder().encode(text)),
};

function payloadOf(request: string): Uint8Array {
  return base58.decode(request.slice(REQUEST_PREFIX.length));
}

describe("payment request encoding", () => {
  let keys: B2Keys;
  let address: ShieldedAddress;
  let request: string;

  beforeAll(async () => {
    keys = await B2Keys.fromMnemonic(PUBLIC_TEST_MNEMONIC);
    address = keys.receiveKeypair(1).shieldedAddress();
    request = encodeRequest(address);
  });

  it("is b2: + base58(version || shielded address || 4-byte checksum)", () => {
    expect(REQUEST_PREFIX).toBe("b2:");
    expect(request.startsWith("b2:")).toBe(true);
    const payload = payloadOf(request);
    expect(payload).toHaveLength(1 + address.toBytes().length + 4);
    expect(payload[0]).toBe(REQUEST_VERSION);
    expect(Buffer.from(payload.subarray(1, 1 + address.toBytes().length))).toEqual(
      Buffer.from(address.toBytes()),
    );
  });

  it("round-trips the full shielded address (signing, nullifier, viewing keys)", () => {
    const decoded = decodeRequest(request);
    expect(Buffer.from(decoded.address.toBytes())).toEqual(Buffer.from(address.toBytes()));
    expect(decoded.solanaAddress).toBe(keys.solanaAddress(1));
    expect(Buffer.from(decoded.address.nullifierPublicKey)).toEqual(
      Buffer.from(address.nullifierPublicKey),
    );
    expect(Buffer.from(decoded.address.viewingPublicKey.toBytes())).toEqual(
      Buffer.from(address.viewingPublicKey.toBytes()),
    );
  });

  it("rejects a version-1 request with an old prefix", () => {
    for (const old of OLD_REQUEST_PREFIXES) {
      expect(() => decodeRequest(old + request.slice(REQUEST_PREFIX.length)), old).toThrow(
        expect.objectContaining({ name: "B2Error", code: "REQUEST_MISSING_PREFIX" }),
      );
    }
  });

  it("rejects an ordinary Solana address", () => {
    expect(() => decodeRequest(keys.solanaAddress(1))).toThrow(
      expect.objectContaining({ code: "REQUEST_MISSING_PREFIX" }),
    );
    expect(() => decodeRequest(`${REQUEST_PREFIX}${keys.solanaAddress(1)}`)).toThrow(B2Error);
  });

  it("rejects a flipped checksum, payload byte, or version", () => {
    const payload = payloadOf(request);
    const flip = (index: number): string => {
      const copy = new Uint8Array(payload);
      copy[index] = (copy[index] ?? 0) ^ 0x01;
      return REQUEST_PREFIX + base58.encode(copy);
    };
    expect(() => decodeRequest(flip(payload.length - 1))).toThrow(
      expect.objectContaining({ code: "REQUEST_BAD_CHECKSUM" }),
    );
    expect(() => decodeRequest(flip(40))).toThrow(
      expect.objectContaining({ code: "REQUEST_BAD_CHECKSUM" }),
    );
    expect(() => decodeRequest(flip(0))).toThrow(B2Error);
  });

  it("rejects truncation, junk and non-strings", () => {
    expect(() => decodeRequest(request.slice(0, -3))).toThrow(B2Error);
    expect(() => decodeRequest(`${REQUEST_PREFIX}0OIl`)).toThrow(
      expect.objectContaining({ code: "REQUEST_BAD_ENCODING" }),
    );
    expect(() => decodeRequest(REQUEST_PREFIX)).toThrow(B2Error);
    expect(() => decodeRequest(42 as unknown as string)).toThrow(B2Error);
    expect(() => decodeRequest(` ${request}`)).toThrow(B2Error);
  });
});
