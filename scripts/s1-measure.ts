// Vault proving time (native), compute units and
// transaction size of each private transaction shape on localnet, written to
// evidence/s1/<mode>.json, and each shape's proof inputs to .cache/s1/ for the
// browser measurement (scripts/s1-measure-web.ts).
//
//   B2_S1_MODE=universal  this branch's program (vault_universal), as loaded by scripts/localnet.sh
//   B2_S1_MODE=beta     the mainnet-beta source built with `test-keys` (transfer1, transfer2),
//                         loaded at the same program ID, proven by that source's helper and keys:
//                         B2_S1_BETA_PROVER, B2_S1_BETA_ZK
//
//   bash scripts/localnet.sh run -- node --import ./scripts/resolve-ts.mjs scripts/s1-measure.ts

import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AssetRegistry } from "@heliuslabs/spr/transaction";
import { address, generateKeyPairSigner, lamports, type Signature, type TransactionSigner } from "@solana/kit";
import {
  B2Keys,
  B2Wallet,
  DEFAULT_VAULT_CONFIG,
  MemoryStateStore,
  SOL,
  buildVaultStatement,
  callVaultHelper,
  checkMint,
  connect,
  encodeVaultRequest,
  findVaultUtxos,
  generateMnemonic,
  lockHash,
  lockPoint,
  prepareVaultTransfer,
  prepareVaultUnshield,
  sendPreparedVault,
  unshieldFee,
  vaultClaim,
  type B2Connection,
  type FoundVaultUtxo,
  type PreparedVaultTransaction,
  type VaultConfig,
  type VaultRequest,
  type VaultStatement,
} from "b2-core";

const ROOT = new URL("..", import.meta.url).pathname;
const MODE = process.env["B2_S1_MODE"] === "beta" ? "beta" : "universal";
const PROVES = 5;
const NOTE = 200_000_000n;

const config: VaultConfig =
  MODE === "universal"
    ? DEFAULT_VAULT_CONFIG
    : {
        programId: DEFAULT_VAULT_CONFIG.programId,
        artifacts: { proverBin: process.env["B2_S1_BETA_PROVER"]!, zkDir: process.env["B2_S1_BETA_ZK"]! },
        // Only switches the client to transfer1/transfer2; no transfer names it.
        stateAccount: address("11111111111111111111111111111111"),
      };
if (MODE === "beta" && (!process.env["B2_S1_BETA_PROVER"] || !process.env["B2_S1_BETA_ZK"])) throw new Error("B2_S1_BETA_PROVER and B2_S1_BETA_ZK are required");

const say = (text: string) => process.stdout.write(`[s1-measure ${MODE}] ${text}\n`);
const median = (values: readonly number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

let conn: B2Connection;
let sponsor: TransactionSigner;
let bobIndex = 1;

async function confirmAirdrop(to: TransactionSigner["address"], amount: bigint): Promise<void> {
  const signature = await conn.client.solanaRpc.requestAirdrop(to, lamports(amount)).send();
  await conn.client.confirmTransaction(signature);
}

async function computeUnits(signature: Signature): Promise<number> {
  for (let attempt = 0; attempt < 40; attempt++) {
    const tx = await conn.client.solanaRpc.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 1 as never, encoding: "json" }).send();
    const units = tx?.meta?.computeUnitsConsumed;
    if (units !== undefined) return Number(units);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`no compute units for ${signature}`);
}

/** Native vault proofs of one statement, `PROVES` times (the helper's own prove timer). */
async function proveTimes(statement: VaultStatement): Promise<number[]> {
  const times: number[] = [];
  for (let run = 0; run < PROVES; run++) {
    const response = (await callVaultHelper(config.artifacts, "prove", { circuit: statement.circuit, proofInputs: statement.program.proofInputs, publicHash: statement.program.publicHash })) as { proveMs: number };
    times.push(response.proveMs);
  }
  return times;
}

async function bobRequest(bob: B2Keys): Promise<{ index: number; request: VaultRequest }> {
  const index = bobIndex++;
  const secret = bob.vaultSecret(index);
  try {
    return { index, request: { version: 2, claim: await vaultClaim(config, secret), viewingPublicKey: bob.receiveKeypair(index).viewingPublicKey() } };
  } finally {
    secret.fill(0);
  }
}

