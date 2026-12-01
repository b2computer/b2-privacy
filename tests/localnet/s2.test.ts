// Milestone S2 on localnet: T6 (a transfer out of a split-key address J,
// signed from the scalar), T8 (the library against real S1 transactions) and
// T10 (three swaps scripted with two in-process parties, no service).
//
// The user and the market maker each hold a share; J = U + M is an ordinary
// Solana address. A lock note forces one share's reveal, encrypted to the
// other party, so whoever gets the reveal can sign for J.

import { generateKeyPairSigner, AccountRole, address, appendTransactionMessageInstructions, compileTransaction, createNoopSigner, createTransactionMessage, getBase58Encoder, getBase64EncodedWireTransaction, getSignatureFromTransaction, lamports, pipe, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash, type Address, type Instruction, type TransactionSigner } from "@solana/kit";
import { SOL_MINT } from "@heliuslabs/spr";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  B2Keys,
  B2Wallet,
  DEFAULT_VAULT_CONFIG,
  MemoryStateStore,
  SOL,
  connect,
  decodeVaultInstruction,
  findVaultUtxos,
  generateMnemonic,
  prepareVaultTransfer,
  readTreasuryOwner,
  sendPreparedVault,
  vaultAuthority,
  vaultClaim,
  type B2Connection,
  type FoundVaultUtxo,
  type PreparedVaultTransfer,
  type VaultLockSpend,
  type VaultLockTerms,
  type VaultRequest,
} from "b2-core";
import * as sc from "b2-settlement-crypto";
import { sendInstructions } from "../helpers/chain.ts";

const config = DEFAULT_VAULT_CONFIG;
const SYSTEM_PROGRAM = address("11111111111111111111111111111111");
const PRIVATE = 50_000_000n;
const PUBLIC = 40_000_000n;
const FEE = 5_000n;

let conn: B2Connection;
let sponsor: TransactionSigner;
const evidence: Record<string, unknown> = {};

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

function transferInstruction(from: TransactionSigner | Address, to: Address, amount: bigint): Instruction {
  const data = new Uint8Array(12);
  const view = new DataView(data.buffer);
  view.setUint32(0, 2, true);
  view.setBigUint64(4, amount, true);
  const fromMeta = typeof from === "string" ? { address: from, role: AccountRole.WRITABLE_SIGNER } : { address: from.address, role: AccountRole.WRITABLE_SIGNER, signer: from };
  return { programAddress: SYSTEM_PROGRAM, accounts: [fromMeta, { address: to, role: AccountRole.WRITABLE }], data } as Instruction;
}

async function balance(of: Address): Promise<bigint> {
  return conn.client.getBalance(of);
}

async function currentSlot(): Promise<bigint> {
  return BigInt(await conn.client.solanaRpc.getSlot({ commitment: "confirmed" }).send());
}

async function waitForSlot(slot: bigint): Promise<void> {
  while ((await currentSlot()) < slot) await new Promise((resolve) => setTimeout(resolve, 400));
}

async function airdrop(to: Address, amount: bigint): Promise<void> {
  await conn.client.confirmTransaction(await conn.client.solanaRpc.requestAirdrop(to, lamports(amount)).send());
}

/** Everything J holds, to `to`, in a transaction signed only by the combined scalar (signTransactionAsJ). */
async function sweep(x: bigint, j: Address, to: Address): Promise<bigint> {
  const amount = (await balance(j)) - FEE;
  const { value: lifetime } = await conn.client.solanaRpc.getLatestBlockhash().send();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (draft) => setTransactionMessageFeePayerSigner(createNoopSigner(j), draft),
    (draft) => setTransactionMessageLifetimeUsingBlockhash(lifetime, draft),
    (draft) => appendTransactionMessageInstructions([transferInstruction(j, to, amount)], draft),
  );
  const signed = sc.signTransactionAsJ(compileTransaction(message), x);
  await conn.client.solanaRpc.sendTransaction(getBase64EncodedWireTransaction(signed), { encoding: "base64" }).send();
  await conn.client.confirmTransaction(getSignatureFromTransaction(signed));
  return amount;
}

/** One party: a wallet with shielded notes, its keys, and its BabyJubjub reveal key. */
interface Party {
  readonly name: string;
  readonly wallet: B2Wallet;
  readonly keys: B2Keys;
  readonly funder: TransactionSigner;
  readonly rho: bigint;
  index: number;
}

