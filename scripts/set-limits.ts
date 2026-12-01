// Sets the vault program's adjustable pool limits (`max_shield_lamports` and
// `max_total_lamports`) via SET_LIMITS (tag 5), signed and paid by the program's
// upgrade authority, and prints the resulting on-chain limits.
//
// Usage:
//   B2_MAINNET_RPC=… B2_UPGRADE_AUTHORITY_KEYPAIR=<keypair.json> node --experimental-transform-types --no-warnings --import ./scripts/resolve-ts.mjs scripts/set-limits.ts \
//     --max-shield 25000000000 --max-total 500000000000 [--keypair <keypair.json>] [--check] [--localnet]
//
// Neither the RPC URL nor the key file's contents are ever printed.

import { readFile } from "node:fs/promises";
import { address, createKeyPairSignerFromBytes, getAddressDecoder } from "@solana/kit";
import {
  DEFAULT_VAULT_CONFIG,
  MAINNET_GENESIS_HASH,
  checkGenesisHash,
  connect,
  endpointsFromEnv,
  readTreasuryOwner,
  readVaultLimits,
  sendVaultInstruction,
  vaultProgramDataAddress,
  vaultSetLimitsInstruction,
} from "b2-core";

function option(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  return index === -1 ? undefined : process.argv[index + 1];
}

const check = process.argv.includes("--check");
const localnet = process.argv.includes("--localnet");
const endpoint = localnet ? endpointsFromEnv().solanaRpcUrl : process.env["B2_MAINNET_RPC"];
const keyFile = option("--keypair") ?? process.env["B2_UPGRADE_AUTHORITY_KEYPAIR"];
if (!endpoint) throw new Error(localnet ? "SOLANA_RPC_URL is required" : "B2_MAINNET_RPC is required");
if (!check && !keyFile) throw new Error("--keypair <file> or B2_UPGRADE_AUTHORITY_KEYPAIR is required");

const pinned = JSON.parse(await readFile(new URL("../apps/web/mainnet-beta.json", import.meta.url), "utf8")) as { vaultProgramId: string };
const program = address(option("--program") ?? (localnet ? DEFAULT_VAULT_CONFIG.programId : pinned.vaultProgramId));

if (!localnet) await checkGenesisHash(endpoint, MAINNET_GENESIS_HASH);
const conn = await connect({
  endpoints: { solanaRpcUrl: endpoint, indexerUrl: "http://127.0.0.1:9", proverUrl: "http://127.0.0.1:9" },
  allowOrigins: [new URL(endpoint).origin],
});
const rpc = conn.client.solanaRpc;
const vault = { ...DEFAULT_VAULT_CONFIG, programId: program, universal: true };

const before = await readVaultLimits(conn, vault);
const treasuryBefore = Buffer.from(await readTreasuryOwner(conn, vault)).toString("hex");
if (check) {
  process.stdout.write(
    `${JSON.stringify(
      {
        program,
        maxShieldLamports: before.maxShieldLamports.toString(),
        maxTotalLamports: before.maxTotalLamports.toString(),
        treasuryOwner: treasuryBefore,
      },
      null,
      2,
    )}\n`,
  );
  process.exit(0);
}

const maxShieldText = option("--max-shield") ?? process.env["B2_MAX_SHIELD_LAMPORTS"];
const maxTotalText = option("--max-total") ?? process.env["B2_MAX_TOTAL_LAMPORTS"];
if (!/^\d+$/.test(maxShieldText ?? "") || !/^\d+$/.test(maxTotalText ?? "")) {
  throw new Error("--max-shield <lamports> and --max-total <lamports> are required");
}
const maxShieldLamports = BigInt(maxShieldText!);
const maxTotalLamports = BigInt(maxTotalText!);
if (maxShieldLamports > maxTotalLamports) throw new Error("max_shield_lamports must be <= max_total_lamports");

const authority = await createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(await readFile(keyFile!, "utf8")) as number[]));
const programData = (await rpc.getAccountInfo(await vaultProgramDataAddress(program), { encoding: "base64", commitment: "confirmed" }).send()).value;
if (!programData) throw new Error("the vault program has no ProgramData account: it is not upgradeable");
const header = Buffer.from(programData.data[0], "base64");
const named = header[12] === 1 ? getAddressDecoder().decode(header.subarray(13, 45)) : null;
if (named !== authority.address) throw new Error("this key is not the program's upgrade authority");

const sent = await sendVaultInstruction(conn, authority, await vaultSetLimitsInstruction(program, authority, { maxShieldLamports, maxTotalLamports }));
const after = await readVaultLimits(conn, vault);
const treasuryAfter = Buffer.from(await readTreasuryOwner(conn, vault)).toString("hex");
if (after.maxShieldLamports !== maxShieldLamports || after.maxTotalLamports !== maxTotalLamports) {
  throw new Error("on-chain limits did not match the values sent");
}
if (treasuryAfter !== treasuryBefore) {
  throw new Error("treasury owner changed unexpectedly");
}

process.stdout.write(
  `${JSON.stringify(
    {
      signature: sent.signature,
      slot: sent.slot.toString(),
      maxShieldLamports: after.maxShieldLamports.toString(),
      maxTotalLamports: after.maxTotalLamports.toString(),
      treasuryOwner: treasuryAfter,
    },
    null,
    2,
  )}\n`,
);
