// Milestone S1: vault_universal and lock notes on localnet (T1 to T11; T12 is
// pnpm test:quick and pnpm test:web). Lock notes are made by an ordinary
// transfer to a request whose claim is the lock hash; each lock path then
// spends one with the wallet's own prepareVaultTransfer and a `lock` option.
//
// Two layers for the refusals: the honest client refuses a false statement
// (the circuit run natively), and with `vault-prover-raw` the compiled circuit
// cannot prove an honest lock-path assignment with one input or one public
// field changed (the transaction, so the private transaction hash, unchanged).

import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { AssetRegistry } from "@heliuslabs/spr/transaction";
import { generateKeyPairSigner, type TransactionSigner } from "@solana/kit";
import { decode as cborDecode, encode as cborEncode } from "cborg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  B2Error,
  B2Keys,
  B2Wallet,
  DEFAULT_VAULT_ARTIFACTS,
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
  openReveal,
  prepareVaultTransfer,
  prepareVaultUnshield,
  readTreasuryOwner,
  sendPreparedVault,
  unshieldFee,
  vaultAuthority,
  vaultClaim,
  type B2Connection,
  type FoundVaultUtxo,
  type PreparedVaultTransfer,
  type VaultLockSpend,
  type VaultLockTerms,
  type VaultRequest,
  type VaultStatement,
} from "b2-core";
import { airdrop } from "../helpers/chain.ts";

const ROOT = new URL("../..", import.meta.url).pathname;
const RAW_ARTIFACTS = { ...DEFAULT_VAULT_ARTIFACTS, proverBin: join(ROOT, "programs", "vault", "target", "release", "vault-prover-raw") };
const config = DEFAULT_VAULT_CONFIG;
const LOCKED = 10_000_000n;
/** Slots a timed lock opens after its creation. */
const OPENS_AFTER = 30n;
const FAR = 1n << 40n;

let conn: B2Connection;
let sponsor: TransactionSigner;
let alice: B2Wallet;
let aliceKeys: B2Keys;
let bob: B2Keys;
let treasury: Uint8Array;
let bobIndex = 1;

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const fieldOf = (bytes: Uint8Array) => BigInt(`0x${hex(bytes) || "0"}`);
const bytes32 = (value: bigint) => Uint8Array.from(Buffer.from(value.toString(16).padStart(64, "0"), "hex"));

/** A key share, key secret or code below 2^248. */
function scalar(): Uint8Array {
  const bytes = new Uint8Array(randomBytes(32));
  bytes[0] = 0;
  return bytes;
}

async function currentSlot(): Promise<bigint> {
  return BigInt(await conn.client.solanaRpc.getSlot({ commitment: "confirmed" }).send());
}

async function waitForSlot(slot: bigint): Promise<void> {
  while ((await currentSlot()) < slot) await new Promise((resolve) => setTimeout(resolve, 400));
}

async function poseidon(...inputs: Uint8Array[]): Promise<Uint8Array> {
  return new Uint8Array(((await callVaultHelper(DEFAULT_VAULT_ARTIFACTS, "poseidon", { inputs })) as { hash: Uint8Array }).hash);
}

interface Lock {
  readonly claimantShare: Uint8Array;
  readonly claimantKey: Uint8Array;
  readonly refunderShare: Uint8Array;
  readonly refunderKey: Uint8Array;
  readonly code: Uint8Array;
  readonly terms: VaultLockTerms;
  readonly claim: Uint8Array;
}

async function newLock(options: Readonly<{ refundSlot?: bigint; lateClaimSlot?: bigint; feeBps?: number; refundOwner?: Uint8Array }> = {}): Promise<Lock> {
  const [claimantShare, claimantKey, refunderShare, refunderKey, code] = [scalar(), scalar(), scalar(), scalar(), scalar()];
  const terms: VaultLockTerms = {
    claimantShare: await lockPoint(config, claimantShare),
    claimantKey: await lockPoint(config, claimantKey),
    refunderShare: await lockPoint(config, refunderShare),
    refunderKey: await lockPoint(config, refunderKey),
    codeHash: await poseidon(code),
    refundSlot: options.refundSlot ?? FAR,
    lateClaimSlot: options.lateClaimSlot ?? 0n,
    refundOwner: options.refundOwner ?? (await bobRequest()).request.claim,
    feeBps: options.feeBps ?? 0,
  };
  return { claimantShare, claimantKey, refunderShare, refunderKey, code, terms, claim: await lockHash(config, terms) };
}

