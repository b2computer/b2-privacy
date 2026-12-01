// Milestone S5c, A5: the mainnet upgrade rehearsed on localnet with the real
// builds. The deployed beta (`--features mainnet-beta`, byte-identical to
// mainnet) is loaded at the mainnet program ID, upgradeable by the localnet
// authority; its client (8828ce8) creates the state account and notes; the
// program data account is extended and the program upgraded in place to the
// `--features mainnet` build; INIT_CONFIG (tag 4) is signed by the authority;
// this branch's client restores, transfers, unshields with the fee, and one
// fast "Send privately" move runs through two market maker processes.
//
//   bash scripts/build-mainnet-vault.sh && bash scripts/upgrade-rehearsal.sh
//   B2_BETA_PROGRAM=programs/vault/target/beta/deploy-mainnet-beta/vault_program.so bash scripts/localnet.sh start
//   pnpm exec vitest run tests/localnet/s5c.test.ts

import { execFile, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { address, createKeyPairSignerFromBytes, generateKeyPairSigner, getAddressEncoder, lamports, type Address, type KeyPairSigner } from "@solana/kit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  B2Wallet,
  MemoryStateStore,
  RelayClient,
  SOL,
  connect,
  endpointsFromEnv,
  generateMnemonic,
  readVaultTotal,
  sendVaultInstruction,
  unshieldFee,
  vaultClaim,
  vaultConfigPda,
  vaultInitConfigInstruction,
  vaultProgramDataAddress,
  type B2Connection,
  type VaultConfig,
} from "b2-core";
import { Chain, decodeCode, derive, entryAmounts, exitAmounts, planParts, startMove } from "b2-settlement-client";
import { LOCALNET_TREASURY_SECRET, localnetUpgradeAuthority } from "../../scripts/localnet-keys.ts";
import { createMm, freePort, type MmProcess } from "../../scripts/localnet-mm.ts";
import { GENEROUS_LIMITS, startRelay, type LocalnetRelay } from "../../scripts/localnet-relay.ts";

const ROOT = join(new URL(".", import.meta.url).pathname, "..", "..");
const VAULT = join(ROOT, "programs", "vault", "target");
const OLD = join(ROOT, ".cache", "s5b-beta");
const BETA_PROGRAM = join(VAULT, "beta", "deploy-mainnet-beta", "vault_program.so");
const NEW_PROGRAM = join(VAULT, "mainnet", "deploy", "vault_program.so");
const PROGRAM = address("E8bEh76PeW959PQTa27YkzZhhkPcgBJwegY6QW43zmz6");
const STATE = address("B2jzvP9AXmgZENoWgAmEZpQKSN3C8AMjN2McqA6xNo8h");
const BETA_SHA256 = "8a3b73e23a9d3b75c808912c4bf78d4e0370daa9b77cac085e1f62613e64223f";
const SOL_1 = 1_000_000_000n;
const run = promisify(execFile);
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** The upgraded program, as the new apps see it: the mainnet ID, the state account, vault_universal and the keys of docs/mainnet-rollout.md. */
const config: VaultConfig = {
  programId: PROGRAM,
  stateAccount: STATE,
  universal: true,
  artifacts: { proverBin: join(VAULT, "mainnet", "vault-prover-mainnet"), zkDir: join(ROOT, ".cache", "mainnet", "zk", "vault-program-v2") },
};

let conn: B2Connection;
let chain: Chain;
let work: string;
let sponsor: KeyPairSigner;
let mnemonics: { a: string; b: string };
let authorityFile: string;

async function airdrop(to: Address, amount: bigint): Promise<void> {
  await conn.client.confirmTransaction(await conn.client.solanaRpc.requestAirdrop(to, lamports(amount)).send());
}

/** The program's bytes on chain, cut to `length` (ProgramData: a 45-byte header, then the program, then zeros). */
async function onChainProgram(length: number): Promise<{ bytes: Uint8Array; capacity: number; authority: string }> {
  const { value } = await conn.client.solanaRpc.getAccountInfo(await vaultProgramDataAddress(PROGRAM), { encoding: "base64", commitment: "confirmed" }).send();
  const data = Buffer.from(value!.data[0], "base64");
  return { bytes: data.subarray(45, 45 + length), capacity: data.length - 45, authority: Buffer.from(data.subarray(13, 45)).toString("hex") };
}

