// The `mainnet-beta` vault program on localnet (scripts/mainnet-localnet.sh
// loads it at its own program ID beside the usual stack), through b2-core
// with the mainnet beta's config: the new keys of docs/SETUP.md and the
// helper built for that program.
//
// Keys: every vault circuit is proved once with the new keys (shield,
// transfer1, transfer2, unshield and release land; a private deposit is
// proved, then refused by the caps), and a shield proved with the old test
// keys is included and fails.
// Caps: a deposit above 1 SOL is included and fails; deposits up to 25 SOL
// in total succeed and the next is included and fails; a release works at
// the cap and lowers the total; any asset other than SOL is refused.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { address, generateKeyPairSigner, getBase64Encoder, type KeyPairSigner } from "@solana/kit";
import { B2Error, B2Wallet, FileTransactionCache, MemoryStateStore, SOL, connect, endpointsFromEnv, sendVaultInstruction, vaultInitStateInstruction, type B2Connection, type VaultConfig } from "b2-core";
import { loadKey, loadTokens } from "../../scripts/localnet-tokens.js";
import { freshMnemonics } from "../helpers/actors.js";
import { airdrop, depositToMain, lamportBalance } from "../helpers/chain.js";

const ROOT = join(new URL("../..", import.meta.url).pathname);
const SOL_LAMPORTS = 1_000_000_000n;
const BETA_PROGRAM = address("E8bEh76PeW959PQTa27YkzZhhkPcgBJwegY6QW43zmz6");
const BETA_STATE = address("B2jzvP9AXmgZENoWgAmEZpQKSN3C8AMjN2McqA6xNo8h");
const NEW_KEYS = process.env["B2_BETA_ZK_DIR"] ?? join(ROOT, ".cache", "mainnet", "zk", "vault-program");
const OLD_KEYS = join(ROOT, "programs", "vault", "target", "zk", "vault-program");
const BETA_PROVER = process.env["B2_BETA_PROVER"] ?? join(ROOT, "programs", "vault", "target", "beta", "vault-prover-mainnet-beta");

const config = (zkDir: string): VaultConfig => ({ programId: BETA_PROGRAM, stateAccount: BETA_STATE, artifacts: { proverBin: BETA_PROVER, zkDir } });

const run = {
  conn: undefined as unknown as B2Connection,
  funder: undefined as unknown as KeyPairSigner,
  sponsor: undefined as unknown as KeyPairSigner,
  wallets: [] as B2Wallet[],
  dirs: [] as string[],
};

async function open(mnemonic: string, zkDir = NEW_KEYS): Promise<B2Wallet> {
  const cache = await mkdtemp(join(tmpdir(), "b2-caps-"));
  run.dirs.push(cache);
  const wallet = await B2Wallet.open({ mnemonic, connection: run.conn, sponsor: run.sponsor, store: new MemoryStateStore(), vault: config(zkDir), transactionCache: new FileTransactionCache(cache) });
  run.wallets.push(wallet);
  return wallet;
}

async function vaultTotal(): Promise<bigint> {
  const account = await run.conn.client.solanaRpc.getAccountInfo(BETA_STATE, { encoding: "base64", commitment: "confirmed" }).send();
  const data = new Uint8Array(getBase64Encoder().encode(account.value!.data[0]));
  return new DataView(data.buffer, data.byteOffset).getBigUint64(8, true);
}

/** Included in a block and failed with the vault's custom error `code`. */
async function includedAndFails(attempt: Promise<unknown>, code: number): Promise<string> {
  const error = await attempt.then(() => undefined, (caught: unknown) => caught);
  expect(error, "the attempt must fail").toBeInstanceOf(B2Error);
  const details = (error as B2Error).details ?? {};
  expect((error as B2Error).code).toBe("SEND_FAILED");
  expect(details["included"], "included in a block").toBe(true);
  expect(JSON.stringify(details["err"])).toMatch(new RegExp(`"Custom":"?${code}"?}`));
  return details["signature"] as string;
}

const shieldOwn = (wallet: B2Wallet, from: KeyPairSigner, amount: bigint, asset: string = SOL) =>
  wallet.shield({ from, asset: asset as never, amount, sponsor: from, payFeeFromSource: true });

beforeAll(async () => {
  run.conn = await connect({ endpoints: endpointsFromEnv() });
  run.funder = await generateKeyPairSigner();
  run.sponsor = await generateKeyPairSigner();
  await airdrop(run.conn, run.funder.address, 40n * SOL_LAMPORTS);
  await airdrop(run.conn, run.sponsor.address, 5n * SOL_LAMPORTS);
}, 120_000);