/** A fresh vault request of Bob's: its claim, and its index's viewing key. */
async function bobRequest(): Promise<{ index: number; request: VaultRequest }> {
  const index = bobIndex++;
  const secret = bob.vaultSecret(index);
  try {
    return { index, request: { version: 2, claim: await vaultClaim(config, secret), viewingPublicKey: bob.receiveKeypair(index).viewingPublicKey() } };
  } finally {
    secret.fill(0);
  }
}

/** Alice locks `amount` with an ordinary transfer to a request whose claim is the lock hash; Bob finds the note. */
async function fund(lock: Lock, amount = LOCKED): Promise<FoundVaultUtxo> {
  const index = bobIndex++;
  const keypair = bob.receiveKeypair(index);
  const sent = await alice.send({ to: encodeVaultRequest({ claim: lock.claim, viewingPublicKey: keypair.viewingPublicKey() }), asset: "SOL", amount });
  expect(sent.built.vaultCircuit).toBe("vault_universal");
  const [note] = await findVaultUtxos({ conn, config, candidates: [{ index, keypair, claim: lock.claim }] });
  expect(note?.amount).toBe(amount);
  return note!;
}

interface SpendOptions {
  readonly share?: Uint8Array;
  readonly code?: Uint8Array | null;
  readonly payment?: Readonly<{ claim?: Uint8Array; amount: bigint }>;
  readonly change?: Readonly<{ claim: Uint8Array; amount: bigint }>;
  readonly slotBound?: bigint;
}

function lockSpend(path: VaultLockSpend["path"], lock: Lock, options: SpendOptions): VaultLockSpend {
  const share = options.share ?? (path === "refund" ? lock.refunderShare : lock.claimantShare);
  const code = options.code === undefined ? (path === "claim" ? lock.code : undefined) : (options.code ?? undefined);
  return { path, terms: lock.terms, share, ...(code ? { code } : {}) };
}

/** Bob spends a lock note by `path`: by default everything to his own fresh request, no change. */
async function spend(path: VaultLockSpend["path"], lock: Lock, note: FoundVaultUtxo, options: SpendOptions = {}): Promise<PreparedVaultTransfer> {
  const { index, request } = await bobRequest();
  const payment = options.payment ?? { amount: note.amount };
  const change = options.change ?? { claim: (await bobRequest()).request.claim, amount: note.amount - payment.amount };
  return prepareVaultTransfer({
    conn,
    config,
    sponsor,
    sender: bob.receiveKeypair(index),
    inputs: [{ utxo: note, secret: new Uint8Array(32) }],
    request: payment.claim ? { ...request, claim: payment.claim } : request,
    paymentAmount: payment.amount,
    change,
    forbidden: [],
    lock: lockSpend(path, lock, options),
    ...(options.slotBound !== undefined ? { slotBound: options.slotBound } : {}),
  });
}

/** The same spend's honest statement, for the compiled-circuit checks. */
async function statement(path: VaultLockSpend["path"], lock: Lock, note: FoundVaultUtxo, options: SpendOptions = {}): Promise<VaultStatement> {
  const { index, request } = await bobRequest();
  const payment = options.payment ?? { amount: note.amount };
  return buildVaultStatement({
    kind: "transfer",
    conn,
    config,
    sponsor,
    sender: bob.receiveKeypair(index),
    assets: new AssetRegistry(),
    inputs: [{ utxo: note, secret: new Uint8Array(32) }],
    request: payment.claim ? { ...request, claim: payment.claim } : request,
    paymentAmount: payment.amount,
    change: options.change ?? { claim: (await bobRequest()).request.claim, amount: note.amount - payment.amount },
    lock: lockSpend(path, lock, options),
    ...(options.slotBound !== undefined ? { slotBound: options.slotBound } : {}),
  });
}

