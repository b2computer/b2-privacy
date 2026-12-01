import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { generateKeyPairSigner } from "@solana/kit";
import { FileStateStore, B2Error, B2Wallet, type B2Connection } from "b2-core";

// Public BIP39 test vector only.
const MNEMONIC = "legal winner thank year wave sausage worth useful legal winner thank yellow";

/** Any use of this connection fails the test: these rules hold before any I/O. */
const offline = new Proxy({} as B2Connection, {
  get(_target, property) {
    throw new Error(`network touched: connection.${String(property)}`);
  },
});

async function code(attempt: Promise<unknown> | (() => unknown)): Promise<string> {
  try {
    await (typeof attempt === "function" ? attempt() : attempt);
    return "ACCEPTED";
  } catch (error) {
    expect(error).toBeInstanceOf(B2Error);
    return (error as B2Error).code;
  }
}

describe("wallet rules: a request index is used once", () => {
  const dirs: string[] = [];
  afterAll(async () => {
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  });

  it("refuses a second request at the same index, of either kind, with a typed error", async () => {
    const wallet = await B2Wallet.open({ mnemonic: MNEMONIC, connection: offline, sponsor: await generateKeyPairSigner() });
    try {
      wallet.request(1);
      expect(await code(() => wallet.request(1))).toBe("REQUEST_INDEX_USED");
      expect(await code(wallet.vaultRequest(1))).toBe("REQUEST_INDEX_USED");
      await wallet.vaultRequest(2);
      expect(await code(wallet.vaultRequest(2))).toBe("REQUEST_INDEX_USED");
      expect(await code(() => wallet.request(2))).toBe("REQUEST_INDEX_USED");
      expect(wallet.usedIndices()).toEqual([1, 2]);
    } finally {
      wallet.destroy();
    }
  });

  it("remembers used indices across sessions through the state store, without key material", async () => {
    const dir = await mkdtemp(join(tmpdir(), "b2-rules-"));
    dirs.push(dir);
    const first = await B2Wallet.open({ mnemonic: MNEMONIC, connection: offline, store: new FileStateStore(dir) });
    await first.vaultRequest(3);
    first.request(5);
    await first.vaultRequest(6);
    await first.flush();
    first.destroy();

    const record = JSON.parse(await readFile(join(dir, "wallet.json"), "utf8")) as Record<string, unknown>;
    expect(record).toEqual({ version: 1, used: [3, 5, 6] });

    const second = await B2Wallet.open({ mnemonic: MNEMONIC, connection: offline, store: new FileStateStore(dir) });
    try {
      expect(await code(second.vaultRequest(3))).toBe("REQUEST_INDEX_USED");
      expect(await code(() => second.request(5))).toBe("REQUEST_INDEX_USED");
      expect(await code(second.vaultRequest(4))).toBe("ACCEPTED");
    } finally {
      second.destroy();
    }
  });
});
