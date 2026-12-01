// The mainnet-beta client (b2-core at 8828ce8), for the S5b upgrade rehearsal.
// tests/localnet/s5b.test.ts copies this file into a worktree of that commit
// and runs it there, so `b2-core` is that commit's. Localnet only; it prints
// one JSON line (balances, circuits, error codes), never a key or a phrase.
//
//   node --experimental-transform-types --import ./scripts/resolve-ts.mjs old-client.ts <setup|balances|after-upgrade> <dir>
//
// <dir> holds mnemonics.json ({ a, b }) and sponsor.json (a 64-byte keypair).
// OLD_VAULT_PROGRAM_ID and OLD_VAULT_STATE_ACCOUNT select the beta at the
// mainnet program ID (its state account is created by `setup` if missing).

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { address, createKeyPairSignerFromBytes, generateKeyPairSigner, lamports, type Address } from "@solana/kit";
import { B2Error, B2Wallet, DEFAULT_VAULT_CONFIG, MemoryStateStore, SOL, connect, sendVaultInstruction, vaultInitStateInstruction } from "b2-core";

const [command, dir] = process.argv.slice(2) as [string, string];
const conn = await connect();
const mnemonics = JSON.parse(await readFile(join(dir, "mnemonics.json"), "utf8")) as { a: string; b: string };
const sponsor = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(await readFile(join(dir, "sponsor.json"), "utf8")) as number[]));
const programId = process.env["OLD_VAULT_PROGRAM_ID"];
const stateAccount = process.env["OLD_VAULT_STATE_ACCOUNT"];
const vault = { ...DEFAULT_VAULT_CONFIG, ...(programId ? { programId: address(programId) } : {}), ...(stateAccount ? { stateAccount: address(stateAccount) } : {}) };
if (command === "setup" && vault.stateAccount && !(await conn.client.solanaRpc.getAccountInfo(vault.stateAccount, { encoding: "base64" }).send()).value) {
  await sendVaultInstruction(conn, sponsor, vaultInitStateInstruction(vault.programId, sponsor, vault.stateAccount));
}
const open = (mnemonic: string) => B2Wallet.open({ mnemonic, connection: conn, sponsor, store: new MemoryStateStore(), vault });
const sol = async (wallet: B2Wallet) => ((await wallet.balances()).find((entry) => entry.asset === SOL)?.amount ?? 0n).toString();
const airdrop = async (to: Address, amount: bigint) => conn.client.confirmTransaction(await conn.client.solanaRpc.requestAirdrop(to, lamports(amount)).send());

/** An operation's outcome: its circuit, or the error's code and the program's custom error, if any. */
async function attempt(run: () => Promise<{ built?: { vaultCircuit?: string } }>): Promise<Record<string, unknown>> {
  try {
    const sent = await run();
    return { ok: true, circuit: sent.built?.vaultCircuit ?? null };
  } catch (error) {
    const details = error instanceof B2Error ? error.details : undefined;
    const custom = /"Custom":"?(\d+)/.exec(JSON.stringify(details?.["err"] ?? null))?.[1];
    return { ok: false, code: error instanceof B2Error ? error.code : "UNKNOWN", custom: custom ? Number(custom) : null, err: details?.["err"] ?? null };
  }
}

const a = await open(mnemonics.a);
const b = await open(mnemonics.b);
await a.syncAll();
await b.syncAll();
const out: Record<string, unknown> = {};
if (command === "setup") {
  const funder = await generateKeyPairSigner();
  await airdrop(funder.address, 3_000_000_000n);
  // Two notes in A and one in B; then a one-note and a two-note transfer from A to B.
  await a.shield({ from: funder, asset: SOL, amount: 300_000_000n });
  await a.shield({ from: funder, asset: SOL, amount: 300_000_000n });
  await b.shield({ from: funder, asset: SOL, amount: 400_000_000n });
  const to = await b.address();
  out["one"] = await attempt(() => a.send({ to, asset: SOL, amount: 100_000_000n }));
  await a.syncAll();
  out["two"] = await attempt(() => a.send({ to, asset: SOL, amount: 450_000_000n }));
  await a.syncAll();
  await b.syncAll();
} else if (command === "after-upgrade") {
  const funder = await generateKeyPairSigner();
  await airdrop(funder.address, 1_000_000_000n);
  const recipient = (await generateKeyPairSigner()).address;
  const to = await a.address();
  out["transfer"] = await attempt(() => b.send({ to, asset: SOL, amount: 10_000_000n }));
  out["unshield"] = await attempt(() => b.unshield({ to: recipient, asset: SOL, amount: 10_000_000n }));
  out["shield"] = await attempt(() => b.shield({ from: funder, asset: SOL, amount: 10_000_000n }));
  await b.syncAll();
}
out["a"] = await sol(a);
out["b"] = await sol(b);
a.destroy();
b.destroy();
process.stdout.write(`${JSON.stringify(out)}\n`);
process.exit(0);