async function party(name: string): Promise<Party> {
  const mnemonic = generateMnemonic();
  const funder = await generateKeyPairSigner();
  await airdrop(funder.address, 20_000_000_000n);
  const wallet = await B2Wallet.open({ mnemonic, connection: conn, sponsor, store: new MemoryStateStore(), vault: config });
  return { name, wallet, keys: await B2Keys.fromMnemonic(mnemonic), funder, rho: sc.randomShare(), index: 1 };
}

async function request(of: Party): Promise<{ index: number; request: VaultRequest }> {
  const index = of.index++;
  const secret = of.keys.vaultSecret(index);
  try {
    return { index, request: { version: 2, claim: await vaultClaim(config, secret), viewingPublicKey: of.keys.receiveKeypair(index).viewingPublicKey() } };
  } finally {
    secret.fill(0);
  }
}

/** The wire form S1's client takes for a lock's terms. */
function wire(terms: sc.LockTerms): VaultLockTerms {
  return {
    claimantShare: sc.bjToBytes64(terms.claimantShare),
    claimantKey: sc.bjToBytes64(terms.claimantKey),
    refunderShare: sc.bjToBytes64(terms.refunderShare),
    refunderKey: sc.bjToBytes64(terms.refunderKey),
    codeHash: sc.toBytes32(terms.codeHash),
    refundSlot: terms.refundSlot,
    lateClaimSlot: terms.lateClaimSlot,
    refundOwner: sc.toBytes32(terms.refundOwner),
    feeBps: terms.feeBps,
  };
}

/** A share each, exchanged with their DLEQ proofs and checked; J = U + M. */
function session(id: string): { u: bigint; m: bigint; user: ReturnType<typeof sc.sharePublic>; maker: ReturnType<typeof sc.sharePublic>; j: Address } {
  const u = sc.deriveShare(sc.toBytes32(BigInt(`0x${hex(new TextEncoder().encode(id))}`)), 0);
  const m = sc.randomShare();
  const [user, maker] = [sc.sharePublic(u), sc.sharePublic(m)];
  const userProof = sc.proveDleq(u, id);
  const makerProof = sc.proveDleq(m, id);
  // Each side accepts the other's share only with a valid proof for this session.
  sc.acceptShare(user.ed, sc.packPoint(user.bj), userProof, id);
  sc.acceptShare(maker.ed, sc.packPoint(maker.bj), makerProof, id);
  expect(() => sc.acceptShare(maker.ed, sc.packPoint(maker.bj), makerProof, `${id}-other`)).toThrow();
  return { u, m, user, maker, j: sc.splitKeyAddress(user.ed, maker.ed).address };
}

/** `creator` locks `amount` of its private SOL in a lock note the claimant can find; returns the note and the creator's view of it. */
async function lock(creator: Party, terms: sc.LockTerms, claimant: Party, amount: bigint): Promise<{ note: FoundVaultUtxo; claim: Uint8Array; created: PreparedVaultTransfer }> {
  const claim = sc.lockOwner(terms);
  const coin = (await creator.wallet.vaultUtxos()).find((utxo) => !utxo.spent && utxo.amount >= amount)!;
  const secret = coin.source === "address" ? creator.keys.addressSecret() : creator.keys.vaultSecret(coin.index);
  const at = claimant.index++;
  const own = await request(creator);
  const created = await prepareVaultTransfer({
    conn,
    config,
    sponsor,
    sender: creator.keys.receiveKeypair(own.index),
    inputs: [{ utxo: coin, secret }],
    request: { version: 2, claim, viewingPublicKey: claimant.keys.receiveKeypair(at).viewingPublicKey() },
    paymentAmount: amount,
    change: { claim: own.request.claim, amount: coin.amount - amount },
    forbidden: [],
  });
  await sendPreparedVault(conn, created);
  const [note] = await findVaultUtxos({ conn, config, candidates: [{ index: at, keypair: claimant.keys.receiveKeypair(at), claim }] });
  expect(note?.amount).toBe(amount);
  return { note: note!, claim, created };
}

