// The vault scan cache under concurrent reads. A scripted vault helper (the
// artifacts' transport) holds its "vaultUtxo" check on a latch, so a second
// scan, or a read during `recover()`, runs exactly in the window between a
// helper match and the check that accepts it. No chain, no helper binary.

import { describe, expect, it } from "vitest";
import { decode, encode } from "cborg";
import { EncryptedScheme, decodeConfidential } from "@heliuslabs/spr/transaction";
import { encodeOutputData } from "@heliuslabs/spr/internal";
import {
  B2Error,
  B2Wallet,
  DEFAULT_VAULT_CONFIG,
  MemoryStateStore,
  MemoryTransactionCache,
  B2Keys,
  createVaultScanCache,
  scanVaultOutputs,
  vaultAuthority,
  type B2Connection,
  type VaultConfig,
  type VaultScanOutput,
} from "b2-core";

// Public BIP39 test vector only.
const MNEMONIC = "legal winner thank year wave sausage worth useful legal winner thank yellow";
const CLAIM = new Uint8Array(32).fill(7);
/** First byte of an output's one-time key that the scripted helper recognizes with the address key. */
const MARK = 0xaa;

const u64 = (value: bigint) => {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, value, true);
  return bytes;
};

/** A confidential plaintext: SOL, `amount`, a small blinding, no ring program, no data records. */
function plaintext(amount: bigint, seed: number): Uint8Array {
  const blinding = new Uint8Array(32);
  blinding[31] = seed;
  return Uint8Array.from([...u64(1n), ...u64(amount), ...blinding, 0, 0]);
}

/** The vault helper as a script: recognizes MARK outputs with the address key; "vaultUtxo" may be held or fail. */
function scriptedHelper(amounts: Map<number, bigint>) {
  const held: (() => void)[] = [];
  const state = { hold: false, fail: false, reject: false, checks: 0 };
  const transport = async (request: Uint8Array): Promise<Uint8Array> => {
    const { op, body } = decode(request) as { op: string; body: Record<string, unknown> };
    if (op === "addressKey") return encode({ viewingPubkey: new Uint8Array(32).fill(9) });
    if (op === "claim") return encode({ claim: CLAIM });
    if (op === "scan") {
      const keys = body["keys"] as { kind: string }[];
      const outputs = body["outputs"] as { key: Uint8Array }[];
      const material = keys.findIndex((key) => key.kind === "material");
      const matches = material < 0 ? [] : outputs.flatMap((output, index) => (output.key[0] === MARK ? [{ output: index, key: material, plaintext: plaintext(amounts.get(output.key[1]!)!, output.key[1]!) }] : []));
      return encode({ matches });
    }
    if (op === "vaultUtxo") {
      state.checks++;
      if (state.hold) await new Promise<void>((done) => held.push(done));
      if (state.fail) throw new Error("helper process died");
      if (state.reject) return encode({ error: { name: "commitment", code: "COMMITMENT_MISMATCH", message: "fields do not recompute to the commitment" } });
      return encode({ utxo: {}, claim: CLAIM });
    }
    throw new Error(`unscripted op ${op}`);
  };
  return {
    state,
    transport,
    held: () => held.length,
    release: () => {
      state.hold = false;
      for (const done of held.splice(0)) done();
    },
  };
}

const until = async (condition: () => boolean, ms = 5000) => {
  for (const start = Date.now(); !condition(); ) {
    if (Date.now() - start > ms) throw new Error("timed out waiting");
    await new Promise((done) => setTimeout(done, 5));
  }
};
const settled = <T>(promise: Promise<T>, ms: number) => Promise.race([promise.then(() => true, () => true), new Promise<false>((done) => setTimeout(() => done(false), ms))]);

function output(id: number): VaultScanOutput {
  // Vault one-time keys and R values are 33 bytes.
  const key = new Uint8Array(33);
  key[0] = MARK;
  key[1] = id;
  const utxoHash = new Uint8Array(32);
  utxoHash[31] = id;
  return { signature: `sig${id}` as never, slotIndex: id, r: new Uint8Array(33).fill(id), key, txViewingPk: new Uint8Array(32).fill(1), salt: new Uint8Array(16), ciphertext: new Uint8Array(16), utxoHash: utxoHash as never, leafIndex: BigInt(id) };
}

const conn = { client: { treeId: 1n, solanaRpc: { getProgramAccounts: () => ({ send: async () => [] }) } } } as unknown as B2Connection;
const config = (transport: (request: Uint8Array) => Promise<Uint8Array>): VaultConfig => ({ ...DEFAULT_VAULT_CONFIG, artifacts: { ...DEFAULT_VAULT_CONFIG.artifacts, transport } });

