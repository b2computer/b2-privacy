// Milestone C1 acceptance tests (localnet, mainnet binary at E8bEh76P...):
//   D  Upgrade in place from the currently deployed mainnet binary: create balances
//      and an open lock, upgrade to the new binary, confirm balances can be spent,
//      open lock settles, and treasury owner is unchanged.
//   A  Before SET_LIMITS: a 1.5 SOL shield fails and the 25 SOL total holds.
//   C  SET_LIMITS signed by any other key fails.
//   B  After SET_LIMITS (25 SOL / 500 SOL): a 20 SOL shield succeeds (pool > 25 SOL),
//      a 26 SOL shield fails, and treasury owner is unchanged.
//
// Run:
//   B2_BETA_PROGRAM=.cache/c1-old/vault_program.so bash scripts/localnet.sh run -- pnpm exec vitest run tests/localnet/c1.test.ts

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { address, generateKeyPairSigner, getAddressEncoder, lamports, type Address, type KeyPairSigner } from "@solana/kit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  B2Error,
  B2Wallet,
  MemoryStateStore,
  SOL,
  connect,
  decodeVaultPayee,
  encodeVaultRequest,
  endpointsFromEnv,
  generateMnemonic,
  readTreasuryOwner,
  readVaultLimits,
  readVaultTotal,
  sendPreparedVault,
  sendVaultInstruction,
  vaultClaim,
  vaultInitConfigInstruction,
  vaultInitStateInstruction,
  vaultProgramDataAddress,
  vaultSetLimitsInstruction,
  type B2Connection,
  type VaultConfig,
} from "b2-core";
import * as sc from "b2-settlement-crypto";
import { Chain, vaultLockTerms, viewer } from "b2-settlement-client";
import { LOCALNET_TREASURY_SECRET, localnetUpgradeAuthority } from "../../scripts/localnet-keys.ts";

const ROOT = join(new URL(".", import.meta.url).pathname, "..", "..");
const NEW_PROGRAM = join(ROOT, "programs", "vault", "target", "mainnet", "deploy", "vault_program.so");
const PROVER_BIN = join(ROOT, "programs", "vault", "target", "mainnet", "vault-prover-mainnet");
const ZK_DIR = join(ROOT, ".cache", "mainnet", "zk", "vault-program-v2");
const PROGRAM = address("E8bEh76PeW959PQTa27YkzZhhkPcgBJwegY6QW43zmz6");
const STATE = address("B2jzvP9AXmgZENoWgAmEZpQKSN3C8AMjN2McqA6xNo8h");
const SOL_1 = 1_000_000_000n;
const TARGET_MAX_SHIELD = 25_000_000_000n;
const TARGET_MAX_TOTAL = 500_000_000_000n;

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const config: VaultConfig = {
  programId: PROGRAM,
  stateAccount: STATE,
  universal: true,
  artifacts: { proverBin: PROVER_BIN, zkDir: ZK_DIR },
};

let conn: B2Connection;
let chain: Chain;
let work: string;
let authority: KeyPairSigner;
let authorityFile: string;
let sponsor: KeyPairSigner;
let funder: KeyPairSigner;

async function airdrop(to: Address, amount: bigint): Promise<void> {
  await conn.client.confirmTransaction(await conn.client.solanaRpc.requestAirdrop(to, lamports(amount)).send());
}

/** Included in a block and failed with the vault's custom error `code`. */
async function failsWithCustom(attempt: Promise<unknown>, code: number): Promise<void> {
  const error = await attempt.then(() => undefined, (caught: unknown) => caught);
  expect(error, `expected custom error ${code}`).toBeInstanceOf(B2Error);
  const details = (error as B2Error).details ?? {};
  expect(JSON.stringify(details["err"] ?? (error as B2Error).message)).toMatch(new RegExp(`"Custom":"?${code}"?\\}|custom program error: 0x${code.toString(16)}`));
}

function solanaCli(...args: string[]): void {
  const result = spawnSync("solana", ["-u", endpointsFromEnv().solanaRpcUrl, ...args, "-k", authorityFile], { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`solana ${args[0]} ${args[1]} failed: ${(result.stderr || result.stdout).split("\n").filter(Boolean).slice(-4).join(" | ")}`);
  }
}

async function onChainProgram(length: number): Promise<{ bytes: Uint8Array; capacity: number }> {
  const { value } = await conn.client.solanaRpc.getAccountInfo(await vaultProgramDataAddress(PROGRAM), { encoding: "base64", commitment: "confirmed" }).send();
  const data = Buffer.from(value!.data[0], "base64");
  return { bytes: data.subarray(45, 45 + length), capacity: data.length - 45 };
}

/** Shield using the pre-C1 account layout (trailing STATE only, no CONFIG) so we can shield against the deployed binary before upgrading. */
async function shieldPreC1(mnemonic: string, from: KeyPairSigner, amount: bigint): Promise<void> {
  const pre = await B2Wallet.open({ mnemonic, connection: conn, sponsor: from, store: new MemoryStateStore(), vault: { ...config, universal: false } });
  try {
    await pre.shield({ from, asset: SOL, amount, sponsor: from, payFeeFromSource: true });
  } finally {
    pre.destroy();
  }
}