/** `spender` spends the lock note by `path`, everything (less a fee output) to its own request. */
async function spend(spender: Party, path: VaultLockSpend["path"], terms: sc.LockTerms, note: FoundVaultUtxo, share: bigint, extra: Readonly<{ code?: bigint; payTo?: Uint8Array; fee?: Uint8Array }> = {}): Promise<PreparedVaultTransfer> {
  const own = await request(spender);
  const fee = extra.fee ? (note.amount * BigInt(terms.feeBps) + 9_999n) / 10_000n : 0n;
  const prepared = await prepareVaultTransfer({
    conn,
    config,
    sponsor,
    sender: spender.keys.receiveKeypair(own.index),
    inputs: [{ utxo: note, secret: new Uint8Array(32) }],
    request: extra.payTo ? { ...own.request, claim: extra.payTo } : own.request,
    paymentAmount: note.amount - fee,
    change: { claim: extra.fee ?? own.request.claim, amount: fee },
    forbidden: [],
    lock: { path, terms: wire(terms), share: sc.toBytes32(share), ...(extra.code !== undefined ? { code: sc.toBytes32(extra.code) } : {}) },
  });
  await sendPreparedVault(conn, prepared);
  return prepared;
}

/** The reveal as the landed transaction carries it, read back from the chain. */
async function publishedReveal(prepared: PreparedVaultTransfer): Promise<Uint8Array> {
  const signature = prepared.built.signature!;
  const tx = await conn.client.solanaRpc.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 1 as never, encoding: "json" }).send();
  const message = tx!.transaction.message as unknown as { accountKeys: string[]; instructions: { programIdIndex: number; data: string }[] };
  const vault = message.instructions.find((ix) => message.accountKeys[ix.programIdIndex] === config.programId)!;
  const decoded = decodeVaultInstruction(new Uint8Array(getBase58Encoder().encode(vault.data)), { universal: true });
  return decoded.reveal!.value;
}

/** T8: the library's nullifier for the note's opening is the one the landed transaction published. */
async function checkNullifier(opening: { note: FoundVaultUtxo; claim: Uint8Array; created: PreparedVaultTransfer }, spent: PreparedVaultTransfer): Promise<void> {
  const output = opening.created.created[0]!;
  const nullifier = await sc.lockNullifier({
    claim: opening.claim,
    amount: output.amount,
    asset: SOL_MINT as Address,
    blinding: new Uint8Array(output.blinding),
    treeId: conn.client.treeId,
    vaultOwnerHash: (await vaultAuthority(config.programId)).ownerHash(),
  });
  expect(hex(nullifier)).toBe(hex(spent.built.nullifiers[0]!));
  expect(hex(nullifier)).toBe(hex(opening.note.nullifier));
}

let user: Party;
let maker: Party;

beforeAll(async () => {
  conn = await connect();
  const signer = await generateKeyPairSigner();
  await airdrop(signer.address, 100_000_000_000n);
  sponsor = signer;
  await sc.ready();
  [user, maker] = [await party("user"), await party("maker")];
  for (let shield = 0; shield < 3; shield++) await maker.wallet.shield({ from: maker.funder, asset: SOL, amount: 200_000_000n });
  await user.wallet.shield({ from: user.funder, asset: SOL, amount: 200_000_000n });
}, 600_000);

afterAll(() => {
  for (const each of [user, maker]) {
    each?.wallet.destroy();
    each?.keys.destroy();
  }
  process.stdout.write(`[s2] ${JSON.stringify(evidence, (_, value) => (typeof value === "bigint" ? value.toString() : value))}\n`);
});

