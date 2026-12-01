// Milestone S5c, before B6: market makers as they run on the server. Each has
// a chain cache (MM_CHAIN_CACHE_DIR) seeded from a web snapshot
// (MM_SNAPSHOT_FILE) on its first start, is in sync before it serves, and
// resumes from its cache after a restart instead of replaying the pool. MM1's
// inventory comes from apps/mm/src/shield.ts; apps/mm/src/sweep-now.ts makes
// one session's sweep due despite the mainnet sweep delay.

import { writeFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { createKeyPairSignerFromBytes, generateKeyPairSigner, lamports, type Address } from "@solana/kit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { B2Wallet, DEFAULT_VAULT_CONFIG, MemoryStateStore, RelayClient, connect, generateMnemonic, type B2Connection } from "b2-core";
import { Chain, decodeCode, entryAmounts, exitAmounts, planParts, startMove } from "b2-settlement-client";
import { createMm, freePort, newKeypairBytes, type MmProcess } from "../../scripts/localnet-mm.ts";
import { GENEROUS_LIMITS, startRelay, type LocalnetRelay } from "../../scripts/localnet-relay.ts";

const config = DEFAULT_VAULT_CONFIG;
const SOL_1 = 1_000_000_000n;
let conn: B2Connection;
let chain: Chain;
let work: string;
let relay: LocalnetRelay;
const mms: MmProcess[] = [];

async function airdrop(to: Address, amount: bigint): Promise<void> {
  await conn.client.confirmTransaction(await conn.client.solanaRpc.requestAirdrop(to, lamports(amount)).send());
}

async function until(check: () => Promise<boolean>, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  return check();
}

beforeAll(async () => {
  conn = await connect();
  chain = new Chain(conn, config);
  work = await mkdtemp(join(tmpdir(), "b2-s5c-mm-"));
  relay = await startRelay({ port: await freePort(), limits: GENEROUS_LIMITS });
}, 300_000);

afterAll(async () => {
  for (const mm of mms) await mm.stop().catch(() => undefined);
  await relay?.stop();
  await rm(work, { recursive: true, force: true });
});

describe("S5c: market makers with a snapshot and a chain cache", () => {
  it("start from a web snapshot, take a shielded inventory, serve a fast move, sweep on demand, and restart from their cache", async () => {
    // The localnet's web snapshot, as scripts/snapshot-web.ts makes mainnet's.
    const exporter = await B2Wallet.open({ mnemonic: generateMnemonic(), connection: conn, store: new MemoryStateStore() });
    await exporter.syncAll();
    const snapshot = join(work, "snapshot.bin.gz");
    await writeFile(snapshot, gzipSync((await exporter.exportWebSnapshot()).bytes));
    exporter.destroy();

    // The mainnet sweep delay (MM_SWEEP_MIN_S=600).
    const deadlines = { entryRefund: 60n, entryLateClaim: 120n, exitRefund: 150n };
    for (const [name, role] of [["mm1", "entry"], ["mm2", "exit"]] as const) {
      const cache = join(work, `${name}-chain`);
      mms.push(await createMm(work, { name, role, deadlines, env: { MM_SNAPSHOT_FILE: snapshot, MM_CHAIN_CACHE_DIR: cache, MM_SWEEP_MIN_S: "600", MM_SWEEP_MAX_S: "600" } }));
      expect((await readdir(cache)).length, `${name}: the cache holds the imported chain`).toBeGreaterThan(0);
      expect(mms.at(-1)!.chainSource).toBe("snapshot");
    }
    const [mm1, mm2] = mms as [MmProcess, MmProcess];
    const inventory = async () => ((await (await fetch(`${mm1.url}/health`)).json()) as { inventory: string }).inventory;
    expect(await inventory()).toBe("low");

    // MM1's wallet, shielded in two deposits at the cap while MM1 is stopped.
    const walletFile = join(work, "mm1-wallet.json");
    const walletBytes = newKeypairBytes();
    await writeFile(walletFile, JSON.stringify(walletBytes), { mode: 0o600 });
    const wallet = await createKeyPairSignerFromBytes(Uint8Array.from(walletBytes));
    await airdrop(wallet.address, 2_100_000_000n);
    await mm1.stop();
    await expect(mm1.tool("shield.ts", [walletFile, "1000000001", "1"])).rejects.toThrow(/each deposit/);
    const shielded = await mm1.tool("shield.ts", [walletFile, SOL_1.toString(), "2"]);
    expect(shielded.match(/^shielded 1000000000 lamports: \w+$/gm)).toHaveLength(2);
    expect(await chain.balance(wallet.address), "the fee payer pays the fees").toBe(100_000_000n);
    await mm1.start();
    expect(mm1.chainSource).toBe("cache");
    expect(await inventory()).toBe("enough");

    const move = async () => {
      const amount = 100_000_000n;
      const to = (await generateKeyPairSigner()).address;
      const funder = await generateKeyPairSigner();
      await airdrop(funder.address, SOL_1);
      const started = await startMove({ amount, destination: to, level: "fast", entryMm: mm1.url, exitMm: mm2.url }, { entryConn: conn, exitConn: conn, config, relay: new RelayClient(relay.url), pollMs: 500 });
      await chain.transfer(funder, started.depositAddress, amount);
      await started.move.run();
      const parts = planParts(decodeCode(started.move.longCode).seed, entryAmounts(amount).value, "fast");
      expect(await chain.balance(to)).toBe(parts.reduce((sum, part) => sum + exitAmounts(part.value).payout, 0n));
      return started.depositAddress;
    };
    const j = await move();

    // J waits on its sweep delay; sweep-now makes this one session due.
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    expect(await chain.balance(j), "J holds the deposit until its sweep").toBeGreaterThan(0n);
    for (const mm of mms) {
      await mm.stop();
      expect(await mm.tool("sweep-now.ts"), `${mm.name}: sweep-now`).toMatch(/^(1 \w+ session: its sweep is due now|0 sessions wait on a sweep)$/m);
      await mm.start();
      expect(mm.chainSource).toBe("cache");
    }
    expect(await until(async () => (await chain.balance(j)) === 0n, 120_000), "J is swept").toBe(true);

    // A restart resumes from the cache: quick, in sync, and the next move works.
    for (const mm of mms) {
      const began = Date.now();
      await mm.restart();
      expect(Date.now() - began, `${mm.name} restarts from its cache`).toBeLessThan(60_000);
      expect(mm.chainSource).toBe("cache");
    }
    await move();

    // Behind Caddy (MM_TRUST_PROXY=1): the rate limit counts each forwarded client, not the proxy.
    await mm2.restart({ MM_TRUST_PROXY: "1", MM_RATE_LIMIT_PER_MINUTE: "3" });
    const asClient = (client: string) => fetch(`${mm2.url}/config`, { headers: { "x-forwarded-for": `198.51.100.9, ${client}` } }).then((response) => response.status);
    expect([await asClient("203.0.113.1"), await asClient("203.0.113.1"), await asClient("203.0.113.1"), await asClient("203.0.113.1")]).toEqual([200, 200, 200, 429]);
    expect(await asClient("203.0.113.2")).toBe(200);
  }, 1_800_000);
});
