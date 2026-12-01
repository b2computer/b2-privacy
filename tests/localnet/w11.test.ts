// Milestone W11 (fast sync), on localnet:
//
//   T1 a wallet created after N pool transactions hands none of them to trial
//      decryption, and still receives and spends a later payment;
//   T2 an imported wallet with older notes finds all of them through the
//      version 2 snapshot, with the balance and both tree roots of the
//      version 1 path.
//
//   bash scripts/localnet.sh run -- pnpm exec vitest run tests/localnet/w11.test.ts

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { generateKeyPairSigner, lamports, type Address, type KeyPairSigner } from "@solana/kit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { B2Wallet, MemoryStateStore, MemoryTransactionCache, SOL, connect, decodeScanPart, decodeWebSnapshotCore, generateMnemonic, type B2Connection } from "b2-core";
import { readWebSnapshotV2, writeWebSnapshotV2 } from "../../scripts/websnapshot-v2.ts";

const SOL_1 = 1_000_000_000n;
let conn: B2Connection;
let sponsor: KeyPairSigner;
let work: string;

async function airdrop(to: Address, amount: bigint): Promise<void> {
  await conn.client.confirmTransaction(await conn.client.solanaRpc.requestAirdrop(to, lamports(amount)).send());
}

async function open(mnemonic: string, options: { creationSlot?: bigint } = {}): Promise<B2Wallet> {
  return B2Wallet.open({ mnemonic, connection: conn, sponsor, store: new MemoryStateStore(), transactionCache: new MemoryTransactionCache(), ...options });
}

/** A wallet's private SOL, synced. */
async function solOf(wallet: B2Wallet): Promise<bigint> {
  await wallet.syncAll();
  return (await wallet.balances()).find((entry) => entry.asset === SOL)?.amount ?? 0n;
}

async function shieldInto(wallet: B2Wallet, amount: bigint): Promise<void> {
  const funder = await generateKeyPairSigner();
  await airdrop(funder.address, amount + 100_000_000n);
  await wallet.shield({ from: funder, asset: SOL, amount });
}

beforeAll(async () => {
  conn = await connect();
  sponsor = await generateKeyPairSigner();
  await airdrop(sponsor.address, 20n * SOL_1);
  work = await mkdtemp(join(tmpdir(), "b2-w11-"));
}, 300_000);

afterAll(async () => {
  await rm(work, { recursive: true, force: true });
});

describe("W11: fast sync", () => {
  it("T1 a wallet created after N pool transactions trial-decrypts none of them, then receives and spends a later payment", async () => {
    const payer = await open(generateMnemonic());
    const N = 3;
    for (let index = 0; index < N; index++) await shieldInto(payer, 200_000_000n);
    expect(await solOf(payer)).toBe(600_000_000n);

    const mnemonic = generateMnemonic();
    const created = BigInt(await conn.client.solanaRpc.getSlot({ commitment: "confirmed" }).send());
    const fresh = await open(mnemonic, { creationSlot: created });
    expect(await solOf(fresh)).toBe(0n);
    expect(fresh.trialDecryptions, "nothing before the creation slot is trial-decrypted").toBe(0);
    // The same keys without a creation slot scan the whole pool, the N shields among it.
    const scanner = await open(mnemonic);
    await scanner.syncAll();
    expect(scanner.trialDecryptions).toBeGreaterThanOrEqual(N);
    scanner.destroy();

    await payer.send({ to: await fresh.address(), asset: SOL, amount: 150_000_000n });
    expect(await solOf(fresh), "the later payment is found").toBe(150_000_000n);
    expect(fresh.trialDecryptions, "only outputs after the creation slot were tried").toBeLessThanOrEqual(8);
    await fresh.send({ to: await payer.address(), asset: SOL, amount: 100_000_000n });
    expect(await solOf(fresh), "and spent").toBe(50_000_000n);
    expect(await solOf(payer)).toBe(550_000_000n);
    fresh.destroy();
    payer.destroy();
  }, 1_800_000);

  it("T2 an imported wallet finds its older notes through the version 2 snapshot, with the balance and roots of the version 1 path", async () => {
    const mnemonic = generateMnemonic();
    const owner = await open(mnemonic);
    await shieldInto(owner, 120_000_000n);
    await shieldInto(owner, 80_000_000n);
    const other = await open(generateMnemonic());
    await shieldInto(other, 300_000_000n);
    await other.send({ to: await owner.address(), asset: SOL, amount: 50_000_000n });
    expect(await solOf(owner)).toBe(250_000_000n);
    owner.destroy();
    other.destroy();

    const exporter = await open(generateMnemonic());
    const v1 = gzipSync((await exporter.exportWebSnapshot()).bytes);
    exporter.destroy();
    const dir = join(work, "v2");
    await writeWebSnapshotV2(v1, dir);
    const { manifest, files } = await readWebSnapshotV2(dir);
    expect(manifest.parts.length).toBeGreaterThan(0);

    // Version 2: the core into a fresh mirror, events from the scan parts only.
    const viaV2 = await open(mnemonic);
    const mirror = viaV2.treeMirror;
    const scanned: number[] = [];
    mirror.eventSource = async (wanted) => {
      scanned.push(wanted.length);
      const out = new Map<string, readonly unknown[]>();
      for (const part of manifest.parts) for (const entry of decodeScanPart(new Uint8Array(gunzipSync(files.get(part.name)!)))) out.set(entry.signature, entry.events);
      return new Map(wanted.filter((entry) => out.has(entry.signature)).map((entry) => [entry.signature, out.get(entry.signature)!]));
    };
    const imported = await mirror.importStateSnapshot(decodeWebSnapshotCore(new Uint8Array(gunzipSync(files.get(manifest.core.name)!))));
    expect(imported.accepted, imported.rejection?.message).toBe(true);
    const v2Sync = await viaV2.syncAll();
    expect(scanned.length, "the wallet's scan read the scan parts").toBeGreaterThan(0);

    // Version 1: the same cut, decoded and replayed.
    const viaV1 = await open(mnemonic);
    const v1Import = await viaV1.importWebSnapshot(new Uint8Array(gunzipSync(v1)));
    expect(v1Import.accepted).toBe(true);
    const v1Sync = await viaV1.syncAll();

    expect(await solOf(viaV2)).toBe(250_000_000n);
    expect(await solOf(viaV2)).toBe(await solOf(viaV1));
    expect((await viaV2.vaultUtxos()).filter((utxo) => !utxo.spent).map((utxo) => utxo.amount).sort()).toEqual((await viaV1.vaultUtxos()).filter((utxo) => !utxo.spent).map((utxo) => utxo.amount).sort());
    const roots = (state: typeof v1Sync.mirror) => [Buffer.from(state.utxo.mirrorRoot).toString("hex"), Buffer.from(state.nullifier.mirrorRoot).toString("hex")];
    expect(roots(v2Sync.mirror)).toEqual(roots(v1Sync.mirror));
    viaV2.destroy();
    viaV1.destroy();
  }, 1_800_000);
});