/** A refusal before anything is sent: the client, running the circuit, finds no witness. */
async function refusedByCircuit(attempt: Promise<unknown>): Promise<void> {
  const error = await attempt.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error, "the attempt must be refused").toBeInstanceOf(B2Error);
  expect((error as B2Error).code).toBe("PROGRAM_REQUIREMENT_FAILED");
}

/** A refusal on chain, with the program error (or the pool's) the logs name. */
async function refusedOnChain(prepared: PreparedVaultTransfer): Promise<string> {
  const error = await sendPreparedVault(conn, prepared).then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error, "the transaction must fail").toBeInstanceOf(B2Error);
  expect((error as B2Error).details?.["included"]).toBe(true);
  const logs = ((error as B2Error).details?.["logs"] as string[] | undefined) ?? [];
  return logs.find((line) => / failed: /.test(line)) ?? (error as B2Error).message;
}

interface RawProve {
  readonly proved: boolean;
  readonly verifies?: boolean | null;
  readonly failure?: string | null;
}

async function rawPublicHash(fields: readonly Uint8Array[], privateTxHash: Uint8Array): Promise<Uint8Array> {
  const response = (await callVaultHelper(RAW_ARTIFACTS, "rawPublicHash", { fields, privateTxHash, transfers: [] })) as { publicHash: Uint8Array };
  return new Uint8Array(response.publicHash);
}

/**
 * Proves `honest` with one assignment leaf set to `value`; a public field's
 * new value goes into the public hash too. Returns the raw prove result.
 */
async function proveChanged(honest: VaultStatement, leaf: RegExp, value: bigint, publicField?: number): Promise<RawProve> {
  const inputs = cborDecode(new Uint8Array(honest.program.proofInputs)) as Record<string, string>;
  const names = Object.keys(inputs).filter((name) => leaf.test(name));
  expect(names, `exactly one leaf matches ${leaf}`).toHaveLength(1);
  inputs[names[0]!] = value.toString();
  const fields = honest.publicFields.map((field, at) => (at === publicField ? bytes32(value) : field));
  const publicHash = await rawPublicHash(fields, honest.spp.privateTxHash());
  return (await callVaultHelper(RAW_ARTIFACTS, "rawProve", { circuit: honest.circuit, proofInputs: cborEncode(inputs), publicHash })) as RawProve;
}

async function proveHonest(honest: VaultStatement): Promise<RawProve> {
  const publicHash = await rawPublicHash(honest.publicFields, honest.spp.privateTxHash());
  expect(hex(publicHash)).toBe(hex(new Uint8Array(honest.program.publicHash)));
  return (await callVaultHelper(RAW_ARTIFACTS, "rawProve", { circuit: honest.circuit, proofInputs: new Uint8Array(honest.program.proofInputs), publicHash })) as RawProve;
}

/** Public field positions of vault_universal (section 3 of docs/notes/skas-s1.md). */
const FIELD = { revealC: 7, slotBound: 8, treasuryOwner: 9 } as const;

function leafValue(honest: VaultStatement, leaf: RegExp): bigint {
  const inputs = cborDecode(new Uint8Array(honest.program.proofInputs)) as Record<string, string>;
  return BigInt(Object.entries(inputs).find(([name]) => leaf.test(name))![1]);
}

/** Bob's view of a reveal: R must be a subgroup point; with the key's secret, c unmasks to the share. */
async function unmask(prepared: PreparedVaultTransfer, keySecret: Uint8Array): Promise<Uint8Array> {
  const opened = await openReveal(config, prepared.universal!.reveal, keySecret);
  expect(opened.valid).toBe(true);
  return opened.share!;
}

const evidence: Record<string, unknown> = {};

beforeAll(async () => {
  conn = await connect();
  const signer = await generateKeyPairSigner();
  await airdrop(conn, signer.address, 100_000_000_000n);
  sponsor = signer;
  const funder = await generateKeyPairSigner();
  await airdrop(conn, funder.address, 100_000_000_000n);
  const mnemonic = generateMnemonic();
  aliceKeys = await B2Keys.fromMnemonic(mnemonic);
  bob = await B2Keys.fromMnemonic(generateMnemonic());
  alice = await B2Wallet.open({ mnemonic, connection: conn, sponsor, store: new MemoryStateStore(), vault: config });
  for (let shield = 0; shield < 3; shield++) await alice.shield({ from: funder, asset: "SOL", amount: 400_000_000n });
  treasury = await readTreasuryOwner(conn, config);
}, 600_000);

