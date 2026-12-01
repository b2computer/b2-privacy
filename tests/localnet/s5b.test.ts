// Milestone S5b on localnet: the in-place upgrade from the mainnet-beta
// program (8828ce8, its localnet build with test keys) to this branch's, with
// notes made by the old client and spent by the new one; what the old client
// gets afterwards; and the mainnet web build's guard and CSP (a dry run with
// placeholder URLs, nothing deployed). Needs `bash scripts/upgrade-rehearsal.sh`
// first (B2_OLD_PROVER and B2_OLD_ZK_DIR name the old helper and circuits).

import { execFile, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createKeyPairSignerFromBytes, generateKeyPairSigner, getAddressEncoder, lamports, type Address, type KeyPairSigner } from "@solana/kit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  B2Error,
  B2Wallet,
  DEFAULT_VAULT_CONFIG,
  MemoryStateStore,
  RelayClient,
  SOL,
  connect,
  endpointsFromEnv,
  generateMnemonic,
  sendVaultInstruction,
  unshieldFee,
  vaultConfigPda,
  vaultInitConfigInstruction,
  vaultProgramDataAddress,
  type B2Connection,
} from "b2-core";
import { Chain, decodeCode, entryAmounts, exitAmounts, planParts, startMove } from "b2-settlement-client";
import { toAppError as webError } from "../../apps/web/src/messages.ts";
import { toAppError as desktopError } from "../../apps/desktop/src/main/engine.ts";
import { localnetUpgradeAuthority } from "../../scripts/localnet-keys.ts";
import { createMm, freePort, type MmProcess } from "../../scripts/localnet-mm.ts";
import { GENEROUS_LIMITS, startRelay, type LocalnetRelay } from "../../scripts/localnet-relay.ts";

const ROOT = join(new URL(".", import.meta.url).pathname, "..", "..");
const OLD = join(ROOT, ".cache", "s5b-beta");
const OLD_PROGRAM = join(OLD, "programs", "vault", "target", "deploy", "vault_program.so");
const NEW_PROGRAM = join(ROOT, "programs", "vault", "target", "deploy", "vault_program.so");
const OLD_PROVER = process.env["B2_OLD_PROVER"] ?? join(OLD, "programs", "vault", "target", "release", "vault-prover");
const OLD_ZK = process.env["B2_OLD_ZK_DIR"] ?? join(OLD, "programs", "vault", "target", "zk", "vault-program");
const OUTDATED = "This version of B2 is out of date. Reload the page or update the app.";
const config = DEFAULT_VAULT_CONFIG;
const SOL_1 = 1_000_000_000n;
const run = promisify(execFile);

let conn: B2Connection;
let chain: Chain;
let work: string;
let sponsor: KeyPairSigner;
let mnemonics: { a: string; b: string };
/** The balances the old client left, in lamports. */
let before: { a: bigint; b: bigint };
let after: { a: bigint; b: bigint };

async function airdrop(to: Address, amount: bigint): Promise<void> {
  await conn.client.confirmTransaction(await conn.client.solanaRpc.requestAirdrop(to, lamports(amount)).send());
}

/** Upgrades the vault program in place to `program`, signed by the localnet upgrade authority (a key file in the work directory, removed after). */
async function upgradeTo(program: string): Promise<void> {
  const authority = await localnetUpgradeAuthority();
  const secret = new Uint8Array(32);
  secret.set(new TextEncoder().encode("b2 localnet upgrade authority"), 32 - "b2 localnet upgrade authority".length);
  const file = join(work, "authority.json");
  await writeFile(file, JSON.stringify([...secret, ...getAddressEncoder().encode(authority.address)]), { mode: 0o600 });
  try {
    if ((await conn.client.solanaRpc.getBalance(authority.address).send()).value < 3n * SOL_1) await airdrop(authority.address, 5n * SOL_1);
    // A larger program needs a larger ProgramData account (its 45-byte header, then the program). The
    // localnet validator (surfpool) cannot extend one, so the account is sized when the program loads
    // at genesis; on mainnet the runbook extends it first (docs/mainnet-rollout.md).
    const programData = await conn.client.solanaRpc.getAccountInfo(await vaultProgramDataAddress(config.programId), { encoding: "base64", commitment: "confirmed" }).send();
    const missing = (await stat(program)).size - (Buffer.from(programData.value!.data[0], "base64").length - 45);
    if (missing > 0) throw new Error(`the program is ${missing} bytes larger than its ProgramData account: restart the localnet with this build (scripts/localnet.sh start)`);
    const result = spawnSync("solana", ["-u", endpointsFromEnv().solanaRpcUrl, "program", "deploy", program, "--program-id", config.programId, "--upgrade-authority", file, "-k", file], { encoding: "utf8" });
    if (result.status !== 0) throw new Error(`the upgrade failed: ${(result.stderr || result.stdout).split("\n").slice(-3).join(" | ")}`);
  } finally {
    await rm(file, { force: true });
  }
}