interface Shape {
  readonly name: string;
  readonly circuit: string;
  readonly pool?: unknown;
  readonly nativeProveMs: number[];
  readonly nativeProveMedianMs: number;
  readonly sppProveMs?: number;
  readonly computeUnits?: number;
  readonly instructionDataLength?: number;
  readonly accounts?: number;
  readonly messageSize?: number;
}

async function landed(prepared: PreparedVaultTransaction): Promise<Pick<Shape, "computeUnits" | "instructionDataLength" | "accounts" | "messageSize" | "sppProveMs" | "pool">> {
  const sent = await sendPreparedVault(conn, prepared);
  return {
    pool: prepared.built.circuit,
    sppProveMs: Math.round(prepared.built.sppProveMs),
    computeUnits: await computeUnits(sent.signature),
    instructionDataLength: prepared.built.instructionDataLength,
    accounts: prepared.built.accounts.length,
    messageSize: prepared.built.messageSize,
  };
}

async function exportInputs(name: string, statement: VaultStatement): Promise<void> {
  const dir = join(ROOT, ".cache", "s1");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${MODE}-${name}.json`), JSON.stringify({ circuit: statement.circuit, proofInputs: Buffer.from(statement.program.proofInputs).toString("base64"), publicHash: Buffer.from(statement.program.publicHash).toString("base64") }));
}

conn = await connect();
sponsor = await generateKeyPairSigner();
const funder = await generateKeyPairSigner();
await confirmAirdrop(sponsor.address, 100_000_000_000n);
await confirmAirdrop(funder.address, 100_000_000_000n);
const mnemonic = generateMnemonic();
const aliceKeys = await B2Keys.fromMnemonic(mnemonic);
const bob = await B2Keys.fromMnemonic(generateMnemonic());
// Shields name no vault_universal account, so the wallet runs on the default config in either mode.
const alice = await B2Wallet.open({ mnemonic, connection: conn, sponsor, store: new MemoryStateStore(), vault: DEFAULT_VAULT_CONFIG });
for (let shield = 0; shield < 10; shield++) await alice.shield({ from: funder, asset: SOL, amount: NOTE });
const secretOf = (utxo: FoundVaultUtxo) => (utxo.source === "address" ? aliceKeys.addressSecret() : aliceKeys.vaultSecret(utxo.index));
const taken = new Set<string>();
/** An unspent note of NOTE lamports not handed out before. */
const take = async () => {
  const note = (await alice.vaultUtxos()).find((utxo) => !utxo.spent && utxo.amount === NOTE && !taken.has(Buffer.from(utxo.utxoHash).toString("hex")));
  if (!note) throw new Error("no note left");
  taken.add(Buffer.from(note.utxoHash).toString("hex"));
  return note;
};
const takeAll = async (count: number) => {
  const out: FoundVaultUtxo[] = [];
  for (let at = 0; at < count; at++) out.push(await take());
  return out;
};

const transferInput = async (inputs: FoundVaultUtxo[]) => {
  const { index, request } = await bobRequest(bob);
  const total = inputs.reduce((sum, utxo) => sum + utxo.amount, 0n);
  return { conn, config, sponsor, sender: bob.receiveKeypair(index), inputs: inputs.map((utxo) => ({ utxo, secret: secretOf(utxo) })), request, paymentAmount: 1_000_000n, change: { claim: request.claim, amount: total - 1_000_000n } };
};

const shapes: Shape[] = [];
for (const [name, count] of [["transfer, 1 note", 1], ["transfer, 2 notes", 2]] as const) {
  const statementInputs = await transferInput(await takeAll(count));
  const statement = await buildVaultStatement({ ...statementInputs, kind: "transfer", assets: new AssetRegistry() });
  const times = await proveTimes(statement);
  await exportInputs(count === 1 ? "transfer-1" : "transfer-2", statement);
  const prepared = await prepareVaultTransfer({ ...(await transferInput(await takeAll(count))), forbidden: [] });
  shapes.push({ name, circuit: statement.circuit, nativeProveMs: times, nativeProveMedianMs: median(times), ...(await landed(prepared)) });
  say(`${name}: ${statement.circuit}, native ${median(times)} ms`);
}

if (MODE === "universal") {
  // A lock CLAIM: the lock made by an ordinary transfer, then spent through the lock path.
  const scalar = () => {
    const bytes = new Uint8Array(randomBytes(32));
    bytes[0] = 0;
    return bytes;
  };
  const [sC, pC, sR, pR, w] = [scalar(), scalar(), scalar(), scalar(), scalar()];
  const terms = {
    claimantShare: await lockPoint(config, sC),
    claimantKey: await lockPoint(config, pC),
    refunderShare: await lockPoint(config, sR),
    refunderKey: await lockPoint(config, pR),
    codeHash: new Uint8Array(((await callVaultHelper(config.artifacts, "poseidon", { inputs: [w] })) as { hash: Uint8Array }).hash),
    refundSlot: 1n << 40n,
    lateClaimSlot: 0n,
    refundOwner: (await bobRequest(bob)).request.claim,
    feeBps: 0,
  };
  const claim = await lockHash(config, terms);
  const shapeOf = async (name: string) => {
    const index = bobIndex++;
    const keypair = bob.receiveKeypair(index);
    await alice.send({ to: encodeVaultRequest({ claim, viewingPublicKey: keypair.viewingPublicKey() }), asset: SOL, amount: 10_000_000n });
    const [note] = await findVaultUtxos({ conn, config, candidates: [{ index, keypair, claim }] });
    const { index: at, request } = await bobRequest(bob);
    const input = { conn, config, sponsor, sender: bob.receiveKeypair(at), inputs: [{ utxo: note!, secret: new Uint8Array(32) }], request, paymentAmount: note!.amount, change: { claim: request.claim, amount: 0n }, lock: { path: "claim" as const, terms, share: sC, code: w } };
    return { name, input };
  };
  const { name, input } = await shapeOf("lock CLAIM");
  const statement = await buildVaultStatement({ ...input, kind: "transfer", assets: new AssetRegistry() });
  const times = await proveTimes(statement);
  await exportInputs("claim", statement);
  shapes.push({ name, circuit: statement.circuit, nativeProveMs: times, nativeProveMedianMs: median(times), ...(await landed(await prepareVaultTransfer({ ...input, forbidden: [] }))) });
  say(`${name}: native ${median(times)} ms`);
}

{
  // The unshield: its statement in either mode; on chain only in this branch's mode (the
  // beta client would name a state account the localnet program does not take).
  const utxo = await take();
  const { index } = await bobRequest(bob);
  const payout = 50_000_000n;
  const input = {
    conn,
    config,
    sponsor,
    sender: bob.receiveKeypair(index),
    assets: new AssetRegistry(),
    utxo,
    secret: secretOf(utxo),
    payoutAmount: payout,
    change: { claim: (await bobRequest(bob)).request.claim, amount: utxo.amount - payout - unshieldFee(config, payout) },
  };
  const recipient = (await generateKeyPairSigner()).address;
  const statement = await buildVaultStatement({ ...input, kind: "unshield", account: recipient });
  const times = await proveTimes(statement);
  const onChain = MODE === "universal" ? await landed(await prepareVaultUnshield({ ...input, asset: await checkMint(conn, undefined as never, SOL), to: recipient, forbidden: [] })) : {};
  shapes.push({ name: "unshield", circuit: statement.circuit, nativeProveMs: times, nativeProveMedianMs: median(times), ...onChain });
  say(`unshield: native ${median(times)} ms`);
}

const metadata = async (circuit: string) => {
  const { readFile } = await import("node:fs/promises");
  return (JSON.parse(await readFile(join(config.artifacts.zkDir!, circuit, "metadata.json"), "utf8")) as { num_constraints: number }).num_constraints;
};
const constraints: Record<string, number> = {};
for (const circuit of new Set(shapes.map((shape) => shape.circuit))) constraints[circuit] = await metadata(circuit);

alice.destroy();
aliceKeys.destroy();
bob.destroy();
await mkdir(join(ROOT, "evidence", "s1"), { recursive: true });
await writeFile(join(ROOT, "evidence", "s1", `${MODE}.json`), `${JSON.stringify({ mode: MODE, proves: PROVES, constraints, shapes }, null, 2)}\n`);
say("written");
