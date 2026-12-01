// The B2 fee of each claimed exit session, checked on chain:
//
//   node … apps/mm/src/fee-check.ts
//
// With an exit market maker's settings (MM_DB, MM_DB_KEY, the ZOLANA_*
// endpoints, MM_VAULT_*). For every claimed session the store still keeps
// (MM_RETENTION_DAYS): its claim transaction, read at finalized, must hold a note to
// the treasury owner the config account names, of exactly the quoted fee. The
// note is encrypted to the session's lock viewing key, which only the user and
// this market maker hold, so this is where it can be checked. Read-only;
// prints signatures and amounts only.

import { address } from "@solana/kit";
import { DEFAULT_VAULT_CONFIG, connect, endpointsFromEnv, findVaultUtxosInTransaction, isLoopbackUrl, readTreasuryOwner, type VaultConfig } from "b2-core";
import { fromHex, viewer } from "b2-settlement-client";
import { Store } from "./store.ts";

const fail = (message: string): never => {
  process.stderr.write(`fee-check: ${message}\n`);
  process.exit(1);
};
const env = (name: string): string => process.env[name]?.trim() || fail(`${name} is required`);
const optional = (name: string): string | undefined => process.env[name]?.trim() || undefined;

interface Claimed {
  readonly id: string;
  readonly side: "entry" | "exit";
  readonly quote: { readonly fee?: string };
  readonly user?: { readonly lockViewingSecret: string };
  readonly claimSignature?: string;
}

const NOT_CLAIMED = ["quoted", "session", "locked", "authorized", "funded", "swept", "refunded", "recovered", "closed"];
const endpoints = endpointsFromEnv();
const remote = Object.values(endpoints).filter((url) => !isLoopbackUrl(url));
const conn = await connect({ endpoints, ...(remote.length > 0 ? { allowOrigins: remote.map((url) => new URL(url).origin) } : {}) });
const programId = optional("MM_VAULT_PROGRAM_ID");
const stateAccount = optional("MM_VAULT_STATE_ACCOUNT");
const vault: VaultConfig = { ...DEFAULT_VAULT_CONFIG, ...(programId ? { programId: address(programId) } : {}), ...(stateAccount ? { stateAccount: address(stateAccount) } : {}), universal: true };
const store = new Store(env("MM_DB"), Buffer.from(env("MM_DB_KEY"), "hex"));
// Fees in the ledger with MM_TREASURY_ADDRESS set are encrypted to the treasury: a restore of the treasury wallet checks those.
const sealed = new Set(store.fees().map((row) => row.signature));
const claimed = store.open<Claimed>(NOT_CLAIMED).filter((session) => session.side === "exit" && session.claimSignature && session.user && !(sealed.has(session.claimSignature) && optional("MM_TREASURY_ADDRESS")));
store.close();
const treasury = await readTreasuryOwner(conn, vault);
let ok = 0;
for (const session of claimed) {
  const found = await findVaultUtxosInTransaction({ conn, config: vault, signature: session.claimSignature as never, commitment: "finalized", candidates: [{ index: 1, keypair: viewer(fromHex(session.user!.lockViewingSecret)) as never, claim: treasury }] });
  const fee = BigInt(session.quote.fee ?? -1);
  const paid = found?.utxos.reduce((sum, note) => sum + note.amount, 0n) ?? 0n;
  const match = found?.ok === true && paid === fee;
  if (match) ok++;
  process.stdout.write(`${session.claimSignature}: treasury note ${paid} lamports, quoted fee ${fee}: ${match ? "ok" : "MISMATCH"}\n`);
}
process.stdout.write(`${ok} of ${claimed.length} claims pay the treasury the quoted fee\n`);
process.exit(ok === claimed.length ? 0 : 1);
