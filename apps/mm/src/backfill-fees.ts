// Publishes fee openings sealed to the treasury for claimed exit sessions that
// predate the permanent fee ledger (encrypted to the lock viewing key):
//
//   node … apps/mm/src/backfill-fees.ts
//
// Needs the exit market maker's env, plus MM_TREASURY_ADDRESS (the treasury
// wallet's public b2 address). Read-only on the chain; writes only the
// fee_ledger table. Prints signatures and amounts only.

import { address } from "@solana/kit";
import {
  DEFAULT_VAULT_CONFIG,
  connect,
  decodeVaultAddress,
  endpointsFromEnv,
  encodeVaultOpeningPlaintext,
  findVaultUtxosInTransaction,
  isLoopbackUrl,
  readTreasuryOwner,
  sealOpening,
  type VaultConfig,
} from "b2-core";
import { fromHex, viewer } from "b2-settlement-client";
import { Store } from "./store.ts";

const fail = (message: string): never => {
  process.stderr.write(`backfill-fees: ${message}\n`);
  process.exit(1);
};
const env = (name: string): string => process.env[name]?.trim() || fail(`${name} is required`);
const optional = (name: string): string | undefined => process.env[name]?.trim() || undefined;

interface Claimed {
  readonly side: "entry" | "exit";
  readonly quote: { readonly fee?: string };
  readonly user?: { readonly lockViewingSecret: string };
  readonly claimSignature?: string;
}

const NOT_CLAIMED = ["quoted", "session", "locked", "authorized", "funded", "swept", "refunded", "recovered", "closed"];
let treasuryView!: Uint8Array;
let treasuryClaim!: Uint8Array;
try {
  const payee = decodeVaultAddress(env("MM_TREASURY_ADDRESS"));
  treasuryView = payee.viewingPublicKey.toBytes();
  treasuryClaim = payee.claim;
} catch {
  fail("MM_TREASURY_ADDRESS is not a b2 reusable address");
}

const endpoints = endpointsFromEnv();
const remote = Object.values(endpoints).filter((url) => !isLoopbackUrl(url));
const conn = await connect({ endpoints, ...(remote.length > 0 ? { allowOrigins: remote.map((url) => new URL(url).origin) } : {}) });
const programId = optional("MM_VAULT_PROGRAM_ID");
const stateAccount = optional("MM_VAULT_STATE_ACCOUNT");
const vault: VaultConfig = {
  ...DEFAULT_VAULT_CONFIG,
  ...(programId ? { programId: address(programId) } : {}),
  ...(stateAccount ? { stateAccount: address(stateAccount) } : {}),
  universal: true,
};
const store = new Store(env("MM_DB"), Buffer.from(env("MM_DB_KEY"), "hex"));
const claimed = store.open<Claimed>(NOT_CLAIMED).filter((session) => session.side === "exit" && session.claimSignature && session.user);
const treasury = await readTreasuryOwner(conn, vault);
if (Buffer.compare(Buffer.from(treasury), Buffer.from(treasuryClaim!)) !== 0) fail("MM_TREASURY_ADDRESS is not the treasury owner the config account names");
let wrote = 0;
for (const session of claimed) {
  const found = await findVaultUtxosInTransaction({
    conn,
    config: vault,
    signature: session.claimSignature as never,
    commitment: "finalized",
    candidates: [{ index: 1, keypair: viewer(fromHex(session.user!.lockViewingSecret)) as never, claim: treasury }],
  });
  if (!found?.ok || !found.utxos[0]) {
    process.stdout.write(`${session.claimSignature}: no treasury note\n`);
    continue;
  }
  for (const note of found.utxos) {
    const hash = Buffer.from(note.utxoHash).toString("hex");
    if (store.hasFee(hash)) continue;
    type Fields = { blinding?: Uint8Array | number[]; data?: { records?: { kind: "ringData" | "utxoData" | "memo"; bytes: Uint8Array | number[] }[] } };
    const outer = note.walletUtxo as Fields & { utxo?: Fields };
    const fields = outer.utxo ?? outer;
    if (!fields.blinding || fields.blinding.length !== 32) {
      process.stdout.write(`${session.claimSignature}: no opening\n`);
      continue;
    }
    const records = (fields.data?.records ?? []).map((record) => ({ kind: record.kind, bytes: new Uint8Array(record.bytes) }));
    const sealed = await sealOpening(vault.artifacts, {
      viewingPublicKey: treasuryView,
      plaintext: encodeVaultOpeningPlaintext({ assetId: note.assetId, amount: note.amount, blinding: new Uint8Array(fields.blinding), records }),
      signature: session.claimSignature!,
      slot: 1,
      leafIndex: note.leafIndex,
      utxoHash: note.utxoHash,
    });
    store.putFee(session.claimSignature!, sealed.utxoHash, sealed, note.amount);
    wrote++;
    process.stdout.write(`${session.claimSignature}: sealed ${note.amount} lamports\n`);
  }
}
store.close();
process.stdout.write(`backfilled ${wrote} fee opening(s) from ${claimed.length} claimed session(s)\n`);
