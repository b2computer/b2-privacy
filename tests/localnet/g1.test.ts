// G1/G2: MM1's honest maximum under the live program limits. On mainnet every shield is at most 1 SOL, so MM1's
// private notes start at 1 SOL, and an entry lock spends at most two notes: MM1 publishes at most its two largest
// notes together (A), merges notes while idle until the two largest cover 40% of its balance (B), serves a session
// that starts while it merges, and does not merge while a quote it gave is open (C).

import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSigner, lamports, type Address, type KeyPairSigner } from "@solana/kit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { B2Wallet, DEFAULT_VAULT_CONFIG, MemoryStateStore, RelayClient, SOL, connect, type B2Connection } from "b2-core";
import { Chain, MarketMakerError, startMove, type MoveDeps } from "b2-settlement-client";
import { createMm, freePort, type MmProcess } from "../../scripts/localnet-mm.ts";
import { GENEROUS_LIMITS, startRelay, type LocalnetRelay } from "../../scripts/localnet-relay.ts";

const config = DEFAULT_VAULT_CONFIG;
const SOL_1 = 1_000_000_000n;
const DEADLINES = { entryRefund: 600n, entryLateClaim: 3_000n, exitRefund: 300n, exitLateClaim: 3_000n };
const MERGE_OFF = { MM_NOTE_MERGE: "0" };
const MERGE_ON = { MM_NOTE_MERGE: "1" };

let conn: B2Connection;
let chain: Chain;
let work: string;
let relay: LocalnetRelay;
let mm1: MmProcess;
let mm2: MmProcess;

async function airdrop(to: Address, amount: bigint): Promise<void> {
  await conn.client.confirmTransaction(await conn.client.solanaRpc.requestAirdrop(to, lamports(amount)).send());
}

async function funded(amount: bigint): Promise<KeyPairSigner> {
  const signer = await generateKeyPairSigner();
  await airdrop(signer.address, amount + SOL_1);
  return signer;
}

async function openMm1(): Promise<B2Wallet> {
  const mnemonic = (await readFile(join(work, "mm1", "mnemonic"), "utf8")).trim();
  return B2Wallet.open({ mnemonic, connection: conn, store: new MemoryStateStore() });
}

/** `count` shields of 1 SOL into MM1's private balance: the live per-shield cap. */
async function shieldOnes(count: number): Promise<void> {
  const wallet = await openMm1();
  const sponsor = await funded(SOL_1);
  for (let i = 0; i < count; i++) await wallet.shield({ from: await funded(SOL_1), asset: SOL, amount: SOL_1, sponsor });
  wallet.destroy();
}

async function notes(): Promise<bigint[]> {
  const wallet = await openMm1();
  try {
    await wallet.syncAll();
    return (await wallet.vaultUtxos()).filter((utxo) => !utxo.spent && utxo.amount > 0n).map((utxo) => utxo.amount).sort((a, b) => (a > b ? -1 : 1));
  } finally {
    wallet.destroy();
  }
}

const published = async () => BigInt(((await (await fetch(`${mm1.url}/config`)).json()) as { maxMoveLamports: string }).maxMoveLamports);
const sum = (values: bigint[]) => values.reduce((a, b) => a + b, 0n);

function deps(): MoveDeps {
  return { entryConn: conn, exitConn: conn, config, relay: new RelayClient(relay.url), pollMs: 500, lockCommitment: "confirmed" };
}

async function move(amount: bigint): Promise<bigint> {
  const to = (await generateKeyPairSigner()).address;
  const started = await startMove({ amount, destination: to, level: "fast", entryMm: mm1.url, exitMm: mm2.url }, deps());
  await chain.transfer(await funded(amount), started.depositAddress, amount);
  await started.move.run();
  return chain.balance(to);
}

async function waitFor(check: () => Promise<boolean>, what: string, ms = 300_000): Promise<void> {
  const until = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > until) throw new Error(`timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
}

beforeAll(async () => {
  conn = await connect();
  chain = new Chain(conn, config);
  work = await mkdtemp(join(tmpdir(), "b2-g1-"));
  relay = await startRelay({ port: await freePort(), limits: GENEROUS_LIMITS });
  const common = { MM_MAX_MOVE_LAMPORTS: (5n * SOL_1).toString(), MM_MAX_UNFUNDED_LAMPORTS: (20n * SOL_1).toString(), MM_QUOTE_HOLD_MS: "15000" };
  mm1 = await createMm(work, { name: "mm1", role: "entry", port: await freePort(), deadlines: DEADLINES, env: { ...common, ...MERGE_OFF } });
  mm2 = await createMm(work, { name: "mm2", role: "exit", port: await freePort(), deadlines: DEADLINES, env: common });
  await shieldOnes(5);
  await mm1.restart();
}, 900_000);

afterAll(async () => {
  for (const mm of [mm1, mm2]) await mm?.stop().catch(() => undefined);
  await relay?.stop();
  await rm(work, { recursive: true, force: true });
});

describe("G2: MM1's honest maximum and idle note merging", () => {
  it("A: notes of 1, 1, 1, 1, 1 SOL publish 2 SOL; a 3 SOL move is refused before any deposit address; a 2 SOL move completes", async () => {
    expect(await notes()).toEqual(Array<bigint>(5).fill(SOL_1));
    expect(await published()).toBe(2n * SOL_1);
    const refused = await startMove({ amount: 3n * SOL_1, destination: (await generateKeyPairSigner()).address, level: "fast", entryMm: mm1.url, exitMm: mm2.url }, deps()).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refused instanceof MarketMakerError && refused.code === "over_move_cap").toBe(true);
    expect(await move(2n * SOL_1)).toBeGreaterThan(19n * (SOL_1 / 10n));
  }, 900_000);

  it("B + C: with ten notes MM1 publishes its two largest; merging waits while a quote is open; a session started while merging is served; after merging the 40% rule is published and such a move completes", async () => {
    await shieldOnes(7);
    await mm1.restart(MERGE_OFF);
    const before = await notes();
    const inventory = sum(before);
    expect(await published()).toBe(before[0]! + before[1]!);
    // C: an open quote holds merging back.
    const quoted = await fetch(`${mm1.url}/quote`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: randomBytes(32).toString("hex"), side: "entry", amount: SOL_1.toString() }) });
    expect(quoted.status).toBe(200);
    await mm1.restart(MERGE_ON);
    await new Promise((resolve) => setTimeout(resolve, 8_000));
    expect((await notes()).length, "no merge while the quote is open").toBe(before.length);
    // Once the quote lapses, merging starts; a session started then is served.
    await waitFor(async () => (await notes()).length < before.length, "the first merge");
    expect(await move(SOL_1)).toBeGreaterThan(9n * (SOL_1 / 10n));
    // B: merging goes on until the two largest cover 40% of the balance; the 40% rule is published and a move of that size completes.
    await waitFor(async () => {
      const now = await notes();
      return (now[0]! + now[1]!) * 100n >= sum(now) * 40n;
    }, "merged until the two largest cover 40%");
    const now = await notes();
    const rule = (sum(now) * 40n) / 100n;
    await waitFor(async () => (await published()) === rule, "the 40% rule published", 30_000);
    console.log(`[g2] inventory ${inventory} then ${sum(now)}; notes ${now.map(String).join(", ")}; published ${rule}`);
    expect(await move(rule)).toBeGreaterThan(rule - SOL_1 / 10n);
  }, 1_200_000);
});