describe("S2 on localnet", () => {
  it("T6 a system transfer out of J, signed by the combined scalar, confirms", async () => {
    const { u, m, j } = session("t6");
    await airdrop(j, 1_000_000_000n);
    const x = sc.combineScalars(u, m);
    const to = (await generateKeyPairSigner()).address;
    const sent = await sendInstructions(conn, sc.scalarSigner(x), [transferInstruction(sc.scalarSigner(x), to, 100_000_000n)]);
    expect(await balance(to)).toBe(100_000_000n);
    const swept = await sweep(x, j, to);
    expect(await balance(j)).toBe(0n);
    evidence["T6"] = { signature: sent.signature, swept };
  });

  it("T10 entry, T8 CLAIM: the user claims the maker's lock, the maker decrypts u from the published reveal and sweeps J", async () => {
    const id = "entry-1";
    const s = session(id);
    const code = sc.newAuthCode();
    const terms: sc.LockTerms = {
      claimantShare: s.user.bj,
      claimantKey: sc.revealKey(maker.rho),
      refunderShare: s.maker.bj,
      refunderKey: sc.revealKey(user.rho),
      codeHash: code.codeHash,
      refundSlot: (await currentSlot()) + 100_000n,
      lateClaimSlot: 0n,
      refundOwner: sc.fromBytes32((await request(maker)).request.claim),
      feeBps: 0,
    };
    const locked = await lock(maker, terms, user, PRIVATE);
    // The user funds J publicly; the maker sees it and hands over w.
    await sendInstructions(conn, user.funder, [transferInstruction(user.funder, s.j, PUBLIC)]);
    expect(await balance(s.j)).toBe(PUBLIC);
    const claimed = await spend(user, "claim", terms, locked.note, s.u, { code: code.code });
    // T8: the reveal the chain carries opens to u, which signs for J with m.
    const u = sc.decryptReveal(await publishedReveal(claimed), maker.rho, s.user.bj);
    expect(u).toBe(s.u);
    await checkNullifier(locked, claimed);
    const makerPublic = (await generateKeyPairSigner()).address;
    const swept = await sweep(sc.combineScalars(u, s.m), s.j, makerPublic);
    expect(await balance(makerPublic)).toBe(PUBLIC - FEE);
    expect(claimed.payment.amount).toBe(PRIVATE);
    evidence["entry"] = { claim: claimed.built.signature, swept, lockOwnerAccepted: true };
  });

  it("T10 entry refund, T8 REFUND: after T1 the maker refunds, the user decrypts m and sweeps J back to the sender", async () => {
    const id = "entry-refund-1";
    const s = session(id);
    const terms: sc.LockTerms = {
      claimantShare: s.user.bj,
      claimantKey: sc.revealKey(maker.rho),
      refunderShare: s.maker.bj,
      refunderKey: sc.revealKey(user.rho),
      codeHash: sc.newAuthCode().codeHash,
      refundSlot: (await currentSlot()) + 30n,
      lateClaimSlot: 0n,
      refundOwner: sc.fromBytes32((await request(maker)).request.claim),
      feeBps: 0,
    };
    const locked = await lock(maker, terms, user, PRIVATE);
    await sendInstructions(conn, user.funder, [transferInstruction(user.funder, s.j, PUBLIC)]);
    const before = await balance(user.funder.address);
    await waitForSlot(terms.refundSlot);
    const refunded = await spend(maker, "refund", terms, locked.note, s.m, { payTo: sc.toBytes32(terms.refundOwner) });
    const m = sc.decryptReveal(await publishedReveal(refunded), user.rho, s.maker.bj);
    expect(m).toBe(s.m);
    await checkNullifier(locked, refunded);
    const swept = await sweep(sc.combineScalars(s.u, m), s.j, user.funder.address);
    expect(await balance(user.funder.address)).toBe(before + PUBLIC - FEE);
    evidence["entryRefund"] = { refund: refunded.built.signature, swept };
  });

  it("T10 exit: the user's exit lock (fee_bps = 25), the maker funds J' and claims, the user decrypts m and sweeps J'; the treasury gets 0.25%", async () => {
    const id = "exit-1";
    const s = session(id);
    const code = sc.newAuthCode();
    const treasury = await readTreasuryOwner(conn, config);
    const terms: sc.LockTerms = {
      claimantShare: s.maker.bj,
      claimantKey: sc.revealKey(user.rho),
      refunderShare: s.user.bj,
      refunderKey: sc.revealKey(maker.rho),
      codeHash: code.codeHash,
      refundSlot: (await currentSlot()) + 100_000n,
      lateClaimSlot: 0n,
      refundOwner: sc.fromBytes32((await request(user)).request.claim),
      feeBps: 25,
    };
    const locked = await lock(user, terms, maker, PRIVATE);
    await sendInstructions(conn, maker.funder, [transferInstruction(maker.funder, s.j, PUBLIC)]);
    const claimed = await spend(maker, "claim", terms, locked.note, s.m, { code: code.code, fee: treasury });
    const fee = (PRIVATE * 25n + 9_999n) / 10_000n;
    expect(claimed.created[1]!.amount).toBe(fee);
    expect(claimed.payment.amount).toBe(PRIVATE - fee);
    const m = sc.decryptReveal(await publishedReveal(claimed), user.rho, s.maker.bj);
    await checkNullifier(locked, claimed);
    const destination = (await generateKeyPairSigner()).address;
    const swept = await sweep(sc.combineScalars(s.u, m), s.j, destination);
    expect(await balance(destination)).toBe(PUBLIC - FEE);
    evidence["exit"] = { claim: claimed.built.signature, treasuryFee: fee, swept };
  });
});
