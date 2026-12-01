// The localnet vault program's config account: TREASURY_OWNER, the claim of
// the B2 fee outputs, set to the claim of LOCALNET_TREASURY_SECRET (a public
// test value; localnet only). One INIT_CONFIG transaction, signed and paid by
// the localnet upgrade authority (scripts/localnet-keys.ts), the only key the
// program accepts. Loopback RPC only; does nothing when the account exists,
// the vault program is not loaded, or B2_LOCALNET_NO_CONFIG is set (a program
// without the config instruction: the S1 baseline measurement).
//
//   node --import ./scripts/resolve-ts.mjs scripts/localnet-config.ts

import { lamports } from "@solana/kit";
import { DEFAULT_VAULT_CONFIG, connect, readTreasuryOwner, sendVaultInstruction, vaultClaim, vaultConfigPda, vaultInitConfigInstruction } from "b2-core";
import { LOCALNET_TREASURY_SECRET, localnetUpgradeAuthority } from "./localnet-keys.ts";

export { LOCALNET_TREASURY_SECRET };

const endpoint = process.env["ZOLANA_ENDPOINT"] ?? "http://127.0.0.1:8899";
if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(endpoint).hostname)) throw new Error("refusing a non-loopback RPC");
const conn = await connect({
  endpoints: { solanaRpcUrl: endpoint, indexerUrl: process.env["ZOLANA_INDEXER_URL"] ?? "http://127.0.0.1:8784", proverUrl: process.env["ZOLANA_PROVER_URL"] ?? "http://127.0.0.1:3001" },
});
const rpc = conn.client.solanaRpc;
const config = DEFAULT_VAULT_CONFIG;
const program = (await rpc.getAccountInfo(config.programId, { encoding: "base64" }).send()).value;
if (process.env["B2_LOCALNET_NO_CONFIG"]) {
  process.stdout.write("[localnet-config] B2_LOCALNET_NO_CONFIG: no config account\n");
} else if (!program?.executable) {
  process.stdout.write("[localnet-config] the vault program is not loaded; no config account\n");
} else if ((await rpc.getAccountInfo(await vaultConfigPda(config.programId), { encoding: "base64" }).send()).value) {
  process.stdout.write("[localnet-config] the config account exists\n");
} else {
  const authority = await localnetUpgradeAuthority();
  if ((await rpc.getBalance(authority.address, { commitment: "confirmed" }).send()).value < 100_000_000n) {
    await conn.client.confirmTransaction(await rpc.requestAirdrop(authority.address, lamports(1_000_000_000n), { commitment: "confirmed" }).send());
  }
  const treasury = await vaultClaim(config, LOCALNET_TREASURY_SECRET);
  await sendVaultInstruction(conn, authority, await vaultInitConfigInstruction(config.programId, authority, treasury));
  const stored = await readTreasuryOwner(conn, config);
  if (Buffer.compare(Buffer.from(stored), Buffer.from(treasury)) !== 0) throw new Error("the config account holds another treasury owner");
  process.stdout.write("[localnet-config] created the config account\n");
}