beforeAll(async () => {
  await sc.ready();
  conn = await connect();
  chain = new Chain(conn, config);
  work = await mkdtemp(join(tmpdir(), "b2-c1-"));

  authority = await localnetUpgradeAuthority();
  const secret = new Uint8Array(32);
  const text = new TextEncoder().encode("b2 localnet upgrade authority");
  secret.set(text, 32 - text.length);
  authorityFile = join(work, "authority.json");
  await writeFile(authorityFile, JSON.stringify([...secret, ...getAddressEncoder().encode(authority.address)]), { mode: 0o600 });
  await airdrop(authority.address, 10n * SOL_1);

  sponsor = await generateKeyPairSigner();
  funder = await generateKeyPairSigner();
  await airdrop(sponsor.address, 20n * SOL_1);
  await airdrop(funder.address, 120n * SOL_1);
}, 300_000);

afterAll(async () => {
  await rm(work, { recursive: true, force: true });
});

describe("C1: adjustable pool limits and in-place upgrade", () => {
  it("D + A + C + B: upgrade in place from deployed binary, preserve balances/lock/treasury, enforce 1/25 SOL before SET_LIMITS, reject unauthorized SET_LIMITS, enforce 25/500 SOL after SET_LIMITS", async () => {
    const treasury = await vaultClaim(config, LOCALNET_TREASURY_SECRET);
    const treasuryHex = Buffer.from(treasury).toString("hex");

    // 1. Initialize state and v1 config on the currently deployed mainnet binary.
    await sendVaultInstruction(conn, authority, vaultInitStateInstruction(PROGRAM, authority, STATE));
    await sendVaultInstruction(conn, authority, await vaultInitConfigInstruction(PROGRAM, authority, treasury));
    expect(Buffer.from(await readTreasuryOwner(conn, config)).toString("hex")).toBe(treasuryHex);

    // 2. Create balances in wallet A and wallet B + an open lock note on the currently deployed binary.
    const mnemonicA = generateMnemonic();
    const mnemonicB = generateMnemonic();
    await shieldPreC1(mnemonicA, funder, SOL_1);
    await shieldPreC1(mnemonicA, funder, SOL_1);
    await shieldPreC1(mnemonicB, funder, SOL_1);
    const walletA = await B2Wallet.open({ mnemonic: mnemonicA, connection: conn, sponsor, store: new MemoryStateStore(), vault: config });
    const walletB = await B2Wallet.open({ mnemonic: mnemonicB, connection: conn, sponsor, store: new MemoryStateStore(), vault: config });
    await walletA.syncAll();
    await walletB.syncAll();
    expect((await walletA.balances()).find((e) => e.asset === SOL)?.amount).toBe(2n * SOL_1);
    expect((await walletB.balances()).find((e) => e.asset === SOL)?.amount).toBe(SOL_1);

    // Create an open lock note from walletA before the upgrade.
    const u = sc.randomShare();
    const m = sc.randomShare();
    const rhoU = sc.randomShare();
    const rhoM = sc.randomShare();
    const w = sc.randomShare();
    const lockViewSecret = sc.toBytes32(sc.randomShare());
    const slotNow = await chain.slot();
    const refundClaim = await vaultClaim(config, sc.toBytes32(sc.randomShare()));
    const lockTerms: sc.LockTerms = {
      claimantShare: sc.sharePublic(u).bj,
      claimantKey: sc.revealKey(rhoM),
      refunderShare: sc.sharePublic(m).bj,
      refunderKey: sc.revealKey(rhoU),
      codeHash: sc.poseidon(w),
      refundSlot: slotNow + 500n,
      lateClaimSlot: slotNow + 5_000n,
      refundOwner: sc.fromBytes32(refundClaim),
      feeBps: 0,
    };
    const lockClaim = sc.lockOwner(lockTerms);
    const lockPayee = encodeVaultRequest({ claim: lockClaim, viewingPublicKey: viewer(lockViewSecret).viewingPublicKey() });
    const lockPrepared = await walletA.prepareVaultTransfer(lockPayee, 500_000_000n);
    await sendPreparedVault(conn, lockPrepared);
    const lockBefore = await chain.lockNote(lockViewSecret, lockClaim);
    expect(lockBefore && !lockBefore.spent && lockBefore.amount === 500_000_000n).toBe(true);

    // 3. Upgrade in place to the new C1 mainnet binary.
    const newBytes = await readFile(NEW_PROGRAM);
    const { capacity } = await onChainProgram(newBytes.length);
    if (newBytes.length > capacity) {
      const need = Math.max(10_240, newBytes.length - capacity);
      solanaCli("program", "extend", PROGRAM, String(need));
    }
    solanaCli("program", "deploy", NEW_PROGRAM, "--program-id", PROGRAM, "--upgrade-authority", authorityFile);
    const after = await onChainProgram(newBytes.length);
    expect(sha256(after.bytes)).toBe(sha256(newBytes));

    // 4. D: Confirm treasury owner unchanged, existing balances spendable (transfer + unshield), and open lock settles!
    expect(Buffer.from(await readTreasuryOwner(conn, config)).toString("hex")).toBe(treasuryHex);
    expect(await readVaultLimits(conn, config)).toEqual({ maxShieldLamports: SOL_1, maxTotalLamports: 25n * SOL_1 });

    // Settle the pre-upgrade lock with w into walletB's address!
    const lockAfter = await chain.lockNote(lockViewSecret, lockClaim);
    expect(lockAfter && !lockAfter.spent).toBe(true);
    const bReq = decodeVaultPayee(await walletB.address());
    await chain.spendLock(sponsor, {
      sender: viewer(sc.toBytes32(sc.randomShare())),
      note: lockAfter!,
      lock: { path: "claim", terms: vaultLockTerms(lockTerms), share: sc.toBytes32(u), code: sc.toBytes32(w) },
      request: bReq,
      paymentAmount: 500_000_000n,
      change: { claim: await vaultClaim(config, sc.toBytes32(sc.randomShare())), amount: 0n },
    });
    await walletB.syncAll();
    expect((await walletB.balances()).find((e) => e.asset === SOL)?.amount).toBe(1_500_000_000n);

    // Spend pre-upgrade balance via private send + unshield!
    await walletA.syncAll();
    await walletA.send({ to: await walletB.address(), asset: SOL, amount: 500_000_000n });
    await walletB.syncAll();
    expect((await walletB.balances()).find((e) => e.asset === SOL)?.amount).toBe(2n * SOL_1);
    const exitDest = (await generateKeyPairSigner()).address;
    await walletB.unshield({ to: exitDest, asset: SOL, amount: 900_000_000n });
    expect(BigInt((await conn.client.solanaRpc.getBalance(exitDest, { commitment: "confirmed" }).send()).value)).toBe(900_000_000n);

    // 5. A: Before SET_LIMITS, 1.5 SOL shield fails (9011) and 25 SOL total holds (9012).
    await failsWithCustom(walletA.shield({ from: funder, asset: SOL, amount: 1_500_000_000n, sponsor: funder, payFeeFromSource: true }), 9011);

    // Fill the pool up to exactly 25 SOL (in <= 1 SOL steps).
    let remaining = 25n * SOL_1 - (await readVaultTotal(conn, STATE));
    while (remaining > 0n) {
      const chunk = remaining > SOL_1 ? SOL_1 : remaining;
      await walletA.shield({ from: funder, asset: SOL, amount: chunk, sponsor: funder, payFeeFromSource: true });
      remaining -= chunk;
    }
    expect(await readVaultTotal(conn, STATE)).toBe(25n * SOL_1);
    // Any further shield fails with VaultCapReached (9012).
    await failsWithCustom(walletA.shield({ from: funder, asset: SOL, amount: 100_000_000n, sponsor: funder, payFeeFromSource: true }), 9012);

    // 6. C: SET_LIMITS signed by any other key fails (NotUpgradeAuthority, 9017).
    const impostor = await generateKeyPairSigner();
    await airdrop(impostor.address, 2n * SOL_1);
    await failsWithCustom(
      sendVaultInstruction(conn, impostor, await vaultSetLimitsInstruction(PROGRAM, impostor, { maxShieldLamports: TARGET_MAX_SHIELD, maxTotalLamports: TARGET_MAX_TOTAL })),
      9017,
    );
    expect(await readVaultLimits(conn, config)).toEqual({ maxShieldLamports: SOL_1, maxTotalLamports: 25n * SOL_1 });

    // 7. B: SET_LIMITS by upgrade authority with target values (25 SOL / 500 SOL).
    await sendVaultInstruction(conn, authority, await vaultSetLimitsInstruction(PROGRAM, authority, { maxShieldLamports: TARGET_MAX_SHIELD, maxTotalLamports: TARGET_MAX_TOTAL }));
    expect(await readVaultLimits(conn, config)).toEqual({ maxShieldLamports: TARGET_MAX_SHIELD, maxTotalLamports: TARGET_MAX_TOTAL });
    // Treasury owner unchanged after realloc to v2!
    expect(Buffer.from(await readTreasuryOwner(conn, config)).toString("hex")).toBe(treasuryHex);

    // A 20 SOL shield succeeds and takes pool total above 25 SOL (to 45 SOL)!
    await walletA.shield({ from: funder, asset: SOL, amount: 20n * SOL_1, sponsor: funder, payFeeFromSource: true });
    expect(await readVaultTotal(conn, STATE)).toBe(45n * SOL_1);

    // A 26 SOL shield fails with DepositAboveCap (9011).
    await failsWithCustom(walletA.shield({ from: funder, asset: SOL, amount: 26n * SOL_1, sponsor: funder, payFeeFromSource: true }), 9011);

    // Confirm the newly shielded 20 SOL is spendable too!
    await walletA.syncAll();
    await walletA.send({ to: await walletB.address(), asset: SOL, amount: 2n * SOL_1 });
    await walletB.syncAll();
    expect((await walletB.balances()).find((e) => e.asset === SOL)?.amount).toBeGreaterThanOrEqual(2n * SOL_1);

    walletA.destroy();
    walletB.destroy();
  }, 900_000);
});