function solana(...args: string[]): void {
  const result = spawnSync("solana", ["-u", endpointsFromEnv().solanaRpcUrl, ...args, "-k", authorityFile], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`solana ${args[0]} ${args[1]} failed: ${(result.stderr || result.stdout).split("\n").filter(Boolean).slice(-3).join(" | ")}`);
}

async function oldClient(command: "setup" | "after-upgrade"): Promise<Record<string, unknown>> {
  const { stdout } = await run(process.execPath, ["--experimental-transform-types", "--no-warnings", "--import", "./scripts/resolve-ts.mjs", "s5b-old-client.ts", command, work], {
    cwd: OLD,
    env: { ...process.env, OLD_VAULT_PROGRAM_ID: PROGRAM, OLD_VAULT_STATE_ACCOUNT: STATE, VAULT_PROVER_BIN: join(OLD, "vault-prover-mainnet-beta"), VAULT_ZK_DIR: join(ROOT, ".cache", "mainnet", "zk", "vault-program") },
    maxBuffer: 16 * 1024 * 1024,
    timeout: 900_000,
  });
  return JSON.parse(stdout.trim().split("\n").at(-1)!) as Record<string, unknown>;
}

const openNew = (mnemonic: string) => B2Wallet.open({ mnemonic, connection: conn, sponsor, store: new MemoryStateStore(), vault: config });
async function balance(wallet: B2Wallet): Promise<bigint> {
  await wallet.syncAll();
  return (await wallet.balances()).find((entry) => entry.asset === SOL)?.amount ?? 0n;
}

beforeAll(async () => {
  conn = await connect();
  chain = new Chain(conn, config);
  work = await mkdtemp(join(tmpdir(), "b2-s5c-"));
  const { privateKey } = generateKeyPairSync("ed25519");
  const jwk = privateKey.export({ format: "jwk" }) as { d: string; x: string };
  const sponsorBytes = [...Buffer.from(jwk.d, "base64url"), ...Buffer.from(jwk.x, "base64url")];
  await writeFile(join(work, "sponsor.json"), JSON.stringify(sponsorBytes), { mode: 0o600 });
  sponsor = await createKeyPairSignerFromBytes(Uint8Array.from(sponsorBytes));
  await airdrop(sponsor.address, 20n * SOL_1);
  mnemonics = { a: generateMnemonic(), b: generateMnemonic() };
  await writeFile(join(work, "mnemonics.json"), JSON.stringify(mnemonics), { mode: 0o600 });
  const authority = await localnetUpgradeAuthority();
  const secret = new Uint8Array(32);
  const text = new TextEncoder().encode("b2 localnet upgrade authority");
  secret.set(text, 32 - text.length);
  authorityFile = join(work, "authority.json");
  await writeFile(authorityFile, JSON.stringify([...secret, ...getAddressEncoder().encode(authority.address)]), { mode: 0o600 });
  await airdrop(authority.address, 5n * SOL_1);
}, 300_000);

afterAll(async () => {
  await rm(work, { recursive: true, force: true });
});