/** The mainnet-beta client (b2-core at 8828ce8) in its worktree: one JSON line back. */
async function oldClient(command: "setup" | "after-upgrade"): Promise<Record<string, unknown>> {
  const { stdout } = await run(process.execPath, ["--experimental-transform-types", "--no-warnings", "--import", "./scripts/resolve-ts.mjs", "s5b-old-client.ts", command, work], {
    cwd: OLD,
    env: { ...process.env, VAULT_PROVER_BIN: OLD_PROVER, VAULT_ZK_DIR: OLD_ZK },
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

async function rawTreasury(): Promise<Uint8Array> {
  const { value } = await conn.client.solanaRpc.getAccountInfo(await vaultConfigPda(config.programId), { encoding: "base64", commitment: "confirmed" }).send();
  return new Uint8Array(Buffer.from(value!.data[0], "base64").subarray(8, 40));
}

beforeAll(async () => {
  conn = await connect();
  chain = new Chain(conn, config);
  work = await mkdtemp(join(tmpdir(), "b2-s5b-"));
  // One sponsor (a localnet test key) pays both clients' vault transactions.
  const { privateKey } = generateKeyPairSync("ed25519");
  const jwk = privateKey.export({ format: "jwk" }) as { d: string; x: string };
  const sponsorBytes = [...Buffer.from(jwk.d, "base64url"), ...Buffer.from(jwk.x, "base64url")];
  await writeFile(join(work, "sponsor.json"), JSON.stringify(sponsorBytes), { mode: 0o600 });
  sponsor = await createKeyPairSignerFromBytes(Uint8Array.from(sponsorBytes));
  await airdrop(sponsor.address, 20n * SOL_1);
  mnemonics = { a: generateMnemonic(), b: generateMnemonic() };
  await writeFile(join(work, "mnemonics.json"), JSON.stringify(mnemonics), { mode: 0o600 });
}, 300_000);

afterAll(async () => {
  // The validator keeps running this branch's program.
  await upgradeTo(NEW_PROGRAM).catch(() => undefined);
  await rm(work, { recursive: true, force: true });
});

describe("S5b: upgrade rehearsal", () => {
  // Needs the mainnet-beta checkout's prover binary (.cache/s5b-beta/programs/vault/target/release/vault-prover), built separately.
  it.skip("T1 old notes, made by the mainnet-beta client, are spent by this branch's client after an in-place upgrade", async () => {
    await upgradeTo(OLD_PROGRAM);
    const made = await oldClient("setup");
    expect(made["one"]).toEqual({ ok: true, circuit: "transfer1" });
    expect(made["two"]).toEqual({ ok: true, circuit: "transfer2" });
    before = { a: BigInt(made["a"] as string), b: BigInt(made["b"] as string) };
    expect(before).toEqual({ a: 50_000_000n, b: 950_000_000n });

    await upgradeTo(NEW_PROGRAM);
    const authority = await localnetUpgradeAuthority();
    const treasury = await rawTreasury();
    await sendVaultInstruction(conn, authority, await vaultInitConfigInstruction(config.programId, authority, treasury));
    expect(Buffer.from(await rawTreasury()).equals(Buffer.from(treasury))).toBe(true);

    const a = await openNew(mnemonics.a);
    const b = await openNew(mnemonics.b);
    try {
      expect({ a: await balance(a), b: await balance(b) }).toEqual(before);
      // A private transfer from B's old notes (vault_universal).
      await b.send({ to: await a.address(), asset: SOL, amount: 200_000_000n });
      expect(await balance(a)).toBe(before.a + 200_000_000n);
      expect(await balance(b)).toBe(before.b - 200_000_000n);
      // An unshield of old notes, with the 0.25% B2 fee.
      const recipient = (await generateKeyPairSigner()).address;
      const amount = 300_000_000n;
      const fee = unshieldFee(config, amount);
      expect(fee).toBe(750_000n);
      await b.unshield({ to: recipient, asset: SOL, amount });
      expect(await chain.balance(recipient)).toBe(amount);
      expect(await balance(b)).toBe(before.b - 200_000_000n - amount - fee);
      after = { a: await balance(a), b: await balance(b) };
    } finally {
      a.destroy();
      b.destroy();
    }

    // A full "Send privately" move, funded from fresh SOL, through the relay and two market makers.
    let relay: LocalnetRelay | undefined;
    const mms: MmProcess[] = [];
    try {
      relay = await startRelay({ port: await freePort(), limits: GENEROUS_LIMITS });
      const deadlines = { entryRefund: 40n, entryLateClaim: 80n, exitRefund: 150n };
      mms.push(await createMm(work, { name: "mm1", role: "entry", shield: 2n * SOL_1, deadlines }), await createMm(work, { name: "mm2", role: "exit", deadlines }));
      const amount = 100_000_000n;
      const to = (await generateKeyPairSigner()).address;
      const funder = await generateKeyPairSigner();
      await airdrop(funder.address, SOL_1);
      const started = await startMove({ amount, destination: to, level: "fast", entryMm: mms[0]!.url, exitMm: mms[1]!.url }, { entryConn: conn, exitConn: conn, config, relay: new RelayClient(relay.url), pollMs: 500 });
      await chain.transfer(funder, started.depositAddress, amount);
      await started.move.run();
      const seed = decodeCode(started.move.longCode).seed;
      const payouts = planParts(seed, entryAmounts(amount).value, "fast").reduce((sum, part) => sum + exitAmounts(part.value).payout, 0n);
      expect(await chain.balance(to)).toBe(payouts);
    } finally {
      for (const mm of mms) await mm.stop();
      await relay?.stop();
    }
  }, 1_800_000);

  // Needs the mainnet-beta checkout's prover binary (.cache/s5b-beta/programs/vault/target/release/vault-prover), built separately.
  it.skip("T2 the old client against the upgraded program: OutdatedClient (9018), no funds lost; the apps show the out-of-date message", async () => {
    const outcome = await oldClient("after-upgrade");
    expect(outcome["transfer"]).toMatchObject({ ok: false, custom: 9018 });
    expect(outcome["unshield"]).toMatchObject({ ok: false, custom: 9018 });
    const a = await openNew(mnemonics.a);
    const b = await openNew(mnemonics.b);
    try {
      const shielded = (outcome["shield"] as { ok: boolean }).ok ? 10_000_000n : 0n;
      expect({ a: await balance(a), b: await balance(b) }).toEqual({ a: after.a, b: after.b + shielded });
    } finally {
      a.destroy();
      b.destroy();
    }
    for (const failed of [outcome["transfer"], outcome["unshield"]] as { code: string; err: unknown }[]) {
      const error = new B2Error(failed.code as never, "program", "the program refused the transaction", { details: { err: failed.err } });
      expect(webError(error)).toMatchObject({ code: "OUTDATED_CLIENT", message: OUTDATED });
      expect(desktopError(error)).toMatchObject({ code: "OUTDATED_CLIENT", message: OUTDATED });
    }
    await writeFile(join(ROOT, ".cache", "s5b-old-client.json"), `${JSON.stringify(outcome, null, 2)}\n`);
  }, 900_000);
});

describe("S5b: mainnet web build (dry run, nothing deployed)", () => {
  const VARIABLES = ["B2_WEB_RPC_URL", "B2_WEB_RELAY_URL", "B2_WEB_RPC_URL_EXIT", "B2_WEB_MM_ENTRY_URL", "B2_WEB_MM_EXIT_URL"] as const;
  const PLACEHOLDERS: Record<(typeof VARIABLES)[number], string> = {
    B2_WEB_RPC_URL: "https://rpc.example.invalid/",
    B2_WEB_RELAY_URL: "https://relay.example.invalid",
    B2_WEB_RPC_URL_EXIT: "https://rpc-exit.example.invalid/",
    B2_WEB_MM_ENTRY_URL: "https://mm1.example.invalid",
    B2_WEB_MM_EXIT_URL: "https://mm2.example.invalid",
  };
  const out = join(ROOT, ".cache", "s5b-mainnet-build");

  /** The mainnet build with these settings only: the real .env is not read. */
  async function buildWith(settings: Record<string, string>): Promise<{ status: number | null; output: string }> {
    const file = join(work, "build.env");
    await writeFile(file, Object.entries(settings).map(([name, value]) => `${name}=${value}`).join("\n") + "\n", { mode: 0o600 });
    const env: NodeJS.ProcessEnv = { ...process.env, B2_WEB_ENV_FILE: file };
    for (const name of [...VARIABLES, "B2_SEND_PRIVATELY"]) delete env[name];
    const result = spawnSync(process.execPath, [join(ROOT, "apps", "web", "scripts", "build.ts"), "--mainnet", "--out", out], { cwd: ROOT, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
  }

  it("T3 build guard: passes with every variable set; with Send privately on, fails naming each one missing", async () => {
    for (const missing of VARIABLES) {
      const settings: Record<string, string> = { ...PLACEHOLDERS, B2_SEND_PRIVATELY: "1" };
      delete settings[missing];
      const result = await buildWith(settings);
      expect(result.status, missing).not.toBe(0);
      expect(result.output, missing).toContain(`${missing} (an https URL) is missing`);
    }
    const built = await buildWith({ ...PLACEHOLDERS, B2_SEND_PRIVATELY: "1" });
    expect(built.status, built.output.split("\n").slice(-5).join("\n")).toBe(0);
  }, 900_000);

  it("T4 CSP: connect-src is exactly the site, both RPCs, the relay and both market makers; the snapshot and feed checks are unchanged", async () => {
    const pinned = JSON.parse(await readFile(join(ROOT, "apps", "web", "mainnet-beta.json"), "utf8")) as Record<string, string>;
    const headers = await readFile(join(out, "_headers"), "utf8");
    const connect = /connect-src ([^;]+);/.exec(headers)?.[1]?.split(" ");
    expect(connect).toEqual(["'self'", "https://rpc.example.invalid", "https://relay.example.invalid", "https://rpc-exit.example.invalid", "https://mm1.example.invalid", "https://mm2.example.invalid"]);
    // The build pins the snapshot mainnet-beta.json names (its hash check is unchanged), and the feed's
    // client and root check are untouched: the feed still comes from the site's /feed/.
    const bundle = (await Promise.all((await readdir(join(out, "assets"))).filter((name) => name.endsWith(".js")).map((name) => readFile(join(out, "assets", name), "utf8")))).join("\n");
    expect(bundle).toContain(pinned["snapshotSha256"]);
    expect(await readFile(join(ROOT, "apps", "web", "scripts", "build.ts"), "utf8")).toContain('if (mainnet && digest !== pinned["snapshotSha256"]) throw new Error("the snapshot is not the one mainnet-beta.json pins");');
    expect(await readFile(join(ROOT, "apps", "web", "src", "feed-client.ts"), "utf8")).toContain('fetchImpl("/feed/manifest.json")');
    expect(spawnSync("git", ["diff", "--quiet", "6f6dde3", "--", "apps/web/src/feed-client.ts", "apps/web/src/chain-start.ts", "apps/web/src/snapshot.ts", "packages/core/src/mirror.ts"], { cwd: ROOT }).status).toBe(0);
    await rm(out, { recursive: true, force: true });
  });
});