describe("vault scan cache: concurrent reads", () => {
  it("the scripted plaintext decodes as a confidential output", () => {
    expect(decodeConfidential(plaintext(5n, 1)).amount).toBe(5n);
  });

  it("a second scan in the window between a helper match and its check finds every owned output, once", async () => {
    const keys = await B2Keys.fromMnemonic(MNEMONIC);
    const helper = scriptedHelper(new Map([[1, 5n], [2, 7n]]));
    const cache = createVaultScanCache();
    const scan = () => scanVaultOutputs({ conn, config: config(helper.transport), keys: { keypair: (index) => keys.receiveKeypair(index), claim: async () => CLAIM, address: { material: new Uint8Array(32).fill(3), claim: CLAIM } }, outputs: [output(1), output(2)], indices: [], withAddress: true, cache });
    helper.state.hold = true;
    const first = scan();
    await until(() => helper.held() === 1);
    const second = scan();
    await settled(second, 200);
    helper.release();
    const [a, b] = await Promise.all([first, second]);
    expect(b.utxos.map((utxo) => utxo.amount).sort(), "the second scan").toEqual([5n, 7n]);
    expect(a.utxos.map((utxo) => utxo.amount).sort(), "the first scan").toEqual([5n, 7n]);
    expect(cache.found.size, "found is keyed by the output: adding it twice changes nothing").toBe(2);
    const third = await scan();
    expect(third.utxos.length).toBe(2);
  });

  it("a helper that fails while checking an output is an error, not a miss; the output stays untried", async () => {
    const keys = await B2Keys.fromMnemonic(MNEMONIC);
    const helper = scriptedHelper(new Map([[1, 5n]]));
    const cache = createVaultScanCache();
    const scan = () => scanVaultOutputs({ conn, config: config(helper.transport), keys: { keypair: (index) => keys.receiveKeypair(index), claim: async () => CLAIM, address: { material: new Uint8Array(32).fill(3), claim: CLAIM } }, outputs: [output(1)], indices: [], withAddress: true, cache });
    helper.state.fail = true;
    const failed = await scan().then(() => undefined, (error: unknown) => error);
    expect(failed, "the scan reports the helper's failure").toBeInstanceOf(B2Error);
    expect((failed as B2Error).code).toBe("VAULT_HELPER_FAILED");
    expect(cache.found.size).toBe(0);
    expect([...(cache.tried.get("00".repeat(31) + "01") ?? [])], "the failed output is not marked tried").toEqual([]);
    helper.state.fail = false;
    expect((await scan()).utxos.map((utxo) => utxo.amount)).toEqual([5n]);
  });

  it("an output the helper's check rejects stays rejected and is not retried", async () => {
    const keys = await B2Keys.fromMnemonic(MNEMONIC);
    const helper = scriptedHelper(new Map([[1, 5n]]));
    const cache = createVaultScanCache();
    const scan = () => scanVaultOutputs({ conn, config: config(helper.transport), keys: { keypair: (index) => keys.receiveKeypair(index), claim: async () => CLAIM, address: { material: new Uint8Array(32).fill(3), claim: CLAIM } }, outputs: [output(1)], indices: [], withAddress: true, cache });
    helper.state.reject = true;
    expect((await scan()).utxos).toEqual([]);
    const checks = helper.state.checks;
    expect((await scan()).utxos).toEqual([]);
    expect(helper.state.checks, "a rejected output is tried once per key").toBe(checks);
  });
});

describe("wallet recover(): reads during a sync", () => {
  async function wallet() {
    const helper = scriptedHelper(new Map([[1, 5n], [2, 7n]]));
    const tag = (await vaultAuthority(DEFAULT_VAULT_CONFIG.programId)).ownerTag();
    const outputs = [output(1), output(2)];
    const tx = {
      slot: 1n,
      txSignature: "sigtx",
      eventIndex: 0,
      txViewingPublicKey: { toBytes: () => new Uint8Array(32).fill(1) },
      salt: new Uint8Array(16),
      messages: outputs.map((entry) => ({ viewTag: tag, data: entry.r })),
      outputSlots: outputs.map((entry) => ({ viewTag: tag, payload: encodeOutputData(EncryptedScheme.confidential, Uint8Array.from([...entry.key, ...entry.ciphertext])), outputContext: { hash: [...entry.utxoHash], leafIndex: entry.leafIndex } })),
      nullifiers: [],
      proofless: false,
    };
    const reads = { treeTransactions: async () => [tx], vaultTransactions: async () => [tx], transaction: async () => tx };
    const transactions = new MemoryTransactionCache();
    await transactions.put("sigtx", JSON.stringify({ version: 2, signature: "sigtx", slot: "1", err: null, accountKeys: [], instructions: [], innerInstructions: [] }));
    const opened = await B2Wallet.open({ mnemonic: MNEMONIC, connection: { ...conn, vaultReads: reads } as unknown as B2Connection, store: new MemoryStateStore(), transactionCache: transactions, vault: config(helper.transport) });
    return { opened, helper };
  }

  it("a read made while recover() runs never returns fewer outputs than the wallet held before", async () => {
    const { opened, helper } = await wallet();
    await opened.recover();
    const before = (await opened.vaultUtxos()).length;
    expect(before).toBe(2);
    helper.state.hold = true;
    const recovering = opened.recover();
    await until(() => helper.held() > 0);
    const during = opened.vaultUtxos();
    await settled(during, 200);
    helper.release();
    const [read] = await Promise.all([during, recovering]);
    expect(read.length, "outputs read during recover()").toBeGreaterThanOrEqual(before);
    expect((await opened.vaultUtxos()).length).toBe(2);
  });

  it("balances and history count each output once after overlapping reads", async () => {
    const { opened, helper } = await wallet();
    await opened.recover();
    helper.state.hold = true;
    const recovering = opened.recover();
    await until(() => helper.held() > 0);
    const reads = [opened.vaultUtxos(), opened.vaultUtxos()];
    await settled(Promise.all(reads), 200);
    helper.release();
    await Promise.all([recovering, ...reads]);
    const balances = await opened.balances();
    expect(balances.map((entry) => [entry.asset, entry.amount])).toEqual([["SOL", 12n]]);
    const history = await opened.history();
    expect(history.map((entry) => [entry.direction, entry.amount]).sort()).toEqual([["received", 5n], ["received", 7n]]);
  });
});
