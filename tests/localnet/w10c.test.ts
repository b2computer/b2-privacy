// Milestone W10c on localnet: a private deposit into a B2 wallet through the
// entry market maker (the entry leg of "Send privately"), its claim paying
// the wallet's own address. MM1 is a market maker process; the client's vault
// transactions go through the fee relay. Deadlines are a few dozen slots.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSigner, lamports, type Address, type KeyPairSigner } from "@solana/kit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { B2Wallet, DEFAULT_VAULT_CONFIG, MemoryStateStore, RelayClient, SOL, connect, decodeVaultPayee, generateMnemonic, type B2Connection } from "b2-core";
import { Chain, entryAmounts, resumeDeposit, spreadOf, startDeposit, type DepositWallet, type MoveDeps, type MoveEvent, type Terms } from "b2-settlement-client";
import { createMm, freePort, type MmProcess } from "../../scripts/localnet-mm.ts";
import { GENEROUS_LIMITS, startRelay, type LocalnetRelay } from "../../scripts/localnet-relay.ts";

const config = DEFAULT_VAULT_CONFIG;
const DEADLINES = { entryRefund: 40n, entryLateClaim: 80n, exitRefund: 150n };
const SOL_1 = 1_000_000_000n;

let conn: B2Connection;
let chain: Chain;
let work: string;
let relay: LocalnetRelay;
let mm1: MmProcess;
let wallet: B2Wallet;
let depositWallet: DepositWallet;
const mnemonic = generateMnemonic();
let sponsor: KeyPairSigner;
const depositSeed = crypto.getRandomValues(new Uint8Array(32));

async function funder(amount: bigint): Promise<KeyPairSigner> {
  const signer = await generateKeyPairSigner();
  await conn.client.confirmTransaction(await conn.client.solanaRpc.requestAirdrop(signer.address, lamports(amount + SOL_1)).send());
  return signer;
}

function deps(events: MoveEvent[] = []): MoveDeps {
  return { entryConn: conn, exitConn: conn, config, relay: new RelayClient(relay.url), pollMs: 500, onEvent: (event) => void events.push(event) };
}

/** The wallet's private SOL, after a sync. */
async function privateSol(of = wallet): Promise<bigint> {
  await of.syncAll();
  return (await of.balances()).find((entry) => entry.asset === "SOL")?.amount ?? 0n;
}

async function entryValue(amount: bigint): Promise<bigint> {
  return entryAmounts(amount, spreadOf((await (await fetch(`${mm1.url}/config`)).json()) as Terms)).value;
}

beforeAll(async () => {
  conn = await connect();
  chain = new Chain(conn, config);
  work = await mkdtemp(join(tmpdir(), "b2-w10c-"));
  relay = await startRelay({ port: await freePort(), limits: GENEROUS_LIMITS });
  mm1 = await createMm(work, { name: "mm1", role: "entry", shield: 8n * SOL_1, deadlines: DEADLINES });
  sponsor = await funder(SOL_1);
  wallet = await B2Wallet.open({ mnemonic, connection: conn, sponsor, store: new MemoryStateStore() });
  const request = decodeVaultPayee(await wallet.address());
  depositWallet = {
    seed: depositSeed,
    request,
    credited: async (signature) => {
      await wallet.syncAll();
      return (await wallet.vaultUtxos()).some((note) => note.signature === signature && note.amount > 0n);
    },
  };
}, 600_000);

afterAll(async () => {
  wallet?.destroy();
  await mm1?.stop().catch(() => undefined);
  await relay?.stop();
  await rm(work, { recursive: true, force: true });
});

describe("W10c: private deposit into the wallet", () => {
  it("T1 paying the deposit address from an outside wallet credits exactly the quoted amount; no shield from a public account of the wallet's", async () => {
    const amount = 300_000_000n;
    const before = await privateSol();
    const events: MoveEvent[] = [];
    const started = await startDeposit({ amount, wallet: depositWallet, entryMm: mm1.url, index: 0 }, deps(events));
    expect(started.amount).toBe(amount);
    const from = await funder(amount);
    await chain.transfer(from, started.depositAddress, amount);
    expect(await started.move.runEntry()).toBe("credited");
    expect(await privateSol()).toBe(before + (await entryValue(amount)));
    expect(events.map((event) => event.type)).toEqual(expect.arrayContaining(["deposit-seen", "private", "done"]));
    expect((await wallet.history()).filter((entry) => entry.direction === "shield")).toEqual([]);
  });

  it("T2 + T3 the same wallet elsewhere: its balance from its own sync, and the deposit resumes from its index alone", async () => {
    const other = await B2Wallet.open({ mnemonic, connection: conn, store: new MemoryStateStore() });
    expect(await privateSol(other)).toBe(await privateSol());
    other.destroy();
    const resumed = await resumeDeposit({ wallet: depositWallet, entryMm: mm1.url, index: 0 }, deps());
    expect(resumed?.amount).toBe(300_000_000n);
    expect(await resumed!.move.runEntry()).toBe("credited");
    expect(await resumeDeposit({ wallet: depositWallet, entryMm: mm1.url, index: 7 }, deps())).toBeUndefined();
  });

  it("T5 the deposited note is spent: a private send to another B2 address", async () => {
    const receiver = await B2Wallet.open({ mnemonic: generateMnemonic(), connection: conn, store: new MemoryStateStore() });
    await wallet.syncAll();
    await wallet.send({ to: await receiver.address(), asset: SOL, amount: 100_000_000n });
    expect(await privateSol(receiver)).toBe(100_000_000n);
    receiver.destroy();
  });

  it("T4 underfunded: the market maker refunds and the deposit address goes back to the funder, less network fees", async () => {
    const amount = 200_000_000n;
    const events: MoveEvent[] = [];
    const started = await startDeposit({ amount, wallet: depositWallet, entryMm: mm1.url, index: 1 }, deps(events));
    const from = await funder(amount);
    const funded = await chain.balance(from.address);
    await chain.transfer(from, started.depositAddress, amount - 50_000_000n);
    expect(await started.move.runEntry()).toBe("refunded");
    const back = await chain.balance(from.address);
    expect(funded - back).toBeLessThan(100_000n);
    expect(events.some((event) => event.type === "entry-refunded" && event.reason === "wrong-amount")).toBe(true);
  }, 600_000);
});
