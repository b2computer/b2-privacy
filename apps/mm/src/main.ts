// The market maker as a process. Configuration from the environment
// (apps/mm/env.reference lists every variable); keys from files. It prints
// only its role and its own address, never a key, a secret or an RPC URL, and
// refuses to start without MM_DB_KEY or MM_IP_SALT.

import { mkdir, readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { address, createKeyPairSignerFromBytes } from "@solana/kit";
import { DEFAULT_VAULT_CONFIG, FileTransactionCache, connect, decodeVaultAddress, endpointsFromEnv, isLoopbackUrl, type VaultConfig } from "b2-core";
import { DEFAULT_SPREAD, type Spread } from "b2-settlement-client";
import { startMarketMaker, type Misbehaviour, type State } from "./service.ts";

const fail = (message: string): never => {
  process.stderr.write(`market maker: ${message}\n`);
  process.exit(1);
};
const env = (name: string): string => process.env[name]?.trim() || fail(`${name} is required (see apps/mm/env.reference)`);
const optional = (name: string): string | undefined => process.env[name]?.trim() || undefined;
const whole = (name: string, fallback: bigint): bigint => {
  const raw = optional(name);
  if (raw === undefined) return fallback;
  if (!/^\d{1,19}$/.test(raw)) fail(`${name} must be a whole number`);
  return BigInt(raw);
};
const decimal = (name: string, fallback: number): number => {
  const raw = optional(name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^\d+(\.\d+)?$/.test(raw) || !Number.isFinite(value)) fail(`${name} must be a number`);
  return value;
};
const keypair = async (bytes: number[]) => createKeyPairSignerFromBytes(Uint8Array.from(bytes));

const roleText = env("MM_ROLE");
if (roleText !== "entry" && roleText !== "exit" && roleText !== "both") fail("MM_ROLE is entry, exit or both");
const role = roleText as "entry" | "exit" | "both";
const dbKeyHex = env("MM_DB_KEY");
if (!/^[0-9a-fA-F]{64}$/.test(dbKeyHex)) fail("MM_DB_KEY must be 64 hex characters (32 bytes)");
const ipSalt = env("MM_IP_SALT");
const endpoints = endpointsFromEnv();
const remote = Object.values(endpoints).filter((url) => !isLoopbackUrl(url));
const spreadBps = decimal("MM_SPREAD_BPS", Number(DEFAULT_SPREAD.per100k) / 10);
if (Math.abs(spreadBps * 10 - Math.round(spreadBps * 10)) > 1e-9) fail("MM_SPREAD_BPS takes at most one decimal");
const spread: Spread = { per100k: BigInt(Math.round(spreadBps * 10)), min: whole("MM_MIN_SPREAD_LAMPORTS", DEFAULT_SPREAD.min) };
const sweepMin = decimal("MM_SWEEP_MIN_S", 30);
const sweepMax = decimal("MM_SWEEP_MAX_S", 600);
if (sweepMax < sweepMin) fail("MM_SWEEP_MAX_S is below MM_SWEEP_MIN_S");

// Test hooks: localnet only (every endpoint on loopback).
const testing = remote.length === 0;
const misbehaveList = (optional("MM_TEST_MISBEHAVE") ?? "").split(",").filter(Boolean);
const crashAt = optional("MM_TEST_CRASH_AT") as State | undefined;
if (!testing && (misbehaveList.length > 0 || crashAt)) fail("MM_TEST_* settings are for localnet only");
const misbehave = Object.fromEntries(misbehaveList.map((fault) => [fault, true])) as Misbehaviour;

const hotFile = optional("MM_HOT_WALLETS_FILE");
const hot = hotFile ? (JSON.parse(await readFile(hotFile, "utf8")) as number[][]) : [];
if (role !== "entry" && hot.length === 0) fail("MM_HOT_WALLETS_FILE is required for an exit market maker");
// The vault program: the localnet one by default; on mainnet its program ID and the state account of its caps.
const programId = optional("MM_VAULT_PROGRAM_ID");
const stateAccount = optional("MM_VAULT_STATE_ACCOUNT");
// Public chain data on disk: the tree mirror resumes from it after a restart. A web snapshot seeds an empty one.
const cacheDir = optional("MM_CHAIN_CACHE_DIR");
if (cacheDir) await mkdir(cacheDir, { recursive: true });
const snapshotFile = optional("MM_SNAPSHOT_FILE");
const snapshotBytes = snapshotFile ? await readFile(snapshotFile) : undefined;
const snapshot = snapshotBytes ? new Uint8Array(snapshotBytes[0] === 0x1f && snapshotBytes[1] === 0x8b ? gunzipSync(snapshotBytes) : snapshotBytes) : undefined;
const vault: VaultConfig = {
  ...DEFAULT_VAULT_CONFIG,
  ...(programId ? { programId: address(programId) } : {}),
  ...(stateAccount ? { stateAccount: address(stateAccount) } : {}),
  ...(cacheDir ? { transactionCache: new FileTransactionCache(cacheDir) } : {}),
  universal: true,
};
const deadlines = {
  entryRefund: whole("MM_ENTRY_REFUND_SLOTS", 2_250n),
  entryLateClaim: whole("MM_ENTRY_LATE_CLAIM_SLOTS", 216_000n),
  exitRefund: whole("MM_EXIT_REFUND_SLOTS", 4_500n),
  exitLateClaim: whole("MM_EXIT_LATE_CLAIM_SLOTS", 216_000n),
};
const treasuryAddress = optional("MM_TREASURY_ADDRESS");
let treasury: { viewingPublicKey: Uint8Array; claim: Uint8Array } | undefined;
if (treasuryAddress) {
  try {
    const payee = decodeVaultAddress(treasuryAddress);
    treasury = { viewingPublicKey: payee.viewingPublicKey.toBytes(), claim: payee.claim };
  } catch {
    fail("MM_TREASURY_ADDRESS is not a b2 reusable address");
  }
}
const adminToken = optional("MM_ADMIN_TOKEN");
const peerUrl = optional("MM_PEER_URL");
const peerSecret = optional("MM_PEER_SECRET");
if ((peerUrl && !peerSecret) || (!peerUrl && peerSecret)) fail("MM_PEER_URL and MM_PEER_SECRET are set together");
const topUpFile = optional("MM_WALLET_FILE");
const topUpWallet = topUpFile ? await keypair(JSON.parse(await readFile(topUpFile, "utf8")) as number[]) : undefined;
const target = optional("MM_TARGET_LAMPORTS");
if (target !== undefined && !/^\d{1,19}$/.test(target)) fail("MM_TARGET_LAMPORTS must be a whole number");
const host = optional("MM_HOST") ?? "127.0.0.1";
const trustProxy = optional("MM_TRUST_PROXY") === "1";
if (trustProxy && host !== "127.0.0.1" && host !== "::1") fail("MM_TRUST_PROXY=1 requires a loopback MM_HOST");
const defaultOrigins = testing ? "loopback,https://app.b2privacy.org" : "https://app.b2privacy.org";
const allowedOrigins = (optional("MM_ALLOWED_ORIGINS") ?? defaultOrigins).split(",").map((origin) => origin.trim()).filter(Boolean);
if (!testing && allowedOrigins.some((origin) => origin === "*" || origin === "loopback")) fail("MM_ALLOWED_ORIGINS cannot include * or loopback outside localnet");
// The second RPC: every payment the market maker relies on must be finalized on both. Required outside localnet,
// and from another provider than ZOLANA_ENDPOINT.
const rpc2 = optional("MM_RPC_URL_2") ?? (testing ? endpoints.solanaRpcUrl : fail("MM_RPC_URL_2 is required: a second, independent RPC"));
if (!testing && new URL(rpc2).host === new URL(endpoints.solanaRpcUrl).host) fail("MM_RPC_URL_2 must be another provider than ZOLANA_ENDPOINT");
const alertWebhook = optional("MM_ALERT_WEBHOOK_URL");
if (alertWebhook && !testing && !alertWebhook.startsWith("https://")) fail("MM_ALERT_WEBHOOK_URL must start with https://");
const conn2 = await connect({ endpoints: { ...endpoints, solanaRpcUrl: rpc2 }, ...(isLoopbackUrl(rpc2) ? {} : { allowOrigins: [new URL(rpc2).origin] }) });
const mm = await startMarketMaker({
  role,
  port: Number(optional("MM_PORT") ?? 0),
  host,
  dbPath: env("MM_DB"),
  dbKey: Buffer.from(dbKeyHex, "hex"),
  ipSalt,
  conn: await connect({ endpoints, ...(remote.length > 0 ? { allowOrigins: remote.map((url) => new URL(url).origin) } : {}) }),
  conn2,
  ...(optional("MM_MAX_UNFUNDED_LAMPORTS") ? { maxUnfunded: whole("MM_MAX_UNFUNDED_LAMPORTS", 0n) } : {}),
  ...(optional("MM_HOT_TARGET_LAMPORTS") ? { hotTarget: whole("MM_HOT_TARGET_LAMPORTS", 0n) } : {}),
  vault,
  ...(snapshot ? { snapshot } : {}),
  mnemonic: (await readFile(env("MM_MNEMONIC_FILE"), "utf8")).trim(),
  feePayer: await keypair(JSON.parse(await readFile(env("MM_FEE_PAYER_FILE"), "utf8")) as number[]),
  hotWallets: await Promise.all(hot.map(keypair)),
  sweepTo: role === "exit" ? address("11111111111111111111111111111111") : address(env("MM_SWEEP_TO")),
  deadlines,
  spread,
  maxMove: whole("MM_MAX_MOVE_LAMPORTS", 1_000_000_000n),
  ...(optional("MM_MAX_IN_FLIGHT_LAMPORTS") ? { maxInFlight: whole("MM_MAX_IN_FLIGHT_LAMPORTS", 0n) } : {}),
  ...(optional("MM_REBALANCE_WINDOW_S") ? { rebalanceWindowMs: decimal("MM_REBALANCE_WINDOW_S", 3600) * 1000 } : {}),
  ...(optional("MM_TOPUP_SPACING_S") ? { topUpSpacingMs: decimal("MM_TOPUP_SPACING_S", 60) * 1000 } : {}),
  ...(optional("MM_REBALANCE_CHECK_S") ? { rebalanceCheckMs: decimal("MM_REBALANCE_CHECK_S", 30) * 1000 } : {}),
  retentionMs: decimal("MM_RETENTION_DAYS", 7) * 24 * 60 * 60 * 1000,
  sweepDelayMs: { min: sweepMin * 1000, max: sweepMax * 1000 },
  rateLimitPerMinute: Number(whole("MM_RATE_LIMIT_PER_MINUTE", 600n)),
  trustProxy,
  allowedOrigins,
  pollMs: Number(whole("MM_POLL_MS", 1_000n)),
  misbehave,
  ...(treasury ? { treasury } : {}),
  ...(adminToken ? { adminToken } : {}),
  ...(peerUrl && peerSecret ? { peerUrl, peerSecret } : {}),
  ...(topUpWallet ? { topUpWallet } : {}),
  ...(target ? { targetInventory: BigInt(target) } : {}),
  topUpReserve: whole("MM_TOPUP_RESERVE_LAMPORTS", 50_000_000n),
  breakerDrop: whole("MM_BREAKER_DROP_LAMPORTS", 1_000_000_000n),
  ...(optional("MM_BREAKER_CHECK_MS") ? { breakerCheckMs: Number(whole("MM_BREAKER_CHECK_MS", 30_000n)) } : {}),
  ...(optional("MM_MAX_HOURLY_LAMPORTS") ? { maxHourly: whole("MM_MAX_HOURLY_LAMPORTS", 0n) } : {}),
  ...(testing && optional("MM_HOURLY_WINDOW_MS") ? { hourlyWindowMs: Number(whole("MM_HOURLY_WINDOW_MS", 3_600_000n)) } : {}),
  ...(alertWebhook ? { alertWebhook } : {}),
  ...(optional("MM_NOTE_MERGE") === "0" ? { mergeNotes: false } : {}),
  ...(testing && optional("MM_QUOTE_HOLD_MS") ? { quoteHoldMs: Number(whole("MM_QUOTE_HOLD_MS", 120_000n)) } : {}),
  ...(optional("MM_LOG") === "1" ? { log: (line: string) => process.stderr.write(`[mm] ${line}\n`) } : {}),
  ...(crashAt ? { afterSave: (state: State) => void (state === crashAt && process.kill(process.pid, "SIGKILL")) } : {}),
});
process.stdout.write(`chain from the ${mm.chainSource}\nmarket maker (${role}) on ${mm.url}\n`);
const stop = () => void mm.stop().then(() => process.exit(0));
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
