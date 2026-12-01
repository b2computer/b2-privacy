// Chain reads and writes both the client and the market maker use: balances,
// plain SOL transfers, sweeps out of a split-key address J (signed only by the
// combined scalar; J pays its own fee), lock notes found through their shared
// single-use viewing key, and the reveal a lock spend published.

import { ViewingKey } from "@heliuslabs/spr/keypair";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  getBase58Encoder,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type Instruction,
  type Signature,
  type TransactionSigner,
} from "@solana/kit";
import {
  decodeVaultInstruction,
  findVaultUtxos,
  prepareVaultTransfer,
  readVaultLimits,
  sendPreparedVault,
  vaultTaggedTransactions,
  type B2Connection,
  type FoundVaultUtxo,
  type PreparedVaultTransfer,
  type TransactionSubmitter,
  type VaultConfig,
  type VaultLockSpend,
  type VaultRequest,
} from "b2-core";
import * as sc from "b2-settlement-crypto";
import { hex, SWEEP_FEE, vaultLockTerms } from "./protocol.ts";

const SYSTEM_PROGRAM = address("11111111111111111111111111111111");
/** The slot length the estimates use. */
export const SLOT_MS = 400;

/** A key that only views: what the scan and a spend's change key need of a keypair. */
export interface Viewer {
  viewingKey(): ViewingKey;
  viewingPublicKey(): ReturnType<ViewingKey["publicKey"]>;
}

/** A keypair that only views: every other key method (encryption, transaction viewing keys) goes to its viewing key, as a ShieldedKeypair's do. */
export function viewer(secret: Uint8Array): Viewer {
  const key = ViewingKey.fromBytes(secret as never);
  const own: Viewer = { viewingKey: () => key, viewingPublicKey: () => key.publicKey() };
  return new Proxy(own, {
    get(target, property) {
      if (property in target) return target[property as keyof Viewer];
      const value = (key as unknown as Record<PropertyKey, unknown>)[property];
      return typeof value === "function" ? value.bind(key) : value;
    },
  });
}

/** A single-use secret from a seed: SHA-256(tag || seed || u32be(index)). */
export function derive(seed: Uint8Array, tag: string, index = 0): Uint8Array {
  const label = new TextEncoder().encode(`b2/settlement-client/v1/${tag}`);
  const out = new Uint8Array(label.length + seed.length + 4);
  out.set(label);
  out.set(seed, label.length);
  new DataView(out.buffer).setUint32(label.length + seed.length, index);
  return sha256(out);
}

/** A field element below 2^248 from a derived secret. */
export function fieldOf(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes);
  out[0] = 0;
  return out;
}

export function transferInstruction(from: TransactionSigner | Address, to: Address, amount: bigint): Instruction {
  const data = new Uint8Array(12);
  const view = new DataView(data.buffer);
  view.setUint32(0, 2, true);
  view.setBigUint64(4, amount, true);
  const fromMeta = typeof from === "string" ? { address: from, role: AccountRole.WRITABLE_SIGNER } : { address: from.address, role: AccountRole.WRITABLE_SIGNER, signer: from };
  return { programAddress: SYSTEM_PROGRAM, accounts: [fromMeta, { address: to, role: AccountRole.WRITABLE }], data } as Instruction;
}

export interface LockSpendRequest {
  readonly sender: Viewer;
  readonly note: FoundVaultUtxo;
  readonly lock: VaultLockSpend;
  readonly request: VaultRequest;
  readonly paymentAmount: bigint;
  /** Change (the B2 fee on a claim) may name the treasury's viewing key so the treasury finds it by a normal restore. */
  readonly change: { readonly claim: Uint8Array; readonly amount: bigint; readonly viewingPublicKey?: Uint8Array };
}

export class Chain {
  constructor(
    readonly conn: B2Connection,
    readonly config: VaultConfig,
  ) {}

  async slot(): Promise<bigint> {
    return BigInt(await this.conn.client.solanaRpc.getSlot({ commitment: "confirmed" }).send());
  }

  async balance(of: Address, commitment: "confirmed" | "finalized" = "confirmed"): Promise<bigint> {
    const { value } = await this.conn.client.solanaRpc.getBalance(of, { commitment }).send();
    return BigInt(value);
  }

  async send(feePayer: TransactionSigner, instructions: readonly Instruction[]): Promise<Signature> {
    const { value: lifetime } = await this.conn.client.solanaRpc.getLatestBlockhash().send();
    const signed = await signTransactionMessageWithSigners(
      pipe(
        createTransactionMessage({ version: 0 }),
        (draft) => setTransactionMessageFeePayerSigner(feePayer, draft),
        (draft) => setTransactionMessageLifetimeUsingBlockhash(lifetime, draft),
        (draft) => appendTransactionMessageInstructions(instructions, draft),
      ),
    );
    await this.conn.client.solanaRpc.sendTransaction(getBase64EncodedWireTransaction(signed), { encoding: "base64" }).send();
    const signature = getSignatureFromTransaction(signed);
    await this.conn.client.confirmTransaction(signature);
    return signature;
  }

  /** A plain SOL transfer, `from` paying the fee. */
  transfer(from: TransactionSigner, to: Address, amount: bigint): Promise<Signature> {
    return this.send(from, [transferInstruction(from, to, amount)]);
  }

