// Incremental syncing vs full replay on recorded mainnet transactions:
//   1. Across several syncs (and across session restarts from persisted state),
//      incremental replay produces the exact same UTXO and nullifier roots,
//      root histories, counts, balances and history as a fresh full replay,
//      with zero wallet values in any outgoing request.
//   2. A sync with nothing new does zero tree work (counted, both on
//      TreeMirror.treeReplays and on vault-prover helper invocations).
//   3. Concurrent sync calls share the in-flight sync instead of starting a
//      second one.
//   4. If incremental state and the on-chain tree account ever disagree, sync
//      falls back to a full replay and reports `rebuilt: true`.

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode } from "cborg";
import { afterAll, describe, expect, it } from "vitest";
import { address, getAddressEncoder } from "@solana/kit";
import {
  B2Wallet,
  DEFAULT_VAULT_ARTIFACTS,
  FileStateStore,
  FileTransactionCache,
  MemoryStateStore,
  MemoryTransactionCache,
  SOL,
  callVaultHelper,
  connect,
  generateMnemonic,
  instructionGroups,
  mirrorFor,
  type B2Connection,
  type NetworkRequest,
  type RawTransactionRecord,
  type VaultArtifacts,
  type VaultConfig,
} from "b2-core";
import { seedNeedles, found } from "../browser/needles.js";
import { fakeServer, MAINNET_GENESIS, type FakeServer } from "./fakes.js";

const ROOT = join(new URL("../..", import.meta.url).pathname);
const BETA_PROGRAM = address("E8bEh76PeW959PQTa27YkzZhhkPcgBJwegY6QW43zmz6");
const BETA_STATE = address("B2jzvP9AXmgZENoWgAmEZpQKSN3C8AMjN2McqA6xNo8h");

interface PrefixFixture {
  readonly tree: string;
  readonly poolProgram: string;
  readonly emptyTreeAccountBase64: string;
  readonly listing: readonly { readonly signature: string; readonly ok: boolean; readonly slot: string }[];
  readonly transactions: readonly RawTransactionRecord[];
}

const prefix = JSON.parse(await readFile(new URL("./fixtures/mainnet-tree0-prefix.json", import.meta.url), "utf8")) as PrefixFixture;
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const addressBytes = (value: string) => new Uint8Array(getAddressEncoder().encode(value as never));

const servers: FakeServer[] = [];
const dirs: string[] = [];
const wallets: B2Wallet[] = [];

afterAll(async () => {
  for (const wallet of wallets) wallet.destroy();
  for (const server of servers) await server.close();
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function tempDir(tag: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `b2-inc-${tag}-`));
  dirs.push(dir);
  return dir;
}

type ReplayInput = { slot: bigint; groups: ReturnType<typeof instructionGroups> };
const replayInput = (record: RawTransactionRecord): ReplayInput => ({ slot: BigInt(record.slot), groups: instructionGroups(record) });

/** Synthesizes the exact on-chain TreeAccount bytes after `records` on `emptyBase64`. */
async function treeAccountAfter(emptyBase64: string, tree: string, poolProgram: string, records: readonly RawTransactionRecord[], artifacts: VaultArtifacts = DEFAULT_VAULT_ARTIFACTS): Promise<string> {
  return treeAccountAfterInputs(emptyBase64, tree, poolProgram, records.map(replayInput), artifacts);
}

/** The same from already converted transactions (converting 40,000+ records takes seconds; convert once, slice per cut). */
async function treeAccountAfterInputs(emptyBase64: string, tree: string, poolProgram: string, transactions: readonly ReplayInput[], artifacts: VaultArtifacts = DEFAULT_VAULT_ARTIFACTS): Promise<string> {
  const response = (await callVaultHelper(artifacts, "replayTreeAccount", {
    emptyTreeAccount: new Uint8Array(Buffer.from(emptyBase64, "base64")),
    tree: addressBytes(tree),
    poolProgram: addressBytes(poolProgram),
    transactions,
  })) as { treeAccount: Uint8Array };
  return Buffer.from(response.treeAccount).toString("base64");
}