afterAll(() => {
  alice?.destroy();
  aliceKeys?.destroy();
  bob?.destroy();
  process.stdout.write(`[s1] ${JSON.stringify(evidence, (_, value) => (typeof value === "bigint" ? value.toString() : value))}\n`);
});

describe("S1: vault_universal and lock notes", () => {
  let entry: { lock: Lock; claimed: PreparedVaultTransfer };

  it("T1 an entry CLAIM with s_c and w succeeds, and its reveal unmasks to s_c for P_c's secret (T7: no fee output)", async () => {
    const lock = await newLock();
    const note = await fund(lock);
    const claimed = await spend("claim", lock, note);
    const sent = await sendPreparedVault(conn, claimed);
    const share = await unmask(claimed, lock.claimantKey);
    expect(hex(share)).toBe(hex(lock.claimantShare));
    expect(hex(await lockPoint(config, share))).toBe(hex(lock.terms.claimantShare));
    // T7: fee_bps = 0, so the whole value goes to Bob's request and the change is zero.
    expect(claimed.payment.amount).toBe(LOCKED);
    expect(claimed.created[1]!.amount).toBe(0n);
    entry = { lock, claimed };
    evidence["T1"] = { signature: sent.signature, revealedShareMatches: true };
  });

  it("T2 a CLAIM with a wrong w or a wrong s_c fails; the compiled circuit proves neither", async () => {
    const lock = await newLock();
    const note = await fund(lock);
    await refusedByCircuit(spend("claim", lock, note, { code: scalar() }));
    await refusedByCircuit(spend("claim", lock, note, { share: scalar() }));
    await refusedByCircuit(spend("claim", lock, note, { share: lock.refunderShare }));
    const honest = await statement("claim", lock, note);
    expect(honest.circuit).toBe("vault_universal");
    const sane = await proveHonest(honest);
    expect(sane).toMatchObject({ proved: true, verifies: true });
    // Control: the same re-encoding with the leaf unchanged still proves.
    expect(await proveChanged(honest, /(^|\.)code$/, leafValue(honest, /(^|\.)code$/))).toMatchObject({ proved: true, verifies: true });
    const raw = {
      wrongCode: await proveChanged(honest, /(^|\.)code$/, fieldOf(scalar())),
      wrongShare: await proveChanged(honest, /(^|\.)share$/, fieldOf(scalar())),
      wrongRevealC: await proveChanged(honest, /(^|\.)reveal_c$/, leafValue(honest, /(^|\.)reveal_c$/) + 1n, FIELD.revealC),
      // T8, compiled: the same lock note through the TRANSFER path.
      transferPath: await proveChanged(honest, /(^|\.)path$/, 0n),
    };
    for (const [name, result] of Object.entries(raw)) expect(result.proved, name).toBe(false);
    evidence["T2"] = { honest: sane, raw: Object.fromEntries(Object.entries(raw).map(([name, result]) => [name, { proved: result.proved, failure: result.failure?.split("\n")[0]?.slice(0, 160) }])) };
  });

  it("T3 a REFUND before T1 fails; at T1 it succeeds and unmasks to s_r; an owner other than O_r fails", async () => {
    const lock = await newLock({ refundSlot: (await currentSlot()) + OPENS_AFTER, feeBps: 25 });
    const note = await fund(lock);
    const toOwner = { payment: { claim: lock.terms.refundOwner, amount: note.amount } };
    await refusedByCircuit(spend("refund", lock, note, { ...toOwner, slotBound: lock.terms.refundSlot - 1n }));
    await waitForSlot(lock.terms.refundSlot);
    await refusedByCircuit(spend("refund", lock, note));
    await refusedByCircuit(spend("refund", lock, note, { payment: { claim: lock.terms.refundOwner, amount: note.amount - 1n } }));
    const honest = await statement("refund", lock, note, toOwner);
    const early = await proveChanged(honest, /(^|\.)slot_bound$/, lock.terms.refundSlot - 1n, FIELD.slotBound);
    expect(early.proved).toBe(false);
    const refunded = await spend("refund", lock, note, toOwner);
    const sent = await sendPreparedVault(conn, refunded);
    expect(hex(await unmask(refunded, lock.refunderKey))).toBe(hex(lock.refunderShare));
    expect(refunded.created[1]!.amount, "no fee on a refund").toBe(0n);
    evidence["T3"] = { signature: sent.signature, compiledEarlyRefund: early.proved };
  });

  it("T4 a LATE CLAIM fails before T2 and succeeds without w after it; with T2 = 0 it never does", async () => {
    const lock = await newLock({ lateClaimSlot: (await currentSlot()) + OPENS_AFTER });
    const note = await fund(lock);
    await refusedByCircuit(spend("lateClaim", lock, note, { slotBound: lock.terms.lateClaimSlot - 1n }));
    await waitForSlot(lock.terms.lateClaimSlot);
    const honest = await statement("lateClaim", lock, note);
    const early = await proveChanged(honest, /(^|\.)slot_bound$/, lock.terms.lateClaimSlot - 1n, FIELD.slotBound);
    expect(early.proved).toBe(false);
    const late = await spend("lateClaim", lock, note);
    const sent = await sendPreparedVault(conn, late);
    expect(hex(await unmask(late, lock.claimantKey))).toBe(hex(lock.claimantShare));

    const never = await newLock({ lateClaimSlot: 0n });
    const neverNote = await fund(never);
    await refusedByCircuit(spend("lateClaim", never, neverNote));
    evidence["T4"] = { signature: sent.signature, compiledEarlyLateClaim: early.proved };
  });

  it("T5 a lock note has one nullifier on every path: after a CLAIM a REFUND fails, and after a REFUND a CLAIM fails", async () => {
    const results: string[] = [];
    for (const first of ["claim", "refund"] as const) {
      const lock = await newLock({ refundSlot: await currentSlot() });
      const note = await fund(lock);
      const toOwner = { payment: { claim: lock.terms.refundOwner, amount: note.amount } };
      const claimed = await spend("claim", lock, note);
      const refunded = await spend("refund", lock, note, toOwner);
      // Both parties know the note's opening, so both compute its nullifier off chain and watch for it.
      expect(hex(claimed.built.nullifiers[0]!)).toBe(hex(note.nullifier));
      expect(hex(refunded.built.nullifiers[0]!)).toBe(hex(note.nullifier));
      const [winner, loser] = first === "claim" ? [claimed, refunded] : [refunded, claimed];
      await sendPreparedVault(conn, winner);
      results.push(`${first} first: ${await refusedOnChain(loser)}`);
    }
    evidence["T5"] = results;
  });

  it("T6 an exit CLAIM (fee_bps = 25) needs a treasury output of at least 0.25%", async () => {
    const lock = await newLock({ feeBps: 25 });
    const note = await fund(lock);
    const fee = (note.amount * 25n + 9_999n) / 10_000n;
    const bobOwn = (await bobRequest()).request.claim;
    await refusedByCircuit(spend("claim", lock, note));
    await refusedByCircuit(spend("claim", lock, note, { payment: { amount: note.amount - fee }, change: { claim: bobOwn, amount: fee } }));
    await refusedByCircuit(spend("claim", lock, note, { payment: { amount: note.amount - fee + 1n }, change: { claim: treasury, amount: fee - 1n } }));
    const fair = { payment: { amount: note.amount - fee }, change: { claim: treasury, amount: fee } };
    const honest = await statement("claim", lock, note, fair);
    const otherOwner = await proveChanged(honest, /(^|\.)treasury_owner$/, fieldOf(bobOwn), FIELD.treasuryOwner);
    expect(otherOwner.proved).toBe(false);
    const claimed = await spend("claim", lock, note, fair);
    const sent = await sendPreparedVault(conn, claimed);
    expect(claimed.created[1]!.amount).toBe(fee);
    evidence["T6"] = { signature: sent.signature, fee, compiledOtherOwner: otherOwner.proved };
  });

  it("T8 a lock note cannot be spent by the TRANSFER path", async () => {
    const lock = await newLock();
    const note = await fund(lock);
    for (const secret of [new Uint8Array(32), lock.claimantShare, lock.code]) {
      const { index, request } = await bobRequest();
      await refusedByCircuit(
        prepareVaultTransfer({ conn, config, sponsor, sender: bob.receiveKeypair(index), inputs: [{ utxo: note, secret }], request, paymentAmount: note.amount, change: { claim: request.claim, amount: 0n }, forbidden: [] }),
      );
    }
  });

  it("T9 the program rejects a slot bound after Clock.slot", async () => {
    const { index, request } = await bobRequest();
    const [coin] = (await alice.vaultUtxos()).filter((utxo) => !utxo.spent && utxo.amount >= LOCKED);
    const secret = coin!.source === "address" ? aliceKeys.addressSecret() : aliceKeys.vaultSecret(coin!.index);
    const ahead = (await currentSlot()) + 100_000n;
    const prepared = await prepareVaultTransfer({ conn, config, sponsor, sender: bob.receiveKeypair(index), inputs: [{ utxo: coin!, secret }], request, paymentAmount: 1_000n, change: { claim: request.claim, amount: coin!.amount - 1_000n }, forbidden: [], slotBound: ahead });
    const failure = await refusedOnChain(prepared);
    expect(failure).toMatch(/custom program error: 0x2337/);
    evidence["T9"] = failure;
  });

  it("T10 TRANSFER and every lock path have the same instruction length, account list and public inputs; a TRANSFER's R is a subgroup point", async () => {
    const coins = (await alice.vaultUtxos()).filter((utxo) => !utxo.spent && utxo.amount >= LOCKED);
    const transfers: PreparedVaultTransfer[] = [];
    for (const coin of coins.slice(0, 3)) {
      const { index, request } = await bobRequest();
      const secret = coin.source === "address" ? aliceKeys.addressSecret() : aliceKeys.vaultSecret(coin.index);
      transfers.push(await prepareVaultTransfer({ conn, config, sponsor, sender: aliceKeys.receiveKeypair(900 + index), inputs: [{ utxo: coin, secret }], request, paymentAmount: 1_000n, change: { claim: request.claim, amount: coin.amount - 1_000n }, forbidden: [] }));
    }
    for (const transfer of transfers) expect((await openReveal(config, transfer.universal!.reveal)).valid).toBe(true);
    await sendPreparedVault(conn, transfers[0]!);

    const lock = await newLock({ refundSlot: await currentSlot(), lateClaimSlot: await currentSlot(), feeBps: 25 });
    const note = await fund(lock);
    const fee = (note.amount * 25n + 9_999n) / 10_000n;
    const fair = { payment: { amount: note.amount - fee }, change: { claim: treasury, amount: fee } };
    const paths = [
      transfers[1]!,
      await spend("claim", lock, note, fair),
      await spend("lateClaim", lock, note, fair),
      await spend("refund", lock, note, { payment: { claim: lock.terms.refundOwner, amount: note.amount } }),
    ];
    const shape = (prepared: PreparedVaultTransfer) => ({
      circuit: prepared.built.vaultCircuit,
      pool: prepared.built.circuit,
      dataLength: prepared.built.instructionDataLength,
      accounts: prepared.built.accounts.map((account) => `${account.signer ? "s" : "-"}${account.writable ? "w" : "-"}`),
      inputs: prepared.built.nullifiers.length,
      outputs: prepared.built.outputOwnerTags.length,
      messageSize: prepared.built.messageSize,
    });
    const shapes = paths.map(shape);
    for (const other of shapes.slice(1)) expect(other).toEqual(shapes[0]);
    // The same accounts but the nullifier PDAs (which follow the input tree).
    const fixed = (prepared: PreparedVaultTransfer) => prepared.built.accounts.map((account, at) => (at >= 7 && at < 9 ? "nullifier" : account.address));
    for (const other of paths.slice(1)) expect(fixed(other)).toEqual(fixed(paths[0]!));
    const statements = [await statement("claim", lock, note, fair), await statement("refund", lock, note, { payment: { claim: lock.terms.refundOwner, amount: note.amount } })];
    for (const entry of statements) expect(entry.publicFields).toHaveLength(10);
    evidence["T10"] = { shape: shapes[0], subgroupReveals: transfers.length };
  });

  it("T11 an unshield pays at least 0.25% to TREASURY_OWNER; less fails", async () => {
    const coin = (await alice.vaultUtxos()).find((utxo) => !utxo.spent && utxo.amount >= 100_000_000n)!;
    const secret = coin.source === "address" ? aliceKeys.addressSecret() : aliceKeys.vaultSecret(coin.index);
    const payout = 50_000_000n;
    const fee = unshieldFee(config, payout);
    expect(fee).toBe(125_000n);
    const recipient = (await generateKeyPairSigner()).address;
    const { index } = await bobRequest();
    const sender = bob.receiveKeypair(index);
    const changeClaim = (await bobRequest()).request.claim;
    // SOL's info is built in: no registry read.
    const asset = await checkMint(conn, undefined as never, SOL);
    const prepared = await prepareVaultUnshield({ conn, config, sponsor, sender, assets: new AssetRegistry(), asset, utxo: coin, secret, payoutAmount: payout, change: { claim: changeClaim, amount: coin.amount - payout - fee }, to: recipient, forbidden: [] });
    expect(prepared.fee).toBe(fee);
    expect(prepared.created[0]!.amount).toBe(fee);
    await sendPreparedVault(conn, prepared);
    expect(await conn.client.getBalance(recipient)).toBe(payout);
    // The fee output is the treasury's: it decrypts with the sender's key and opens with TREASURY_OWNER.
    const [found] = await findVaultUtxos({ conn, config, candidates: [{ index, keypair: sender, claim: treasury }] });
    expect(found?.amount).toBe(fee);

    const other = (await alice.vaultUtxos()).find((utxo) => !utxo.spent && utxo.amount >= 100_000_000n)!;
    const otherSecret = other.source === "address" ? aliceKeys.addressSecret() : aliceKeys.vaultSecret(other.index);
    const { index: at } = await bobRequest();
    const owner = await vaultAuthority(config.programId);
    const less = callVaultHelper(DEFAULT_VAULT_ARTIFACTS, "unshield", {
      sender: owner.address(bob.receiveKeypair(at).viewingPublicKey()).toBytes(),
      payer: sponsor.address,
      blindingSeed: new Uint8Array(32).fill(3),
      outputTreeId: conn.client.treeId,
      vault: { utxo: other.walletUtxo, claim: other.claim, secret: otherSecret },
      recipient: new Uint8Array(32).fill(9),
      payoutAmount: payout,
      changeAmount: other.amount - payout - (fee - 1n),
      changeClaim,
      feeAmount: fee - 1n,
      treasuryOwner: treasury,
    });
    const error = await less.then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect((error as B2Error).code).toBe("PROGRAM_REQUIREMENT_FAILED");
    evidence["T11"] = { payout, fee, feeOutputFound: true };
  });

  it("a one-note TRANSFER pads slot B with an SPR dummy, which cannot carry value", async () => {
    const coin = (await alice.vaultUtxos()).find((utxo) => !utxo.spent && utxo.amount >= LOCKED)!;
    const secret = coin.source === "address" ? aliceKeys.addressSecret() : aliceKeys.vaultSecret(coin.index);
    const { index, request } = await bobRequest();
    const honest = await buildVaultStatement({
      kind: "transfer",
      conn,
      config,
      sponsor,
      sender: bob.receiveKeypair(index),
      assets: new AssetRegistry(),
      inputs: [{ utxo: coin, secret }],
      request,
      paymentAmount: 1_000n,
      change: { claim: request.claim, amount: coin.amount - 1_000n },
    });
    expect(honest.spp.inputUtxos).toHaveLength(2);
    expect(await proveHonest(honest)).toMatchObject({ proved: true, verifies: true });
    expect(await proveChanged(honest, /input_b\.amount$/, 0n)).toMatchObject({ proved: true, verifies: true });
    const minted = await proveChanged(honest, /input_b\.amount$/, 1_000_000_000n);
    expect(minted.proved).toBe(false);
    evidence["dummy"] = { compiledMint: minted.proved, entryClaim: entry !== undefined };
  });
});
