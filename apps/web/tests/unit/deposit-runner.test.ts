// W12 unit tests:
// - E: locking the wallet zeroes the deposit seed in DepositRunner.
// - Entry-only b2: transfer codes round-trip with checksum verification.

import { describe, expect, it } from "vitest";
import { B2Keys, DEFAULT_VAULT_CONFIG, encodeVaultAddress, generateMnemonic, vaultClaim } from "b2-core";
import { CodeChecksumError, encodeCode, expandSeed, isShortCode, parseShortCode } from "b2-settlement-client";

(globalThis as Record<string, unknown>)["__B2_WEB__"] = {
  network: "localnet",
  entryMm: "",
  exitMm: "",
  relayUrl: "http://127.0.0.1:8787",
  vaultProgramId: DEFAULT_VAULT_CONFIG.programId,
};

const { DepositRunner } = await import("../../src/deposit-runner.js");

describe("W12 unit: deposit seed zeroing (E) and b2: transfer codes", () => {
  it("E: closing DepositRunner (called on wallet lock) zeroes the deposit seed in place", async () => {
    const seed = new Uint8Array(32);
    for (let i = 0; i < seed.length; i++) seed[i] = (i * 17 + 1) & 0xff;
    expect(seed.some((byte) => byte !== 0)).toBe(true);

    const runner = new DepositRunner({
      connect: () => Promise.reject(new Error("unused")),
      vault: () => DEFAULT_VAULT_CONFIG,
      relayFetch: () => Promise.reject(new Error("unused")),
      pool: { loaded: () => true, ready: () => Promise.resolve() },
      load: async () => JSON.stringify({ next: 0, deposits: [] }),
      save: async () => undefined,
      emit: () => undefined,
    });

    const keys = await B2Keys.fromMnemonic(generateMnemonic());
    const claim = await vaultClaim(DEFAULT_VAULT_CONFIG, keys.vaultSecret(1));
    await runner.open({
      seed,
      request: { version: 3, claim, viewingPublicKey: keys.receiveKeypair(1).viewingPublicKey() },
      credited: async () => false,
      fresh: true,
    });
    expect(seed.some((byte) => byte !== 0)).toBe(true);

    runner.close();
    expect(seed.every((byte) => byte === 0)).toBe(true);
    keys.destroy();
  });

  it("b2: entry-only transfer code encodes, parses and rejects tampered characters", async () => {
    const keys = await B2Keys.fromMnemonic(generateMnemonic());
    const claim = await vaultClaim(DEFAULT_VAULT_CONFIG, keys.vaultSecret(1));
    const b2Address = encodeVaultAddress({ viewingPublicKey: keys.receiveKeypair(1).viewingPublicKey(), claim });
    const shortSeed = new Uint8Array(16).fill(42);
    const startedAt = Math.floor(Date.now() / 1000) * 1000;
    const code = encodeCode({
      seed: expandSeed(shortSeed),
      shortSeed,
      amount: 100_000_000n,
      destination: "11111111111111111111111111111111" as never,
      b2Destination: b2Address,
      level: "fast",
      entryMm: "http://127.0.0.1:9801",
      exitMm: "http://127.0.0.1:9802",
      startedAt,
    });
    expect(isShortCode(code)).toBe(true);
    const parsed = parseShortCode(code);
    expect(parsed.b2Destination).toBe(b2Address);
    expect(parsed.startedAt).toBe(startedAt);
    expect([...parsed.shortSeed]).toEqual([...shortSeed]);

    // Flip one character: checksum rejects it.
    const bad = code.slice(0, -1) + (code.endsWith("1") ? "2" : "1");
    expect(() => parseShortCode(bad)).toThrow(CodeChecksumError);
    keys.destroy();
  });
});