/** Wraps `base` to count every `vault-prover` invocation by operation name. */
function countedArtifacts(base: VaultArtifacts): { artifacts: VaultArtifacts; counts: Record<string, number>; reset(): void } {
  const counts: Record<string, number> = {};
  const reset = () => {
    for (const key of Object.keys(counts)) delete counts[key];
  };
  const artifacts: VaultArtifacts = {
    ...base,
    transport: async (request) => {
      const op = (decode(request) as { op?: string }).op ?? "?";
      counts[op] = (counts[op] ?? 0) + 1;
      const { spawn } = await import("node:child_process");
      return new Promise<Uint8Array>((resolve, reject) => {
        const child = spawn(base.proverBin, [base.zkDir], { stdio: ["pipe", "pipe", "pipe"] });
        const out: Buffer[] = [];
        child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
        child.on("error", reject);
        child.on("close", (code) => (code === 0 || code === 2 ? resolve(new Uint8Array(Buffer.concat(out))) : reject(new Error(`vault-prover exited ${code}`))));
        child.stdin.end(request);
      });
    },
  };
  return { artifacts, counts, reset };
}

/** A loopback RPC serving recorded mainnet `listing` and `records` up to mutable `state.cut`. */
async function recordedChainRpc(
  listing: readonly { readonly signature: string; readonly ok: boolean; readonly slot: string }[],
  bySig: ReadonlyMap<string, RawTransactionRecord>,
  initialCut: number,
  initialTreeBase64: string,
) {
  const state = { cut: initialCut, treeBase64: initialTreeBase64, listCalls: 0, txCalls: 0, accountCalls: 0 };
  const server = await fakeServer((seen) => {
    const { id, method, params } = JSON.parse(seen.body || "{}") as { id?: number; method?: string; params?: unknown[] };
    const result = (value: unknown) => ({ json: { jsonrpc: "2.0", id, result: value } });
    switch (method) {
      case "getGenesisHash":
        return result(MAINNET_GENESIS);
      case "getProgramAccounts":
        return result([]);
      case "getAccountInfo":
        state.accountCalls++;
        return result({ context: { slot: Number(listing[Math.max(0, state.cut - 1)]?.slot ?? 1) }, value: { data: [state.treeBase64, "base64"], executable: false, lamports: 1_000_000_000, owner: prefix.poolProgram, rentEpoch: 0 } });
      case "getSignaturesForAddress": {
        state.listCalls++;
        const opts = (params?.[1] ?? {}) as { limit?: number; before?: string; until?: string };
        let items = listing.slice(0, state.cut).slice().reverse();
        if (opts.before) {
          const idx = items.findIndex((entry) => entry.signature === opts.before);
          items = idx < 0 ? [] : items.slice(idx + 1);
        }
        if (opts.until) {
          const idx = items.findIndex((entry) => entry.signature === opts.until);
          if (idx >= 0) items = items.slice(0, idx);
        }
        return result(
          items.slice(0, opts.limit ?? 1000).map((entry) => ({
            signature: entry.signature,
            slot: Number(entry.slot),
            err: entry.ok ? null : { InstructionError: [0, "Custom"] },
            blockTime: 1_700_000_000,
            confirmationStatus: "finalized",
          })),
        );
      }
      case "getTransaction": {
        state.txCalls++;
        const sig = params?.[0] as string;
        const rec = bySig.get(sig);
        if (!rec) return result(null);
        return result({
          slot: Number(rec.slot),
          meta: { err: rec.err, loadedAddresses: { writable: [], readonly: [] }, innerInstructions: rec.innerInstructions },
          transaction: { message: { accountKeys: rec.accountKeys, instructions: rec.instructions }, signatures: [rec.signature] },
        });
      }
      default:
        return { status: 400, json: { jsonrpc: "2.0", id, error: { code: -32601, message: `unsupported ${method}` } } };
    }
  });
  servers.push(server);
  return { server, state };
}

