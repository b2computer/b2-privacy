import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateKeyPairSigner, type TransactionSigner } from "@solana/kit";
import { REQUEST_PREFIX, B2Error, B2Keys, B2Wallet, connect, encodeVaultRequest, isLoopbackUrl, type B2Connection } from "b2-core";
import { OLD_REQUEST_PREFIXES } from "../helpers/old-names.js";

// Public BIP39 test vectors only.
const ALICE = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const BOB = "legal winner thank year wave sausage worth useful legal winner thank yellow";

/** Any use of this connection fails the test: every guard must fire before I/O. */
const offline = new Proxy({} as B2Connection, {
  get(_target, property) {
    throw new Error(`network touched: connection.${String(property)}`);
  },
});

async function rejection(promise: Promise<unknown>): Promise<B2Error> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(B2Error);
  return error as B2Error;
}

describe("fail-closed guards (no network)", () => {
  let sponsor: TransactionSigner;
  let alice: B2Wallet;
  let bob: B2Wallet;
  let bobRequest: string;

  beforeAll(async () => {
    sponsor = await generateKeyPairSigner();
    alice = await B2Wallet.open({ mnemonic: ALICE, connection: offline, sponsor });
    bob = await B2Wallet.open({ mnemonic: BOB, connection: offline, sponsor });
    bobRequest = bob.request(1);
  });

  afterAll(() => {
    alice.destroy();
    bob.destroy();
  });

  it("refuses a plain Solana address", async () => {
    const error = await rejection(alice.pay(bob.receiveAddress(1), 1n));
    expect([error.code, error.stage]).toEqual(["REQUEST_MISSING_PREFIX", "request"]);
  });

  it("refuses zero, negative, oversized and non-bigint amounts", async () => {
    for (const amount of [0n, -1n, 1n << 64n, 1 as unknown as bigint]) {
      expect((await rejection(alice.pay(bobRequest, amount))).code).toBe("AMOUNT_INVALID");
    }
  });

  it("refuses requests with an old prefix before any network call", async () => {
    const keys = await B2Keys.fromMnemonic(BOB);
    try {
      const vaultRequest = encodeVaultRequest({ claim: new Uint8Array(32).fill(1, 31), viewingPublicKey: keys.receiveKeypair(2).viewingPublicKey() });
      const body = (request: string) => request.slice(REQUEST_PREFIX.length);
      for (const old of OLD_REQUEST_PREFIXES) {
        expect((await rejection(alice.pay(old + body(bobRequest), 1n))).code, old).toBe("REQUEST_MISSING_PREFIX");
        expect((await rejection(alice.vaultDeposit(old + body(vaultRequest), 1n))).code, old).toBe("REQUEST_MISSING_PREFIX");
        expect((await rejection(alice.vaultTransfer(old + body(vaultRequest), 1n))).code, old).toBe("REQUEST_MISSING_PREFIX");
      }
    } finally {
      keys.destroy();
    }
  });

  it("refuses an empty payment list", async () => {
    expect((await rejection(alice.payMany([]))).code).toBe("PAYMENTS_EMPTY");
  });

  it("refuses to pay or spend without a sponsor", async () => {
    const unsponsored = await B2Wallet.open({ mnemonic: ALICE, connection: offline });
    try {
      expect((await rejection(unsponsored.pay(bobRequest, 1n))).code).toBe("SPONSOR_REQUIRED");
      expect((await rejection(unsponsored.spend(1, bobRequest))).code).toBe("SPONSOR_REQUIRED");
    } finally {
      unsponsored.destroy();
    }
  });

  it("refuses a sponsor that is also a participant", async () => {
    const keys = await B2Keys.fromMnemonic(BOB);
    try {
      const recipientAsSponsor = keys.receiveKeypair(1).toSolanaSigner();
      const wallet = await B2Wallet.open({ mnemonic: ALICE, connection: offline, sponsor: recipientAsSponsor });
      try {
        expect((await rejection(wallet.pay(bobRequest, 1n))).code).toBe("SPONSOR_IS_PARTICIPANT");
      } finally {
        wallet.destroy();
      }
    } finally {
      keys.destroy();
    }
  });

  it("refuses a payment from the main wallet to one of its own one-time keys", async () => {
    const error = await rejection(alice.pay(alice.request(3), 1n));
    expect(error.code).toBe("OWN_REQUEST_FROM_MAIN");
  });

  it("never spends from the main wallet through spend()", async () => {
    expect((await rejection(alice.spend(0, bobRequest))).code).toBe("KEY_INDEX_INVALID");
  });

  it("refuses non-loopback endpoints before connecting", async () => {
    const error = await rejection(
      connect({
        endpoints: {
          solanaRpcUrl: "https://api.mainnet-beta.solana.com",
          indexerUrl: "http://127.0.0.1:8784",
          proverUrl: "http://127.0.0.1:3001",
        },
      }),
    );
    expect([error.code, error.stage]).toEqual(["NETWORK_EGRESS_BLOCKED", "network"]);
  });

  it("recognises only loopback hosts", () => {
    expect(isLoopbackUrl("http://127.0.0.1:8899")).toBe(true);
    expect(isLoopbackUrl("http://localhost:3001")).toBe(true);
    expect(isLoopbackUrl("http://[::1]:8784")).toBe(true);
    expect(isLoopbackUrl("https://rpc.example.invalid")).toBe(false);
    expect(isLoopbackUrl("http://127.0.0.1.example.com")).toBe(false);
    expect(isLoopbackUrl("not a url")).toBe(false);
  });
});