describe("S5c A5: the mainnet upgrade on localnet", () => {
  it("beta at the mainnet ID with old notes; extend, upgrade, INIT_CONFIG; the new client restores, transfers, unshields with the fee, and a fast move completes", async () => {
    // The deployed beta, upgradeable by the localnet authority, its data account exactly its size (as on mainnet).
    const beta = await readFile(BETA_PROGRAM);
    expect(sha256(beta)).toBe(BETA_SHA256);
    const before = await onChainProgram(beta.length);
    expect(sha256(before.bytes)).toBe(BETA_SHA256);
    expect(before.capacity).toBe(beta.length);
    expect(before.authority).toBe(Buffer.from(getAddressEncoder().encode((await localnetUpgradeAuthority()).address)).toString("hex"));

    // The beta's client: the state account, shields, a one-note and a two-note transfer.
    const made = await oldClient("setup");
    expect(made["one"]).toEqual({ ok: true, circuit: "transfer1" });
    expect(made["two"]).toEqual({ ok: true, circuit: "transfer2" });
    const old = { a: BigInt(made["a"] as string), b: BigInt(made["b"] as string) };
    expect(old).toEqual({ a: 50_000_000n, b: 950_000_000n });
    const totalBefore = await readVaultTotal(conn, STATE);
    expect(totalBefore).toBeGreaterThanOrEqual(1_000_000_000n);

    // Extend (the loader takes at least 10,240 bytes at a time), then upgrade in place; the on-chain binary is the build.
    const program = await readFile(NEW_PROGRAM);
    const missing = program.length - before.capacity;
    expect(missing).toBe((await stat(NEW_PROGRAM)).size - 119_040);
    expect(missing).toBeGreaterThan(0);
    solana("program", "extend", PROGRAM, String(Math.max(missing, 10_240)));
    solana("program", "deploy", NEW_PROGRAM, "--program-id", PROGRAM, "--upgrade-authority", authorityFile);
    const after = await onChainProgram(program.length);
    expect(sha256(after.bytes)).toBe(sha256(program));

    // INIT_CONFIG (tag 4), signed by the upgrade authority; another key is refused.
    const authority = await localnetUpgradeAuthority();
    const treasury = await vaultClaim(config, LOCALNET_TREASURY_SECRET);
    const other = await generateKeyPairSigner();
    await airdrop(other.address, SOL_1);
    await expect(sendVaultInstruction(conn, other, await vaultInitConfigInstruction(PROGRAM, other, treasury))).rejects.toThrow();
    await sendVaultInstruction(conn, authority, await vaultInitConfigInstruction(PROGRAM, authority, treasury));
    const { value } = await conn.client.solanaRpc.getAccountInfo(await vaultConfigPda(PROGRAM), { encoding: "base64", commitment: "confirmed" }).send();
    expect(Buffer.from(value!.data[0], "base64").subarray(8, 40).equals(Buffer.from(treasury))).toBe(true);
    // The state account and its total carry over.
    expect(await readVaultTotal(conn, STATE)).toBe(totalBefore);

    // This branch's client: restore, transfer from old notes, unshield with the fee.
    const a = await openNew(mnemonics.a);
    const b = await openNew(mnemonics.b);
    try {
      expect({ a: await balance(a), b: await balance(b) }).toEqual(old);
      await b.send({ to: await a.address(), asset: SOL, amount: 200_000_000n });
      expect(await balance(a)).toBe(old.a + 200_000_000n);
      const recipient = (await generateKeyPairSigner()).address;
      const amount = 300_000_000n;
      const fee = unshieldFee(config, amount);
      expect(fee).toBe(750_000n);
      await b.unshield({ to: recipient, asset: SOL, amount });
      expect(await chain.balance(recipient)).toBe(amount);
      expect(await balance(b)).toBe(old.b - 200_000_000n - amount - fee);
      expect(await readVaultTotal(conn, STATE)).toBe(totalBefore - amount);
    } finally {
      a.destroy();
      b.destroy();
    }

    // The beta's client now: its transfer and unshield are OutdatedClient (9018).
    const outdated = await oldClient("after-upgrade");
    expect(outdated["transfer"]).toMatchObject({ ok: false, custom: 9018 });
    expect(outdated["unshield"]).toMatchObject({ ok: false, custom: 9018 });

    // One fast "Send privately" move: the relay, two market maker processes, the mainnet program.
    let relay: LocalnetRelay | undefined;
    const mms: MmProcess[] = [];
    try {
      relay = await startRelay({ port: await freePort(), limits: GENEROUS_LIMITS, programId: PROGRAM });
      const deadlines = { entryRefund: 60n, entryLateClaim: 120n, exitRefund: 150n };
      mms.push(await createMm(work, { name: "mm1", role: "entry", shield: SOL_1, deadlines, vault: config }), await createMm(work, { name: "mm2", role: "exit", deadlines, vault: config }));
      const moved = 100_000_000n;
      const to = (await generateKeyPairSigner()).address;
      const funder = await generateKeyPairSigner();
      await airdrop(funder.address, SOL_1);
      const started = await startMove({ amount: moved, destination: to, level: "fast", entryMm: mms[0]!.url, exitMm: mms[1]!.url }, { entryConn: conn, exitConn: conn, config, relay: new RelayClient(relay.url), pollMs: 500 });
      await chain.transfer(funder, started.depositAddress, moved);
      await started.move.run();
      const seed = decodeCode(started.move.longCode).seed;
      const parts = planParts(seed, entryAmounts(moved).value, "fast");
      expect(await chain.balance(to)).toBe(parts.reduce((sum, part) => sum + exitAmounts(part.value).payout, 0n));
      for (const [index, part] of parts.entries()) {
        const feeNote = await chain.ownNote(derive(seed, "lock-view-exit", index), treasury);
        expect(feeNote?.amount, `treasury fee of part ${index}`).toBe(exitAmounts(part.value).fee);
      }
    } finally {
      for (const mm of mms) await mm.stop();
      await relay?.stop();
    }
  }, 2_400_000);
});