afterAll(async () => {
  for (const wallet of run.wallets) wallet.destroy();
  for (const dir of run.dirs) await rm(dir, { recursive: true, force: true });
});

describe("mainnet-beta vault on localnet: keys and caps", () => {
  it("the vault state account is created once, with a total of zero", async () => {
    await sendVaultInstruction(run.conn, run.funder, vaultInitStateInstruction(BETA_PROGRAM, run.funder, BETA_STATE));
    expect(await vaultTotal()).toBe(0n);
    const again = await sendVaultInstruction(run.conn, run.funder, vaultInitStateInstruction(BETA_PROGRAM, run.funder, BETA_STATE)).catch((caught: unknown) => caught);
    expect((again as B2Error).details?.["included"]).toBe(true);
  });

  it("control: a shield proved with the old test keys is included and fails", async () => {
    const wallet = await open(freshMnemonics().alice, OLD_KEYS);
    await includedAndFails(shieldOwn(wallet, run.funder, SOL_LAMPORTS / 10n), 9000);
    expect(await vaultTotal()).toBe(0n);
  });

  it("caps: a deposit above 1 SOL is included and fails", async () => {
    const wallet = await open(freshMnemonics().alice);
    await includedAndFails(shieldOwn(wallet, run.funder, SOL_LAMPORTS + 1n), 9011);
    expect(await vaultTotal()).toBe(0n);
  });

  it("caps: deposits up to 25 SOL in total succeed, the next is included and fails; transfers and a release work at the cap", { timeout: 1_800_000 }, async () => {
    const m = freshMnemonics();
    const a = await open(m.alice);
    const b = await open(m.bob);
    for (let deposit = 1; deposit <= 25; deposit++) {
      await shieldOwn(a, run.funder, SOL_LAMPORTS);
      expect(await vaultTotal(), `after deposit ${deposit}`).toBe(BigInt(deposit) * SOL_LAMPORTS);
    }
    await includedAndFails(shieldOwn(a, run.funder, 1n), 9012);
    expect(await vaultTotal()).toBe(25n * SOL_LAMPORTS);

    // At the cap: transfers inside the vault (one input, then two) change nothing.
    const one = await a.send({ to: await b.address(), asset: SOL, amount: SOL_LAMPORTS / 2n });
    expect(one.built.vaultCircuit).toBe("transfer1");
    const two = await a.send({ to: await b.address(), asset: SOL, amount: (3n * SOL_LAMPORTS) / 2n });
    expect(two.built.vaultCircuit).toBe("transfer2");
    expect(await vaultTotal()).toBe(25n * SOL_LAMPORTS);

    // A release (unshield) at the cap lands and lowers the total by its amount.
    const payee = await generateKeyPairSigner();
    const out = await b.unshield({ to: payee.address, asset: SOL, amount: 400_000_000n });
    expect(out.built.vaultCircuit).toBe("unshield");
    expect(await lamportBalance(run.conn, payee.address)).toBe(400_000_000n);
    expect(await vaultTotal()).toBe(25n * SOL_LAMPORTS - 400_000_000n);

    // A private release to a one-time key also lands at the cap; its amount is not public, so the total stays.
    const utxo = (await b.vaultUtxos()).find((entry) => !entry.spent && entry.amount > 0n)!;
    const released = await b.vaultRelease(utxo, { amount: 100_000_000n });
    expect(released.built.vaultCircuit).toBe("release");
    expect(await vaultTotal()).toBe(25n * SOL_LAMPORTS - 400_000_000n);

    // Room again: a deposit up to the cap succeeds.
    await shieldOwn(a, run.funder, 400_000_000n);
    expect(await vaultTotal()).toBe(25n * SOL_LAMPORTS);
  });

  it("caps: any asset other than SOL is refused, and so is a deposit whose amount is not public", { timeout: 600_000 }, async () => {
    const tokens = await loadTokens();
    const holder = await loadKey("holder");
    await airdrop(run.conn, holder.address, 2n * SOL_LAMPORTS);
    const m = freshMnemonics();
    const c = await open(m.carol);
    await includedAndFails(shieldOwn(c, holder, 1_000n, tokens.mintA.address), 9013);

    // A private deposit from the depositor's shielded SOL: proved with the new deposit key, refused on chain.
    const d = await open(m.dave);
    await airdrop(run.conn, d.mainAddress, SOL_LAMPORTS);
    await depositToMain(run.conn, m.dave, 500_000_000n);
    const signature = await includedAndFails(d.vaultDeposit(await c.address(), 100_000_000n), 9013);
    expect(signature).toMatch(/^[1-9A-HJ-NP-Za-km-z]{64,88}$/);
    expect(await vaultTotal()).toBe(25n * SOL_LAMPORTS);
  });
});
