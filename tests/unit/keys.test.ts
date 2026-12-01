import { describe, expect, it } from "vitest";
import {
  MAIN_WALLET_INDEX,
  B2Error,
  B2Keys,
  derivationPath,
  generateMnemonic,
  slip10Ed25519,
} from "b2-core";

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

// Public test vectors only: the SLIP-0010 ed25519 vector 1 seed and the
// well-known BIP39 "abandon ... about" mnemonic. Expected values were produced
// with ed25519-hd-key@1.3.0 + @solana/web3.js, independently of this code.
const SLIP10_SEED = Uint8Array.from(Buffer.from("000102030405060708090a0b0c0d0e0f", "hex"));
const PUBLIC_TEST_MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

describe("SLIP-0010 ed25519", () => {
  it("matches the SLIP-0010 test vector 1 chain", () => {
    const H = 0x8000_0000;
    expect(hex(slip10Ed25519(SLIP10_SEED, [0 + H]))).toBe(
      "68e0fe46dfb67e368c75379acec591dad19df3cde26e63b93a8e704f1dade7a3",
    );
    expect(hex(slip10Ed25519(SLIP10_SEED, [0 + H, 1 + H]))).toBe(
      "b1d0bad404bf35da785a64ca1ac54b2617211d2777696fbffaf208f746ae84f2",
    );
    expect(hex(slip10Ed25519(SLIP10_SEED, [0 + H, 1 + H, 2 + H]))).toBe(
      "92a5b23c0b8a99e37d07df3fb9966917f5d06e02ddbd909c7e184371463e9fc9",
    );
  });

  it("refuses non-hardened indices", () => {
    expect(() => slip10Ed25519(SLIP10_SEED, [1])).toThrow(B2Error);
  });
});

describe("B2Keys", () => {
  it("derives m/44'/501'/i'/0' Solana addresses", async () => {
    expect(derivationPath(0)).toBe("m/44'/501'/0'/0'");
    expect(derivationPath(7)).toBe("m/44'/501'/7'/0'");
    const keys = await B2Keys.fromMnemonic(PUBLIC_TEST_MNEMONIC);
    try {
      expect(keys.solanaAddress(MAIN_WALLET_INDEX)).toBe(
        "HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk",
      );
      expect(keys.solanaAddress(1)).toBe("Hh8QwFUA6MtVu1qAoq12ucvFHNwCcVTV7hpWjeY1Hztb");
      expect(keys.solanaAddress(2)).toBe("7WktogJEd2wQ9eH2oWusmcoFTgeYi6rS632UviTBJ2jm");
      expect(keys.solanaAddress(5)).toBe("2EUrWmf5xMmWER9BtDbXbGbZjoL7R3eTDMXYR6H6cKPj");
      expect(keys.mainAddress()).toBe(keys.solanaAddress(0));
    } finally {
      keys.destroy();
    }
  });

  it("derives the shielded keypair from the signing key via ShieldedKeypair.fromKeypair", async () => {
    const a = await B2Keys.fromMnemonic(PUBLIC_TEST_MNEMONIC);
    const b = await B2Keys.fromMnemonic(PUBLIC_TEST_MNEMONIC);
    try {
      const one = a.receiveKeypair(1).shieldedAddress();
      expect(one.solanaAddress()).toBe(a.solanaAddress(1));
      expect(Buffer.from(one.toBytes())).toEqual(
        Buffer.from(b.receiveKeypair(1).shieldedAddress().toBytes()),
      );
      expect(Buffer.from(one.toBytes())).not.toEqual(
        Buffer.from(a.receiveKeypair(2).shieldedAddress().toBytes()),
      );
    } finally {
      a.destroy();
      b.destroy();
    }
  });

  it("never hands out the main wallet as a receive key", async () => {
    const keys = await B2Keys.fromMnemonic(PUBLIC_TEST_MNEMONIC);
    try {
      expect(() => keys.receiveKeypair(0)).toThrow(
        expect.objectContaining({ code: "KEY_INDEX_INVALID" }),
      );
      expect(() => keys.receiveKeypair(-1)).toThrow(B2Error);
      expect(() => keys.receiveKeypair(1.5)).toThrow(B2Error);
      expect(() => keys.receiveKeypair(0x8000_0000)).toThrow(B2Error);
    } finally {
      keys.destroy();
    }
  });

  it("rejects an invalid mnemonic", async () => {
    await expect(B2Keys.fromMnemonic("abandon abandon abandon")).rejects.toMatchObject({
      code: "MNEMONIC_INVALID",
    });
  });

  it("generates a fresh valid 24-word mnemonic each call", async () => {
    const first = generateMnemonic();
    const second = generateMnemonic();
    expect(first.split(" ")).toHaveLength(24);
    expect(first).not.toBe(second);
    (await B2Keys.fromMnemonic(first)).destroy();
  });
});
