// Shields an entry market maker's private inventory from a public wallet:
//
//   node … apps/mm/src/shield.ts <source-keypair-file> <lamports-per-deposit> <deposits>
//
// With the market maker's own settings (MM_MNEMONIC_FILE, MM_FEE_PAYER_FILE,
// the ZOLANA_* endpoints, MM_VAULT_*, MM_CHAIN_CACHE_DIR, MM_SNAPSHOT_FILE),
// while it is stopped. Each deposit is at most the vault's per-deposit cap.
// Prints addresses, amounts and signatures only.

import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { address, createKeyPairSignerFromBytes } from "@solana/kit";
import { B2Wallet, DEFAULT_VAULT_CONFIG, FileTransactionCache, MemoryStateStore, SOL, connect, endpointsFromEnv, isLoopbackUrl, readVaultLimits, type VaultConfig } from "b2-core";

const fail = (message: string): never => {
  process.stderr.write(`shield: ${message}\n`);
  process.exit(1);
};
const env = (name: string): string => process.env[name]?.trim() || fail(`${name} is required`);
const optional = (name: string): string | undefined => process.env[name]?.trim() || undefined;
const keypair = async (file: string) => createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(await readFile(file, "utf8")) as number[]));

const [sourceFile, perText, countText] = process.argv.slice(2);
if (!sourceFile || !/^\d{1,19}$/.test(perText ?? "") || !/^\d{1,2}$/.test(countText ?? "")) fail("usage: shield.ts <source-keypair-file> <lamports-per-deposit> <deposits>");
const per = BigInt(perText!);
const count = Number(countText);

const endpoints = endpointsFromEnv();
const remote = Object.values(endpoints).filter((url) => !isLoopbackUrl(url));
const conn = await connect({ endpoints, ...(remote.length > 0 ? { allowOrigins: remote.map((url) => new URL(url).origin) } : {}) });
const programId = optional("MM_VAULT_PROGRAM_ID");
const stateAccount = optional("MM_VAULT_STATE_ACCOUNT");
const cacheDir = optional("MM_CHAIN_CACHE_DIR");
const cache = cacheDir ? new FileTransactionCache(cacheDir) : undefined;
const vault: VaultConfig = {
  ...DEFAULT_VAULT_CONFIG,
  ...(programId ? { programId: address(programId) } : {}),
  ...(stateAccount ? { stateAccount: address(stateAccount) } : {}),
  ...(cache ? { transactionCache: cache } : {}),
  universal: true,
};
const { maxShieldLamports } = await readVaultLimits(conn, vault);
if (per <= 0n || per > maxShieldLamports || count < 1) fail(`each deposit is 1 to ${maxShieldLamports} lamports (on-chain limit), at least one deposit`);
const source = await keypair(sourceFile!);
const wallet = await B2Wallet.open({
  mnemonic: (await readFile(env("MM_MNEMONIC_FILE"), "utf8")).trim(),
  connection: conn,
  sponsor: await keypair(env("MM_FEE_PAYER_FILE")),
  store: new MemoryStateStore(),
  vault,
  ...(cache ? { transactionCache: cache } : {}),
});
const snapshotFile = optional("MM_SNAPSHOT_FILE");
if (snapshotFile && cache && !(await cache.loadMirrorState())) {
  const bytes = await readFile(snapshotFile);
  const imported = await wallet.importWebSnapshot(new Uint8Array(bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes));
  if (!imported.accepted) fail(`the snapshot was refused: ${imported.rejection?.message ?? "rejected"}`);
}
process.stdout.write(`from ${source.address}\n`);
for (let i = 0; i < count; i++) {
  const sent = await wallet.shield({ from: source, asset: SOL, amount: per });
  process.stdout.write(`shielded ${sent.amount} lamports: ${sent.signature}\n`);
}
wallet.destroy();