describe("incremental sync vs full replay on recorded mainnet transactions", () => {
  const bySig = new Map(prefix.transactions.map((tx) => [tx.signature, tx]));

  it("matches full replay roots, histories and balances across several syncs and across restarts, with zero work when nothing is new", async () => {
    const cuts = [15, 28, 40];
    const treeAt = new Map<number, string>();
    for (const cut of cuts) {
      const okRecords = prefix.listing
        .slice(0, cut)
        .filter((entry) => entry.ok)
        .map((entry) => bySig.get(entry.signature)!);
      treeAt.set(cut, await treeAccountAfter(prefix.emptyTreeAccountBase64, prefix.tree, prefix.poolProgram, okRecords));
    }

    const { server, state: rpcState } = await recordedChainRpc(prefix.listing, bySig, cuts[0]!, treeAt.get(cuts[0]!)!);
    const cacheDir = await tempDir("cache");
    const stateDir = await tempDir("state");
    const mnemonic = generateMnemonic();
    const counted = countedArtifacts(DEFAULT_VAULT_ARTIFACTS);
    const requestLog: NetworkRequest[] = [];
    const conn: B2Connection = await connect({
      endpoints: { solanaRpcUrl: server.url, indexerUrl: "http://127.0.0.1:9", proverUrl: "http://127.0.0.1:9" },
      onRequest: (entry) => requestLog.push(entry),
    });

    const openIncremental = async () => {
      const txCache = new FileTransactionCache(cacheDir);
      const wallet = await B2Wallet.open({
        mnemonic,
        connection: conn,
        store: new FileStateStore(stateDir),
        vault: { programId: BETA_PROGRAM, stateAccount: BETA_STATE, artifacts: counted.artifacts },
        transactionCache: txCache,
      });
      wallets.push(wallet);
      return wallet;
    };

    const openFull = async () => {
      const freshConn = await connect({ endpoints: { solanaRpcUrl: server.url, indexerUrl: "http://127.0.0.1:9", proverUrl: "http://127.0.0.1:9" } });
      const wallet = await B2Wallet.open({
        mnemonic,
        connection: freshConn,
        store: new MemoryStateStore(),
        vault: { programId: BETA_PROGRAM, stateAccount: BETA_STATE, artifacts: DEFAULT_VAULT_ARTIFACTS },
        transactionCache: new MemoryTransactionCache(),
      });
      wallets.push(wallet);
      return wallet;
    };

    // Sync 1 (cut 15), Sync 2 (cut 28 in same session), Sync 3 (cut 40 after closing & reopening from persisted files).
    let wallet = await openIncremental();
    for (const [stepIdx, cut] of cuts.entries()) {
      rpcState.cut = cut;
      rpcState.treeBase64 = treeAt.get(cut)!;
      if (stepIdx === 2) {
        await wallet.flush();
        wallet.destroy();
        wallet = await openIncremental();
      }
      const txBefore = rpcState.txCalls;
      const synced = await wallet.syncAll();
      const txFetched = rpcState.txCalls - txBefore;
      const expectedNew = stepIdx === 0 ? cuts[0]! : cut - cuts[stepIdx - 1]!;
      expect(txFetched, `step ${stepIdx + 1} fetches only new transactions`).toBe(expectedNew);
      expect(synced.mirror.status).toBe("match");
      expect(synced.mirror.rebuilt).toBe(false);
      expect(synced.mirror.utxo.historyEqual).toBe(true);
      expect(synced.mirror.nullifier.historyEqual).toBe(true);

      const full = await openFull();
      const fullSynced = await full.syncAll();
      expect(hex(synced.mirror.utxo.mirrorRoot), `step ${stepIdx + 1} UTXO root`).toBe(hex(fullSynced.mirror.utxo.mirrorRoot));
      expect(hex(synced.mirror.nullifier.mirrorRoot), `step ${stepIdx + 1} nullifier root`).toBe(hex(fullSynced.mirror.nullifier.mirrorRoot));
      expect(synced.mirror.counts, `step ${stepIdx + 1} counts`).toEqual(fullSynced.mirror.counts);
      expect(await wallet.balances(), `step ${stepIdx + 1} balances`).toEqual(await full.balances());
    }

    // Sync with nothing new (in memory, AND after reopening from persisted state): zero tree work, zero helper calls!
    await wallet.flush();
    counted.reset();
    const replaysBefore = wallet.treeMirror.treeReplays;
    const txCallsBefore = rpcState.txCalls;
    const idleSync = await wallet.syncAll();
    expect(idleSync.mirror.status).toBe("match");
    expect(idleSync.mirror.fetched).toBe(0);
    expect(wallet.treeMirror.treeReplays - replaysBefore, "zero tree replays when nothing is new").toBe(0);
    expect(counted.counts, "zero vault-prover calls when nothing is new").toEqual({});
    expect(rpcState.txCalls - txCallsBefore, "zero getTransaction calls when nothing is new").toBe(0);

    // Reopen a brand-new wallet + mirror instance on the persisted cacheDir + stateDir: still zero tree work!
    wallet.destroy();
    const reopened = await openIncremental();
    counted.reset();
    const reopenedReplaysBefore = reopened.treeMirror.treeReplays;
    const reopenedSync = await reopened.syncAll();
    expect(reopenedSync.mirror.status).toBe("match");
    expect(reopened.treeMirror.treeReplays - reopenedReplaysBefore, "zero tree replays after restart when nothing is new").toBe(0);
    expect(counted.counts, "zero vault-prover calls after restart when nothing is new").toEqual({});

    // Request-logger privacy rule: no outgoing request carried any wallet value.
    const needles = await seedNeedles("W", mnemonic, reopened);
    const leaked = requestLog.flatMap((entry) => found(entry.body, needles));
    expect(leaked, "no wallet value in any request").toEqual([]);
  });

  it("serializes concurrent sync calls so no second sync starts while one runs", async () => {
    const okRecords = prefix.listing.slice(0, 20).filter((entry) => entry.ok).map((entry) => bySig.get(entry.signature)!);
    const tree20 = await treeAccountAfter(prefix.emptyTreeAccountBase64, prefix.tree, prefix.poolProgram, okRecords);
    const { server, state: rpcState } = await recordedChainRpc(prefix.listing, bySig, 20, tree20);
    const counted = countedArtifacts(DEFAULT_VAULT_ARTIFACTS);
    const conn = await connect({ endpoints: { solanaRpcUrl: server.url, indexerUrl: "http://127.0.0.1:9", proverUrl: "http://127.0.0.1:9" } });
    const wallet = await B2Wallet.open({
      mnemonic: generateMnemonic(),
      connection: conn,
      store: new MemoryStateStore(),
      vault: { programId: BETA_PROGRAM, stateAccount: BETA_STATE, artifacts: counted.artifacts },
      transactionCache: new MemoryTransactionCache(),
    });
    wallets.push(wallet);

    const results = await Promise.all([wallet.syncAll(), wallet.syncAll(), wallet.syncAll(), wallet.syncAll()]);
    expect(wallet.treeMirror.treeReplays, "one replay shared by all 4 concurrent syncAll calls").toBe(1);
    expect(rpcState.listCalls, "one listing call").toBe(1);
    for (const res of results) expect(res.mirror.status).toBe("match");
  });

  it("falls back to a full replay and reports `rebuilt: true` if incremental state disagrees with the chain", async () => {
    const ok20 = prefix.listing.slice(0, 20).filter((entry) => entry.ok).map((entry) => bySig.get(entry.signature)!);
    const ok30 = prefix.listing.slice(0, 30).filter((entry) => entry.ok).map((entry) => bySig.get(entry.signature)!);
    const tree20 = await treeAccountAfter(prefix.emptyTreeAccountBase64, prefix.tree, prefix.poolProgram, ok20);
    const tree30 = await treeAccountAfter(prefix.emptyTreeAccountBase64, prefix.tree, prefix.poolProgram, ok30);
    const { server, state: rpcState } = await recordedChainRpc(prefix.listing, bySig, 20, tree20);
    const cacheDir = await tempDir("corrupt-cache");
    const conn = await connect({ endpoints: { solanaRpcUrl: server.url, indexerUrl: "http://127.0.0.1:9", proverUrl: "http://127.0.0.1:9" } });
    const mirror = mirrorFor(conn, DEFAULT_VAULT_ARTIFACTS, new FileTransactionCache(cacheDir));
    const first = await mirror.sync();
    expect(first.status).toBe("match");
    expect(first.rebuilt).toBe(false);

    // Corrupt a byte inside the persisted checkpoint on disk, then reopen and sync to cut 30.
    const checkpointFile = join(cacheDir, "mirror.checkpoint");
    const raw = new Uint8Array(await readFile(checkpointFile));
    // Flip a byte in the UTXO root inside the replica header (offset 12 + 80 = 92).
    raw[92] = raw[92]! ^ 0xff;
    await writeFile(checkpointFile, raw);

    rpcState.cut = 30;
    rpcState.treeBase64 = tree30;
    const conn2 = await connect({ endpoints: { solanaRpcUrl: server.url, indexerUrl: "http://127.0.0.1:9", proverUrl: "http://127.0.0.1:9" } });
    const mirror2 = mirrorFor(conn2, DEFAULT_VAULT_ARTIFACTS, new FileTransactionCache(cacheDir));
    const recovered = await mirror2.sync();
    expect(recovered.status).toBe("match");
    expect(recovered.rebuilt, "disagreement fell back to full replay and reported rebuilt").toBe(true);
    expect(recovered.counts.transactions).toBe(30);
  });
});