  /** Everything J holds, less the fee, to `to`, signed only by the combined scalar x. If `broadcast` is given, it sends and confirms the signed wire instead of this connection's RPC. */
  async sweep(x: bigint, j: Address, to: Address, broadcast?: (wire: string, signature: Signature) => Promise<void>): Promise<{ signature: Signature; amount: bigint } | undefined> {
    const amount = (await this.balance(j)) - SWEEP_FEE;
    if (amount <= 0n) return undefined;
    const { value: lifetime } = await this.conn.client.solanaRpc.getLatestBlockhash().send();
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (draft) => setTransactionMessageFeePayerSigner(createNoopSigner(j), draft),
      (draft) => setTransactionMessageLifetimeUsingBlockhash(lifetime, draft),
      (draft) => appendTransactionMessageInstructions([transferInstruction(j, to, amount)], draft),
    );
    const signed = sc.signTransactionAsJ(compileTransaction(message), x);
    const wire = getBase64EncodedWireTransaction(signed);
    const signature = getSignatureFromTransaction(signed);
    if (broadcast) {
      await broadcast(wire, signature);
    } else {
      await this.conn.client.solanaRpc.sendTransaction(wire, { encoding: "base64" }).send();
      await this.conn.client.confirmTransaction(signature);
    }
    return { signature, amount };
  }

  /** The fee payer of J's first incoming transaction: the address that funded it. */
  async fundingSource(j: Address): Promise<Address | undefined> {
    const signatures = await this.conn.client.solanaRpc.getSignaturesForAddress(j, { commitment: "confirmed" }).send();
    const first = signatures.at(-1);
    if (!first) return undefined;
    const tx = await this.conn.client.solanaRpc.getTransaction(first.signature, { commitment: "confirmed", maxSupportedTransactionVersion: 1 as never, encoding: "json" }).send();
    const keys = (tx?.transaction.message as unknown as { accountKeys: Address[] } | undefined)?.accountKeys;
    return keys?.[0];
  }

  /** The lock note with this claim, encrypted to the lock's shared viewing key, if it is in the tree. */
  async lockNote(viewingSecret: Uint8Array, claim: Uint8Array): Promise<FoundVaultUtxo | undefined> {
    const [note] = await findVaultUtxos({ conn: this.conn, config: this.config, candidates: [{ index: 1, keypair: viewer(viewingSecret) as never, claim }] });
    return note;
  }

  /** A note of the caller's own, paid to (viewing secret, claim). */
  ownNote(viewingSecret: Uint8Array, claim: Uint8Array): Promise<FoundVaultUtxo | undefined> {
    return this.lockNote(viewingSecret, claim);
  }

  /** The transaction that published `nullifier`, if any. */
  async spender(nullifier: Uint8Array): Promise<Signature | undefined> {
    const target = hex(nullifier);
    const tx = (await vaultTaggedTransactions(this.conn, this.config)).find((entry) => entry.nullifiers.some((value) => hex(value) === target));
    return tx?.txSignature as Signature | undefined;
  }

  /** The 64-byte reveal a vault_universal transaction carries. */
  async reveal(signature: Signature): Promise<Uint8Array> {
    const tx = await this.conn.client.solanaRpc.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 1 as never, encoding: "json" }).send();
    const message = tx!.transaction.message as unknown as { accountKeys: string[]; instructions: { programIdIndex: number; data: string }[] };
    const ix = message.instructions.find((entry) => message.accountKeys[entry.programIdIndex] === this.config.programId);
    if (!ix) throw new Error("not a vault transaction");
    const decoded = decodeVaultInstruction(new Uint8Array(getBase58Encoder().encode(ix.data)), { universal: true });
    if (!decoded.reveal) throw new Error("no reveal");
    return decoded.reveal.value;
  }

  /** Spends a lock note by one of its paths; `feePayer` pays: the relay's (submitted through `relay`), or a dedicated key. */
  async spendLock(feePayer: TransactionSigner, spend: LockSpendRequest, relay?: TransactionSubmitter): Promise<PreparedVaultTransfer> {
    const prepared = await prepareVaultTransfer({
      conn: this.conn,
      config: this.config,
      sponsor: feePayer,
      sender: spend.sender as never,
      inputs: [{ utxo: spend.note, secret: new Uint8Array(32) }],
      request: spend.request,
      paymentAmount: spend.paymentAmount,
      change: spend.change,
      forbidden: [],
      lock: spend.lock,
    });
    await sendPreparedVault(this.conn, relay ? { ...prepared, relay } : prepared);
    return prepared;
  }

  /** Pays `amount` from a note of the caller's (secret `secret`) into a new vault note for `request`, the rest as change. */
  async pay(feePayer: TransactionSigner, input: { note: FoundVaultUtxo; secret: Uint8Array; sender: Viewer; request: VaultRequest; amount: bigint; changeClaim: Uint8Array }, relay?: TransactionSubmitter): Promise<PreparedVaultTransfer> {
    const prepared = await prepareVaultTransfer({
      conn: this.conn,
      config: this.config,
      sponsor: feePayer,
      sender: input.sender as never,
      inputs: [{ utxo: input.note, secret: input.secret }],
      request: input.request,
      paymentAmount: input.amount,
      change: { claim: input.changeClaim, amount: input.note.amount - input.amount },
      forbidden: [],
    });
    await sendPreparedVault(this.conn, relay ? { ...prepared, relay } : prepared);
    return prepared;
  }

  /** The newest signature that touched `account`, if any. */
  async lastSignature(account: Address): Promise<Signature | undefined> {
    const [newest] = await this.conn.client.solanaRpc.getSignaturesForAddress(account, { commitment: "confirmed", limit: 1 }).send();
    return newest?.signature;
  }

  /** On-chain pool limits from the vault config account. */
  limits(): Promise<{ readonly maxShieldLamports: bigint; readonly maxTotalLamports: bigint }> {
    return readVaultLimits(this.conn, this.config);
  }
}

export { vaultLockTerms };
