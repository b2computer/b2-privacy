import { SOL_MINT, type WalletUtxo } from "@heliuslabs/spr";
import { X25519PublicKey, type Bytes32 } from "@heliuslabs/spr/keypair";
import { sha256 } from "@noble/hashes/sha2.js";
import { toProgramWalletUtxo } from "@heliuslabs/spr/program";
import { AssetRegistry, EncryptedScheme, decodeConfidential, decodeOutputData, type IndexedShieldedTransaction } from "@heliuslabs/spr/transaction";
import { createNoopSigner, getAddressEncoder, getBase58Encoder, type Address, type Signature, type TransactionSigner } from "@solana/kit";
import type { TransactionSubmitter } from "./relay.js";
import { ShieldedAccount, type OwnedOutput } from "./account.js";
import {
  AssetBook,
  SOL,
  SOL_ASSET_ID,
  assetName,
  checkMint,
  settlementAccount,
  type AssetInfo,
  type AssetName,
} from "./assets.js";
import type { B2Connection } from "./connection.js";
import { B2Error } from "./errors.js";
import { withPublished, type PublishedOpening } from "./vault/published.js";
import { MAIN_WALLET_INDEX, B2Keys } from "./keys.js";
import {
  REQUEST_PREFIX,
  VAULT_REQUEST_VERSION,
  decodeRequest,
  decodeVaultPayee,
  encodeRequest,
  encodeVaultAddress,
  encodeVaultRequest,
  type PaymentRequest,
  type VaultRequest,
} from "./request.js";
import { MemoryStateStore, type StateStore } from "./store.js";
import { MemoryTransactionCache, type TransactionCache } from "./txcache.js";
import { readRawTransactions } from "./rawtx.js";
import { mirrorFor, type MirrorState, type SnapshotImport, type TreeMirror } from "./mirror.js";
import { mirrorSyncClient } from "./localsync.js";
import { decodeVaultInstruction, settlementCounterparty } from "./vault/layout.js";
import { decode as cborDecode, encode as cborEncode } from "cborg";
import { executeTransfer, type BuiltTransfer, type SentTransfer } from "./transfer.js";
import { callVaultHelper, liftU64 } from "./vault/helper.js";
import {
  DEFAULT_VAULT_CONFIG,
  MIRROR_READS,
  VAULT_GAP_LIMIT,
  VAULT_MAX_TRANSFER_INPUTS,
  VAULT_SLOTS,
  adoptVaultOutput,
  createVaultScanCache,
  extractVaultScanInputs,
  isVaultTagged,
  prepareVaultDeposit,
  prepareVaultRelease,
  prepareVaultShield,
  prepareVaultTransfer,
  prepareVaultUnshield,
  unshieldFee,
  usesVaultUniversal,
  scanVault,
  scanVaultOutputs,
  sendPreparedVault,
  vaultAuthority,
  vaultClaim,
  vaultReads,
  vaultTaggedTransactions,
  type DepositorView,
  type FoundVaultUtxo,
  type PayloadForgery,
  type PreparedVaultDeposit,
  type PreparedVaultRelease,
  type PreparedVaultTransfer,
  type VaultBuilt,
  type VaultConfig,
  type VaultOutputRef,
  type VaultScan,
  type VaultScanCache,
} from "./vault/vault.js";

const U64_MAX = (1n << 64n) - 1n;
/** Shapes with at most this many inputs are proved; more notes need a merge first. */
const MAX_INPUTS = 2;
/** How many of the wallet's own one-time keys a payment from the main wallet is checked against. */
const DEFAULT_OWN_REQUEST_WINDOW = 32;
const WALLET_STATE_VERSION = 1;
const SYNC_STATE_VERSION = 1;
const VIEWING_KEY_LENGTH = 33;

interface TaggedSummary {
  readonly slot: bigint;
  readonly eventIndex: number;
  readonly txSignature: Signature;
  readonly nullifiers: readonly Uint8Array[];
}

interface IncrementalWalletState {
  readonly version: typeof SYNC_STATE_VERSION;
  readonly tree: string;
  readonly programId: string;
  readonly cursor: number;
  readonly lastSignature: string | null;
  readonly assetsFingerprint: string;
  readonly scannedThrough: number;
  readonly utxos: readonly FoundVaultUtxo[];
  readonly oneTimeNotes: readonly OneTimeNote[];
  readonly vaultTagged: readonly TaggedSummary[];
}

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const addressEncoder = getAddressEncoder();
const base58Encoder = getBase58Encoder();
const base58Bytes = (text: string): Uint8Array => new Uint8Array(base58Encoder.encode(text));


export interface Payment {
  readonly request: string;
  readonly amount: bigint;
}

export interface B2WalletOptions {
  readonly mnemonic: string;
  readonly connection: B2Connection;
  /** Pays every fee and the transact `payer` role. Required to pay or spend. */
  readonly sponsor?: TransactionSigner;
  readonly store?: StateStore;
  readonly ownRequestWindow?: number;
  readonly vault?: VaultConfig;
  /** Where history keeps the raw vault transactions it fetched; in memory by default. */
  readonly transactionCache?: TransactionCache;
  /**
   * Openings of this wallet's notes published apart from their transactions
   * (`sealOpening`): each replaces the chain's output with its commitment in
   * a full scan. A failed read gives none.
   */
  readonly publishedOpenings?: () => Promise<readonly PublishedOpening[]>;
  /**
   * A slot already confirmed when this wallet was created: nothing in it or
   * before it can be the wallet's, so none of those transactions is read or
   * trial-decrypted. Unset for an imported wallet, which scans everything.
   */
  readonly creationSlot?: bigint;
}

export interface VaultDepositOptions extends PayOptions {
  /** Evidence only: hand a zero amount to the circuit, which must refuse it. */
  readonly allowZeroAmount?: boolean;
}

export interface VaultSent {
  readonly signature: Signature;
  readonly slot: bigint;
  readonly built: VaultBuilt;
}

export interface VaultDepositSent extends VaultSent {
  /** Private to the depositor: what lets it recognize its UTXO's spend later. */
  readonly depositorView: DepositorView;
}

export interface VaultTransferOptions {
  /** The vault UTXOs to spend (one or two); chosen from the wallet's own by default. */
  readonly inputs?: readonly FoundVaultUtxo[];
  /** Fee route; the wallet's sponsor by default. */
  readonly fee?: FeeRoute;
}

export interface PrepareVaultTransferOptions extends VaultTransferOptions {
  /** Evidence only: per-input secrets in place of the derived ones. */
  readonly secrets?: readonly (Uint8Array | undefined)[];
  /** Evidence only: a change amount other than inputs - payment, which the circuit must refuse. */
  readonly changeAmount?: bigint;
  /** Evidence only: hand the same UTXO twice to the circuit, which must refuse it. */
  readonly allowDuplicateInputs?: boolean;
  /** Evidence only: the payment carries this claim in place of the payee's. */
  readonly claimOverride?: Uint8Array;
  /** Evidence only: alter the payment's ciphertext before proving, so it no longer decrypts to its commitment. */
  readonly forgePayload?: boolean | PayloadForgery;
}

export interface PreparedWalletTransfer extends PreparedVaultTransfer {
  readonly change: VaultOutputRef;
}

export interface VaultTransferSent extends VaultSent {
  readonly inputs: readonly FoundVaultUtxo[];
  readonly payment: Readonly<{ amount: bigint; utxoHash: Uint8Array }>;
  readonly change: VaultOutputRef;
}

export interface VaultReleaseOptions {
  /** Lamports to pay out; the whole UTXO by default. The rest stays in the vault as change. */
  readonly amount?: bigint;
  /** The one-time key that receives the payout; the next unused index by default. */
  readonly to?: number;
}

export interface PrepareVaultReleaseOptions extends VaultReleaseOptions {
  /** Evidence only: a secret in place of the derived one. */
  readonly secret?: Uint8Array;
}

export interface PreparedWalletRelease extends PreparedVaultRelease {
  readonly payout: VaultOutputRef;
  readonly change: VaultOutputRef;
}

export interface VaultReleaseSent extends VaultSent {
  readonly payout: VaultOutputRef;
  readonly change: VaultOutputRef;
}

export interface IssuedRequest {
  readonly index: number;
  readonly request: string;
}

export interface AssetBalance {
  readonly asset: AssetName;
  readonly amount: bigint;
  /** For display; `null` for a mint, whose account a sync never reads. */
  readonly decimals: number | null;
}

export type HistoryDirection = "shield" | "sent" | "received" | "unshield";

export interface HistoryEntry {
  readonly direction: HistoryDirection;
  readonly asset: AssetName;
  /** Base units: an own output's amount, or for a spend its inputs minus change. */
  readonly amount: bigint;
  readonly signature: Signature;
  /** The public account of a shield (where the deposit came from) or an unshield (where it was paid); absent otherwise. */
  readonly counterparty?: Address;
}

/**
 * Fee route for a vault transaction, in place of the wallet's sponsor: a
 * signer (the user's own public account), or the fee relay of the mainnet
 * build, whose fee payer then signs instead of this wallet.
 */
export type FeeRoute = Readonly<{ sponsor: TransactionSigner }> | Readonly<{ relay: TransactionSubmitter; feePayer: Address }>;

export interface ShieldOptions {
  readonly from: TransactionSigner;
  readonly asset: AssetName;
  readonly amount: bigint;
  /** Fee payer; the wallet's sponsor by default. */
  readonly sponsor?: TransactionSigner;
  /** Lets `sponsor` be `from` itself: the public account pays its own shield's fee. */
  readonly payFeeFromSource?: boolean;
}

export interface SendOptions {
  readonly to: string;
  readonly asset: AssetName;
  readonly amount: bigint;
  /** Fee route; the wallet's sponsor by default. */
  readonly fee?: FeeRoute;
}

export interface UnshieldOptions {
  readonly to: Address;
  readonly asset: AssetName;
  readonly amount: bigint;
  /** Fee route; the wallet's sponsor by default. A `sponsor` here may be the recipient (paying from one's own public account). */
  readonly fee?: FeeRoute;
  /** The treasury's viewing key (33 bytes): the B2 fee is encrypted to it, so the treasury finds it by its own scan. */
  readonly feeViewingPublicKey?: Uint8Array;
}

/** The reusable address's public halves: V and C. */
export interface AddressKey {
  readonly viewingPublicKey: Uint8Array;
  readonly claim: Uint8Array;
}

/** A note owned by a one-time key, found by the chain-wide read. */
export interface OneTimeNote {
  readonly index: number;
  readonly utxoHash: Uint8Array;
  readonly leafIndex: bigint;
  readonly amount: bigint;
  readonly nullifier: Uint8Array;
  readonly spent: boolean;
  readonly signature: Signature;
}

/** What a wallet finds from its mnemonic alone. */
export interface WalletRecovery {
  /** Every vault UTXO for this wallet's keys, spent or not. */
  readonly vault: readonly FoundVaultUtxo[];
  readonly vaultBalance: bigint;
  /** Unspent shielded SOL of each one-time key that has any note. */
  readonly oneTime: ReadonlyMap<number, bigint>;
  readonly oneTimeBalance: bigint;
  /** Every note of the one-time keys, spent or not. */
  readonly oneTimeNotes: readonly OneTimeNote[];
  readonly usedIndices: readonly number[];
  /** The highest index derived before the gap limit stopped the scan. */
  readonly scannedThrough: number;
}

export interface PayOptions {
  /** The key whose shielded balance pays; the main wallet (0) by default. */
  readonly from?: number;
}

export interface PayManyOptions extends PayOptions {
  /** Evidence only: allow a real zero-amount output. */
  readonly allowZeroAmount?: boolean;
}

export interface SpendOptions {
  /** Commitment hash (hex) of the note to spend; required when the key holds several. */
  readonly output?: string;
}

function checkAmount(amount: unknown, allowZero: boolean): bigint {
  if (typeof amount !== "bigint" || amount < 0n || amount > U64_MAX || (amount === 0n && !allowZero)) {
    throw new B2Error("AMOUNT_INVALID", "request", `amount must be a bigint in [${allowZero ? 0 : 1}, 2^64)`, {
      details: { amount: typeof amount === "bigint" ? amount.toString() : typeof amount },
    });
  }
  return amount;
}

/** Fewest notes, largest first, that cover `total`. */
function selectInputs(candidates: readonly WalletUtxo[], total: bigint): WalletUtxo[] {
  const sorted = [...candidates].filter((entry) => entry.utxo.amount > 0n).sort((a, b) => (a.utxo.amount > b.utxo.amount ? -1 : a.utxo.amount < b.utxo.amount ? 1 : 0));
  const chosen: WalletUtxo[] = [];
  let sum = 0n;
  for (const entry of sorted) {
    if (sum >= total) break;
    chosen.push(entry);
    sum += entry.utxo.amount;
  }
  if (sum < total || chosen.length > MAX_INPUTS) {
    throw new B2Error("INSUFFICIENT_FUNDS", "request", "the shielded balance cannot cover this payment", {
      details: { requested: total.toString(), available: sum.toString(), notes: chosen.length },
    });
  }
  return chosen;
}

/** The smallest one vault UTXO that covers `total`, else the two largest. */
function selectVaultInputs(candidates: readonly FoundVaultUtxo[], total: bigint): FoundVaultUtxo[] {
  const ascending = [...candidates].sort((a, b) => (a.amount < b.amount ? -1 : a.amount > b.amount ? 1 : 0));
  const single = ascending.find((utxo) => utxo.amount >= total);
  if (single) return [single];
  const pair = ascending.slice(-VAULT_MAX_TRANSFER_INPUTS);
  const sum = pair.reduce((acc, utxo) => acc + utxo.amount, 0n);
  if (pair.length === VAULT_MAX_TRANSFER_INPUTS && sum >= total) return pair;
  throw new B2Error("INSUFFICIENT_FUNDS", "request", "no one or two vault UTXOs cover this payment", {
    details: { requested: total.toString(), largestPair: sum.toString(), utxos: candidates.length },
  });
}

function sameUtxo(a: FoundVaultUtxo, b: FoundVaultUtxo): boolean {
  return hex(a.utxoHash) === hex(b.utxoHash);
}

/**
 * A B2 wallet: one mnemonic, a main wallet at i = 0 and one-time keys at
 * i >= 1. Each index serves once: as a request, a change, or a payout.
 * Requests are created offline; paying and spending build private
 * transactions whose fees the sponsor pays.
 */
export class B2Wallet {
  readonly mainAddress: Address;
  readonly #keys: B2Keys;
  readonly #conn: B2Connection;
  readonly #sponsor: TransactionSigner | undefined;
  readonly #store: StateStore;
  readonly #ownRequestWindow: number;
  readonly #accounts = new Map<number, ShieldedAccount>();
  readonly #built: BuiltTransfer[] = [];
  readonly #vault: VaultConfig;
  readonly #vaultBuilt: VaultBuilt[] = [];
  /** Indices this wallet has handed out or seen used; never handed out again. */
  readonly #used = new Set<number>();
  readonly #claims = new Map<number, Uint8Array>();
  /** Version 2 requests this wallet has paid, by a hash of their body. */
  readonly #paid = new Set<string>();
  #addressKey: AddressKey | undefined;
  readonly #vaultCache = createVaultScanCache();
  /** Spends whose outcome is unknown (`CONFIRM_UNKNOWN`), by signature: never submitted again until resolved. */
  readonly #pending = new Map<string, Readonly<{ nullifiers: readonly string[]; lastValidBlockHeight: bigint }>>();
  /** How each pending spend was resolved. */
  readonly #outcomes = new Map<string, "landed" | "failed" | "dropped">();
  /** The registry as of the latest sync. */
  #assets: AssetBook | undefined;
  readonly #transactions: TransactionCache;
  #inc: IncrementalWalletState | undefined;
  #vaultTxs: { cursor: number; lastSignature: string | null; list: IndexedShieldedTransaction[] } | undefined;
  #inFlightVaultScans = 0;
  #syncingAll: Promise<{ recovery: WalletRecovery; mirror: MirrorState }> | undefined;
  #stateLoaded = false;
  #recovered = false;
  #saving: Promise<void> = Promise.resolve();

  readonly #publishedOpenings: (() => Promise<readonly PublishedOpening[]>) | undefined;
  readonly #fromSlot: bigint;
  #trialDecryptions = 0;

  private constructor(keys: B2Keys, options: B2WalletOptions) {
    this.#keys = keys;
    this.#publishedOpenings = options.publishedOpenings;
    this.#fromSlot = options.creationSlot === undefined ? 0n : options.creationSlot + 1n;
    this.#conn = options.connection;
    this.#sponsor = options.sponsor;
    this.#store = options.store ?? new MemoryStateStore();
    this.#ownRequestWindow = options.ownRequestWindow ?? DEFAULT_OWN_REQUEST_WINDOW;
    this.#transactions = options.transactionCache ?? new MemoryTransactionCache();
    this.#vault = { ...(options.vault ?? DEFAULT_VAULT_CONFIG), transactionCache: this.#transactions };
    this.mainAddress = keys.mainAddress();
  }

  /**
   * Reads the pool's asset registry: one chain-wide `getProgramAccounts` of
   * every registry record, never one asset at a time. Every sync calls it,
   * whether or not the wallet holds tokens. Outputs skipped while a mint was
   * unknown are tried again once the registry changes.
   */
  async #loadAssets(cache: VaultScanCache = this.#vaultCache): Promise<AssetBook> {
    const book = await AssetBook.load(this.#conn);
    if (this.#assets !== undefined && this.#assets.fingerprint !== book.fingerprint) cache.tried.clear();
    this.#assets = book;
    return book;
  }

  static async open(options: B2WalletOptions): Promise<B2Wallet> {
    const wallet = new B2Wallet(await B2Keys.fromMnemonic(options.mnemonic), options);
    await wallet.#loadState();
    return wallet;
  }

  async #loadState(): Promise<void> {
    const saved = await this.#store.loadWallet?.();
    this.#stateLoaded = true;
    if (saved !== undefined) {
      const parsed = JSON.parse(saved) as { version?: unknown; used?: unknown; paid?: unknown; pending?: unknown };
      if (parsed.version !== WALLET_STATE_VERSION || !Array.isArray(parsed.used)) {
        throw new B2Error("STATE_IDENTITY_MISMATCH", "state", "the stored wallet state is not a version 1 record");
      }
      for (const index of parsed.used) if (Number.isSafeInteger(index) && index >= 1) this.#used.add(index);
      if (Array.isArray(parsed.paid)) for (const id of parsed.paid) if (typeof id === "string") this.#paid.add(id);
      if (Array.isArray(parsed.pending)) {
        for (const entry of parsed.pending as { signature?: unknown; nullifiers?: unknown; lastValidBlockHeight?: unknown }[]) {
          if (typeof entry?.signature !== "string" || !Array.isArray(entry.nullifiers) || typeof entry.lastValidBlockHeight !== "string") continue;
          this.#pending.set(entry.signature, { nullifiers: entry.nullifiers.filter((value): value is string => typeof value === "string"), lastValidBlockHeight: BigInt(entry.lastValidBlockHeight) });
        }
      }
    }
    const savedSync = await this.#store.loadSync?.();
    if (savedSync !== undefined) {
      try {
        const decoded = liftU64(cborDecode(new Uint8Array(Buffer.from(savedSync, "base64")))) as Partial<IncrementalWalletState>;
        if (
          decoded?.version === SYNC_STATE_VERSION &&
          decoded.tree === this.#conn.client.tree &&
          decoded.programId === this.#vault.programId &&
          typeof decoded.cursor === "number" &&
          typeof decoded.assetsFingerprint === "string" &&
          Array.isArray(decoded.utxos) &&
          Array.isArray(decoded.oneTimeNotes) &&
          Array.isArray(decoded.vaultTagged)
        ) {
          this.#inc = decoded as IncrementalWalletState;
          for (const utxo of this.#inc.utxos) {
            const { spent: _spent, ...rest } = utxo;
            this.#vaultCache.found.set(hex(utxo.utxoHash), rest);
            if (utxo.source === "request" && utxo.index >= 1) this.#vaultCache.recognized.add(String(utxo.index));
            else if (utxo.source === "address") this.#vaultCache.recognized.add("address");
          }
          if (this.#inc.cursor > 0) this.#recovered = true;
        }
      } catch {
        this.#inc = undefined;
      }
    }
  }

  #saveSync(state: IncrementalWalletState): void {
    this.#inc = state;
    if (!this.#store.saveSync) return;
    const encoded = Buffer.from(cborEncode(state)).toString("base64");
    this.#saving = this.#saving.then(() => this.#store.saveSync?.(encoded));
  }

  /**
   * Indices, hashes of the version 2 requests paid, and spends whose outcome
   * is unknown (the last two only when there are any); no key material.
   */
  #save(): void {
    const paid = [...this.#paid].sort();
    const pending = [...this.#pending].map(([signature, entry]) => ({ signature, nullifiers: entry.nullifiers, lastValidBlockHeight: entry.lastValidBlockHeight.toString() }));
    const state = JSON.stringify({ version: WALLET_STATE_VERSION, used: [...this.#used].sort((a, b) => a - b), ...(paid.length > 0 ? { paid } : {}), ...(pending.length > 0 ? { pending } : {}) });
    this.#saving = this.#saving.then(() => this.#store.saveWallet?.(state));
  }

  #markUsed(...indices: readonly number[]): void {
    for (const index of indices) this.#used.add(index);
    this.#save();
  }

  /** Throws REQUEST_INDEX_USED for an index this wallet has handed out or seen used. */
  #claimIndex(index: number): void {
    if (this.#used.has(index)) {
      throw new B2Error("REQUEST_INDEX_USED", "request", `index ${index} was already used; a request index is used once`, { details: { index } });
    }
    this.#keys.receiveKeypair(index);
  }

  /** The next unused index: one past the highest this wallet knows of. */
  #nextUnused(reserved: readonly number[] = []): number {
    let highest = 0;
    for (const index of this.#used) highest = Math.max(highest, index);
    for (const index of reserved) highest = Math.max(highest, index);
    return highest + 1;
  }

  /** Every index this wallet knows is used. */
  usedIndices(): number[] {
    return [...this.#used].sort((a, b) => a - b);
  }

  /** The single-use payment request for one-time key `index` (>= 1). Offline. */
  request(index: number): string {
    this.#claimIndex(index);
    const request = encodeRequest(this.#keys.receiveKeypair(index).shieldedAddress());
    this.#markUsed(index);
    return request;
  }

  /** A one-time payment request at the next unused index. */
  async issueRequest(): Promise<IssuedRequest> {
    await this.#ensureRecovered();
    const index = this.#nextUnused();
    return { index, request: this.request(index) };
  }

  /** The one-time key's Solana address: what the chain shows as its owner tag. */
  receiveAddress(index: number): Address {
    return this.#keys.receiveKeypair(index).shieldedAddress().solanaAddress();
  }

  async #account(index: number): Promise<ShieldedAccount> {
    const existing = this.#accounts.get(index);
    if (existing) return existing;
    const keypair = index === MAIN_WALLET_INDEX ? this.#keys.mainKeypair() : this.#keys.receiveKeypair(index);
    const account = ShieldedAccount.create(index, keypair, await this.#store.load(index));
    this.#accounts.set(index, account);
    return account;
  }

  async #syncOne(index: number): Promise<ShieldedAccount> {
    const account = await this.#account(index);
    await account.sync(this.#conn);
    await this.#store.save(index, account.serialize());
    if (index !== MAIN_WALLET_INDEX && account.outputs().length > 0 && !this.#used.has(index)) this.#markUsed(index);
    return account;
  }

  /** Syncs key `index` from the tree mirror's transactions: no indexer request. */
  async #syncOneLocally(index: number): Promise<ShieldedAccount> {
    const account = await this.#account(index);
    const mirror = this.treeMirror;
    const { transactions } = await mirror.shieldedTransactions();
    await account.syncLocally(mirrorSyncClient(transactions, mirror.listedThrough(), { solanaRpc: this.#conn.client.solanaRpc, commitment: this.#conn.client.commitment }));
    await this.#store.save(index, account.serialize());
    if (index !== MAIN_WALLET_INDEX && account.outputs().length > 0 && !this.#used.has(index)) this.#markUsed(index);
    return account;
  }

  /** Syncs the given keys, one at a time, each by its own tags only. */
  async sync(indices: readonly number[]): Promise<void> {
    for (const index of indices) await this.#syncOne(index);
  }

  /** Unspent shielded SOL of key `index` as of the last sync. */
  balance(index: number): bigint {
    return this.#accounts.get(index)?.balance() ?? 0n;
  }

  outputs(index: number): readonly OwnedOutput[] {
    return this.#accounts.get(index)?.outputs() ?? [];
  }

  unspent(index: number): readonly OwnedOutput[] {
    return this.#accounts.get(index)?.unspent() ?? [];
  }

  /** Every transaction this wallet built, as checked before signing. */
  get built(): readonly BuiltTransfer[] {
    return this.#built;
  }

  /**
   * The fee payer of one vault transaction: the wallet's sponsor (checked as
   * always), a given signer (never the main wallet; the recipient only when
   * `recipientMayPay`), or the relay's fee payer as a no-op signer.
   */
  #feeRoute(fee: FeeRoute | undefined, recipient: Address, recipientMayPay: boolean): { sponsor: TransactionSigner; relay?: TransactionSubmitter } {
    if (!fee) return { sponsor: this.#requireSponsor([], recipient) };
    if ("relay" in fee) {
      if (fee.feePayer === this.mainAddress || fee.feePayer === recipient) throw new B2Error("SPONSOR_IS_PARTICIPANT", "request", "the relay's fee payer must be a separate account");
      return { sponsor: createNoopSigner(fee.feePayer), relay: fee.relay };
    }
    if (fee.sponsor.address === this.mainAddress || (!recipientMayPay && fee.sponsor.address === recipient)) {
      throw new B2Error("SPONSOR_IS_PARTICIPANT", "request", "the sponsor must be a separate keypair");
    }
    return { sponsor: fee.sponsor };
  }

  #requireSponsor(recipients: readonly PaymentRequest[], spender: Address): TransactionSigner {
    const sponsor = this.#sponsor;
    if (!sponsor) {
      throw new B2Error("SPONSOR_REQUIRED", "request", "a sponsor must pay the fee; one-time keys hold no SOL");
    }
    const participants = new Set<string>([spender, this.mainAddress, ...recipients.map((recipient) => recipient.solanaAddress)]);
    if (participants.has(sponsor.address)) {
      throw new B2Error("SPONSOR_IS_PARTICIPANT", "request", "the sponsor must be a separate keypair");
    }
    return sponsor;
  }

  /** Refuses a payment from the main wallet to one of this wallet's own one-time keys. */
  #checkNotOwnRequest(recipients: readonly PaymentRequest[]): void {
    for (let index = 1; index <= this.#ownRequestWindow; index++) {
      const own = this.receiveAddress(index);
      if (recipients.some((recipient) => recipient.solanaAddress === own)) {
        throw new B2Error("OWN_REQUEST_FROM_MAIN", "request", "the main wallet must never fund one of its own one-time keys", {
          details: { index },
        });
      }
    }
  }

  /** Pays one request privately from the main wallet's shielded balance (or `from`). */
  async pay(request: string, amount: bigint, options: PayOptions = {}): Promise<SentTransfer> {
    return this.payMany([{ request, amount }], options);
  }

  async payMany(payments: readonly Payment[], options: PayManyOptions = {}): Promise<SentTransfer> {
    if (!Array.isArray(payments) || payments.length === 0) {
      throw new B2Error("PAYMENTS_EMPTY", "request", "nothing to pay");
    }
    const recipients = payments.map((payment) => ({
      request: decodeRequest(payment.request),
      amount: checkAmount(payment.amount, options.allowZeroAmount === true),
    }));
    const from = options.from ?? MAIN_WALLET_INDEX;
    const keypair = from === MAIN_WALLET_INDEX ? this.#keys.mainKeypair() : this.#keys.receiveKeypair(from);
    const spender = keypair.shieldedAddress().solanaAddress();
    const sponsor = this.#requireSponsor(recipients.map((recipient) => recipient.request), spender);
    if (from === MAIN_WALLET_INDEX) this.#checkNotOwnRequest(recipients.map((recipient) => recipient.request));

    const account = await this.#syncOne(from);
    const total = recipients.reduce((sum, recipient) => sum + recipient.amount, 0n);
    const inputs = selectInputs(account.walletUtxos(), total > 0n ? total : 1n);
    const sent = await executeTransfer(
      {
        kind: "pay",
        conn: this.#conn,
        sponsor,
        spenderIndex: from,
        spender: keypair,
        inputs,
        recipients,
        forbidden: from === MAIN_WALLET_INDEX ? [] : [this.mainAddress],
      },
      (built) => this.#built.push(built),
    );
    await this.#syncOne(from);
    return sent;
  }

  /** Spends one whole note of one-time key `index` privately to `request`. */
  async spend(index: number, request: string, options: SpendOptions = {}): Promise<SentTransfer> {
    const keypair = this.#keys.receiveKeypair(index);
    const recipient = decodeRequest(request);
    const spender = keypair.shieldedAddress().solanaAddress();
    const sponsor = this.#requireSponsor([recipient], spender);

    const account = await this.#syncOne(index);
    const unspent = account.walletUtxos().filter((entry) => entry.utxo.amount > 0n);
    let note: WalletUtxo | undefined;
    if (options.output === undefined) {
      if (unspent.length > 1) throw new B2Error("OUTPUT_REQUIRED", "request", "this key holds several notes; name one");
      note = unspent[0];
    } else {
      note = unspent.find((entry) => Buffer.from(entry.outputContext.hash).toString("hex") === options.output);
    }
    if (!note) throw new B2Error("OUTPUT_NOT_FOUND", "request", "no such unspent note for this key");

    const sent = await executeTransfer(
      {
        kind: "spend",
        conn: this.#conn,
        sponsor,
        spenderIndex: index,
        spender: keypair,
        inputs: [note],
        recipients: [{ request: recipient, amount: note.utxo.amount }],
        forbidden: [this.mainAddress],
      },
      (built) => this.#built.push(built),
    );
    await this.#syncOne(index);
    return sent;
  }

  /** Key `index`'s unspent notes in the form program transaction builders take. */
  programInputs(index: number): readonly Readonly<Record<string, unknown>>[] {
    const account = this.#accounts.get(index);
    if (!account) return [];
    const keypair = index === MAIN_WALLET_INDEX ? this.#keys.mainKeypair() : this.#keys.receiveKeypair(index);
    const assets = new AssetRegistry();
    return account
      .walletUtxos()
      .map((utxo) => toProgramWalletUtxo(utxo, { nullifierPublicKey: keypair.nullifierPublicKey(), treeId: this.#conn.client.treeId, assets }) as unknown as Record<string, unknown>);
  }

  /** Every vault transaction this wallet built, as checked before signing. */
  get vaultBuilt(): readonly VaultBuilt[] {
    return this.#vaultBuilt;
  }

  async #claim(index: number): Promise<Uint8Array> {
    const cached = this.#claims.get(index);
    if (cached) return cached;
    const secret = this.#keys.vaultSecret(index);
    try {
      const claim = await vaultClaim(this.#vault, secret);
      this.#claims.set(index, claim);
      return claim;
    } finally {
      secret.fill(0);
    }
  }

  /** The reusable address's V (from the seed's view material) and C (from its secret). */
  async addressKey(): Promise<AddressKey> {
    if (!this.#addressKey) {
      const material = this.#keys.addressViewMaterial();
      const secret = this.#keys.addressSecret();
      try {
        const { viewingPubkey } = (await callVaultHelper(this.#vault.artifacts, "addressKey", { material })) as { viewingPubkey: Uint8Array };
        this.#addressKey = { viewingPublicKey: new Uint8Array(viewingPubkey), claim: await vaultClaim(this.#vault, secret) };
      } finally {
        material.fill(0);
        secret.fill(0);
      }
    }
    return { viewingPublicKey: new Uint8Array(this.#addressKey.viewingPublicKey), claim: new Uint8Array(this.#addressKey.claim) };
  }

  /** The wallet's one reusable private address (version 3). Anyone may pay it any number of times. */
  async address(): Promise<string> {
    const key = await this.addressKey();
    return encodeVaultAddress({ viewingPublicKey: X25519PublicKey.fromBytes(key.viewingPublicKey), claim: key.claim });
  }

  /** A full scan (`indices` undefined) also tries the address key; its view material is zeroed after. */
  async #scan(indices: readonly number[] | undefined, cache: VaultScanCache): Promise<VaultScan> {
    const address = indices === undefined ? await this.addressKey() : undefined;
    const material = address === undefined ? undefined : this.#keys.addressViewMaterial();
    try {
      const book = await this.#loadAssets(cache);
      return await scanVault({
        conn: this.#conn,
        config: this.#vault,
        assets: book.registry,
        keys: {
          keypair: (index) => this.#keys.receiveKeypair(index),
          claim: (index) => this.#claim(index),
          address: address && material ? { material, claim: address.claim } : undefined,
        },
        knownUsed: this.#used,
        cache,
        ...(indices === undefined ? {} : { indices }),
      });
    } finally {
      material?.fill(0);
    }
  }

  /** Scans the vault tag: the given indices, or the address and every index up to the gap limit. */
  async #scanVault(indices?: readonly number[]): Promise<VaultScan> {
    await this.#saving;
    const scan = await this.#scan(indices, this.#vaultCache);
    await this.#resolvePending();
    const fresh = scan.usedIndices.filter((index) => !this.#used.has(index));
    if (fresh.length > 0) this.#markUsed(...fresh);
    return scan;
  }

  /** Evidence: a full scan with nothing cached, and how many vault outputs and keys it covered. */
  async scanStatistics(): Promise<{ outputs: number; keys: number }> {
    const scan = await this.#scan(undefined, createVaultScanCache());
    return { outputs: scan.outputs, keys: scan.keys };
  }

  #secret(utxo: FoundVaultUtxo): Uint8Array {
    return utxo.source === "address" ? this.#keys.addressSecret() : this.#keys.vaultSecret(utxo.index);
  }

  /** The mirror of the pool tree this wallet proves from; it shares the history cache. */
  get treeMirror(): TreeMirror {
    return mirrorFor(this.#conn, this.#vault.artifacts, this.#transactions);
  }

  #usesDefaultMirror(): boolean {
    return vaultReads(this.#conn) === MIRROR_READS;
  }

  #buildRecovery(state: IncrementalWalletState): WalletRecovery {
    const vault = [...state.utxos].sort((a, b) => a.index - b.index);
    const oneTime = new Map<number, bigint>();
    for (const note of state.oneTimeNotes) oneTime.set(note.index, (oneTime.get(note.index) ?? 0n) + (note.spent ? 0n : note.amount));
    return {
      vault,
      vaultBalance: vault.filter((utxo) => !utxo.spent).reduce((sum, utxo) => sum + utxo.amount, 0n),
      oneTime,
      oneTimeBalance: [...oneTime.values()].reduce((sum, amount) => sum + amount, 0n),
      oneTimeNotes: [...state.oneTimeNotes],
      usedIndices: this.usedIndices(),
      scannedThrough: state.scannedThrough,
    };
  }

  #scanOneTimeNotes(
    transactions: readonly IndexedShieldedTransaction[],
    nullifiers: ReadonlySet<string>,
    minThrough: number,
  ): { notes: OneTimeNote[]; scannedThrough: number; newlyUsed: number[] } {
    const byKey = new Map<string, { tx: IndexedShieldedTransaction; slotIndex: number; body: Uint8Array }[]>();
    for (const tx of transactions) {
      if (tx.txViewingPublicKey === undefined || tx.salt === undefined) continue;
      for (const [slotIndex, slot] of tx.outputSlots.entries()) {
        let frame: ReturnType<typeof decodeOutputData>;
        try {
          frame = decodeOutputData(slot.payload);
        } catch {
          continue;
        }
        if (frame.encoding !== "encrypted" || frame.scheme !== EncryptedScheme.confidential || frame.body.length <= VIEWING_KEY_LENGTH) continue;
        const key = hex(frame.body.subarray(0, VIEWING_KEY_LENGTH));
        let list = byKey.get(key);
        if (!list) byKey.set(key, (list = []));
        list.push({ tx, slotIndex, body: frame.body });
      }
    }
    const notes: OneTimeNote[] = [];
    const newlyUsed: number[] = [];
    let scannedThrough = minThrough;
    for (let index = 1, gap = 0; gap < VAULT_GAP_LIMIT || index <= minThrough; index++) {
      scannedThrough = Math.max(scannedThrough, index);
      const keypair = this.#keys.receiveKeypair(index);
      const outputs = byKey.get(hex(keypair.viewingPublicKey().toBytes())) ?? [];
      const ownTag = hex(new Uint8Array(addressEncoder.encode(keypair.shieldedAddress().solanaAddress())));
      for (const { tx, slotIndex, body } of outputs) {
        const slot = tx.outputSlots[slotIndex]!;
        if (hex(slot.viewTag) !== ownTag) continue;
        let plaintext: ReturnType<typeof decodeConfidential>;
        try {
          plaintext = decodeConfidential(keypair.decryptUtxo(body.slice(VIEWING_KEY_LENGTH), tx.txViewingPublicKey!, tx.salt!, slotIndex));
        } catch {
          continue;
        }
        if (plaintext.assetId !== SOL_ASSET_ID) continue;
        const utxoHash = new Uint8Array(slot.outputContext.hash) as Bytes32;
        const nullifier = keypair.nullifier(utxoHash, plaintext.blinding);
        notes.push({
          index,
          utxoHash,
          leafIndex: slot.outputContext.leafIndex,
          amount: plaintext.amount,
          nullifier: new Uint8Array(nullifier),
          spent: nullifiers.has(hex(nullifier)),
          signature: tx.txSignature,
        });
      }
      if (outputs.length > 0 && !this.#used.has(index)) newlyUsed.push(index);
      gap = outputs.length > 0 || this.#used.has(index) ? 0 : gap + 1;
    }
    return { notes, scannedThrough, newlyUsed };
  }

  async #published(): Promise<readonly PublishedOpening[]> {
    if (!this.#publishedOpenings) return [];
    return this.#publishedOpenings().catch(() => []);
  }

  async #runIncrementalSync(): Promise<{ recovery: WalletRecovery; mirror: MirrorState }> {
    await this.#saving;
    const prev = this.#inc && this.#inc.tree === this.#conn.client.tree && this.#inc.programId === this.#vault.programId ? this.#inc : undefined;
    const delta = await this.treeMirror.shieldedTransactionsSince(prev?.cursor ?? 0, prev?.lastSignature ?? null, this.#fromSlot);
    const book = await this.#loadAssets(this.#vaultCache);
    const highestUsed = Math.max(0, ...this.#used, ...(prev?.utxos.map((u) => u.index) ?? []), ...(prev?.oneTimeNotes.map((n) => n.index) ?? []));
    const neededThrough = highestUsed + VAULT_GAP_LIMIT;
    let needFull = delta.fullReset || prev === undefined || prev.assetsFingerprint !== book.fingerprint || neededThrough > prev.scannedThrough;

    // Nothing new on chain and the gap window has not moved: zero helper work.
    if (!needFull && delta.transactions.length === 0) {
      await this.#resolvePending();
      this.#recovered = true;
      return { recovery: this.#buildRecovery(prev!), mirror: delta.state };
    }

    const vault = await vaultAuthority(this.#vault.programId);
    const vaultTag = hex(vault.ownerTag());

    if (!needFull && prev !== undefined) {
      const deltaNullifiers = new Set(delta.transactions.flatMap((tx) => tx.nullifiers.map((nullifier) => hex(nullifier))));
      const deltaVaultTxs = delta.transactions.filter((tx) => isVaultTagged(tx, vaultTag));
      let newVaultUtxos: FoundVaultUtxo[] = [];
      let newUsedVault: number[] = [];
      if (deltaVaultTxs.length > 0) {
        const { outputs, clearKeys } = extractVaultScanInputs(deltaVaultTxs, vaultTag);
        if (outputs.length > 0 || clearKeys.size > 0) {
          const address = await this.addressKey();
          const material = this.#keys.addressViewMaterial();
          try {
            this.#trialDecryptions += outputs.length;
            const deltaScan = await scanVaultOutputs({
              conn: this.#conn,
              config: this.#vault,
              assets: book.registry,
              outputs,
              spent: deltaNullifiers,
              clearKeys,
              keys: {
                keypair: (index) => this.#keys.receiveKeypair(index),
                claim: (index) => this.#claim(index),
                address: { material, claim: address.claim },
              },
              knownUsed: this.#used,
              cache: createVaultScanCache(),
            });
            if (deltaScan.scannedThrough > prev.scannedThrough) {
              needFull = true;
            } else {
              newVaultUtxos = [...deltaScan.utxos];
              newUsedVault = [...deltaScan.usedIndices];
            }
          } finally {
            material.fill(0);
          }
        }
      }
      if (!needFull) {
        const oneTimeDelta = this.#scanOneTimeNotes(delta.transactions, deltaNullifiers, prev.scannedThrough);
        if (oneTimeDelta.scannedThrough > prev.scannedThrough) {
          needFull = true;
        } else {
          const byHash = new Map<string, FoundVaultUtxo>();
          for (const utxo of [...prev.utxos, ...newVaultUtxos]) {
            byHash.set(hex(utxo.utxoHash), { ...utxo, spent: utxo.spent || deltaNullifiers.has(hex(utxo.nullifier)) });
          }
          for (const utxo of newVaultUtxos) {
            const { spent: _s, ...rest } = utxo;
            this.#vaultCache.found.set(hex(utxo.utxoHash), rest);
          }
          const notesByHash = new Map<string, OneTimeNote>();
          for (const note of [...prev.oneTimeNotes, ...oneTimeDelta.notes]) {
            notesByHash.set(hex(note.utxoHash), { ...note, spent: note.spent || deltaNullifiers.has(hex(note.nullifier)) });
          }
          const newSummaries: TaggedSummary[] = deltaVaultTxs.map((tx) => ({
            slot: tx.slot,
            eventIndex: tx.eventIndex ?? 0,
            txSignature: tx.txSignature,
            nullifiers: tx.nullifiers.map((n) => new Uint8Array(n)),
          }));
          const freshUsed = [...new Set([...newUsedVault, ...oneTimeDelta.newlyUsed])].filter((index) => !this.#used.has(index));
          if (freshUsed.length > 0) this.#markUsed(...freshUsed);
          await this.#resolvePending();
          const nextState: IncrementalWalletState = {
            version: SYNC_STATE_VERSION,
            tree: this.#conn.client.tree,
            programId: this.#vault.programId,
            cursor: delta.nextCursor,
            lastSignature: delta.lastSignature,
            assetsFingerprint: book.fingerprint,
            scannedThrough: prev.scannedThrough,
            utxos: [...byHash.values()].sort((a, b) => a.index - b.index),
            oneTimeNotes: [...notesByHash.values()],
            vaultTagged: [...prev.vaultTagged, ...newSummaries],
          };
          this.#saveSync(nextState);
          this.#recovered = true;
          return { recovery: this.#buildRecovery(nextState), mirror: delta.state };
        }
      }
    }

    // Full scan over the mirror's transactions (first start, rebuild, registry change, or gap extension).
    const allTransactions = delta.fullReset ? delta.transactions : (await this.treeMirror.shieldedTransactions({}, this.#fromSlot)).transactions;
    const vaultTxs = allTransactions.filter((tx) => isVaultTagged(tx, vaultTag));
    const extracted = extractVaultScanInputs(vaultTxs, vaultTag);
    const { clearKeys, spent } = extracted;
    const outputs = withPublished(extracted.outputs, await this.#published());
    const freshCache = createVaultScanCache();
    let scan: VaultScan;
    if (outputs.length === 0 && clearKeys.size === 0) {
      const through = Math.max(VAULT_GAP_LIMIT, highestUsed + VAULT_GAP_LIMIT);
      scan = { utxos: [], usedIndices: [], scannedThrough: through, outputs: 0, keys: 0 };
    } else {
      const address = await this.addressKey();
      const material = this.#keys.addressViewMaterial();
      try {
        this.#trialDecryptions += outputs.length;
        scan = await scanVaultOutputs({
          conn: this.#conn,
          config: this.#vault,
          assets: book.registry,
          outputs,
          spent,
          clearKeys,
          keys: {
            keypair: (index) => this.#keys.receiveKeypair(index),
            claim: (index) => this.#claim(index),
            address: { material, claim: address.claim },
          },
          knownUsed: this.#used,
          cache: freshCache,
        });
      } finally {
        material.fill(0);
      }
    }
    for (const key of ["found", "tried"] as const) {
      const into = this.#vaultCache[key] as Map<string, unknown>;
      into.clear();
      for (const [id, value] of freshCache[key]) into.set(id, value);
    }
    this.#vaultCache.recognized.clear();
    for (const id of freshCache.recognized) this.#vaultCache.recognized.add(id);

    const allNullifiers = new Set(allTransactions.flatMap((tx) => tx.nullifiers.map((nullifier) => hex(nullifier))));
    const unseenVault = scan.usedIndices.filter((index) => !this.#used.has(index));
    if (unseenVault.length > 0) this.#markUsed(...unseenVault);
    const oneTimeFull = this.#scanOneTimeNotes(allTransactions, allNullifiers, scan.scannedThrough);
    if (oneTimeFull.newlyUsed.length > 0) this.#markUsed(...oneTimeFull.newlyUsed);
    await this.#resolvePending();

    const nextState: IncrementalWalletState = {
      version: SYNC_STATE_VERSION,
      tree: this.#conn.client.tree,
      programId: this.#vault.programId,
      cursor: this.treeMirror.listedCount,
      lastSignature: this.treeMirror.lastSignature ?? null,
      assetsFingerprint: book.fingerprint,
      scannedThrough: oneTimeFull.scannedThrough,
      utxos: [...scan.utxos].sort((a, b) => a.index - b.index),
      oneTimeNotes: oneTimeFull.notes,
      vaultTagged: vaultTxs.map((tx) => ({
        slot: tx.slot,
        eventIndex: tx.eventIndex ?? 0,
        txSignature: tx.txSignature,
        nullifiers: tx.nullifiers.map((n) => new Uint8Array(n)),
      })),
    };
    this.#saveSync(nextState);
    this.#recovered = true;
    return { recovery: this.#buildRecovery(nextState), mirror: delta.state };
  }

  /**
   * One sync: brings the tree mirror to the tip, checks both roots against the
   * tree account, and scans only new transactions for this wallet's notes.
   * Concurrent calls share the in-flight sync.
   */
  async syncAll(): Promise<{ recovery: WalletRecovery; mirror: MirrorState }> {
    if (!this.#usesDefaultMirror()) {
      const recovery = await this.recover();
      return { recovery, mirror: await this.treeMirror.sync() };
    }
    this.#syncingAll ??= this.#runIncrementalSync().finally(() => {
      this.#syncingAll = undefined;
    });
    return this.#syncingAll;
  }

  /**
   * Everything the mnemonic alone recovers: the vault tag's transactions
   * matched by viewing key against i = 1, 2, … (gap limit 20), decrypted,
   * each claim checked against the derived secret; then the one-time keys'
   * notes, from a chain-wide read of the pool's tree, up to the same gap
   * limit. Spent status is decided locally from the wallet's own nullifiers;
   * no request names anything of the wallet's.
   */
  async recover(): Promise<WalletRecovery> {
    // A full scan into a fresh cache, swapped in at once when done: a read while it runs uses the old cache, never an emptied one.
    await this.#saving;
    const fresh = createVaultScanCache();
    const scan = await this.#scan(undefined, fresh);
    for (const key of ["found", "tried"] as const) {
      const into = this.#vaultCache[key] as Map<string, unknown>;
      into.clear();
      for (const [id, value] of fresh[key]) into.set(id, value);
    }
    this.#vaultCache.recognized.clear();
    for (const id of fresh.recognized) this.#vaultCache.recognized.add(id);
    await this.#resolvePending();
    const unseen = scan.usedIndices.filter((index) => !this.#used.has(index));
    if (unseen.length > 0) this.#markUsed(...unseen);
    const transactions = await vaultReads(this.#conn).treeTransactions(this.#conn, this.#vault);
    const nullifiers = new Set(transactions.flatMap((tx) => tx.nullifiers.map((nullifier) => hex(nullifier))));
    const byKey = new Map<string, { tx: IndexedShieldedTransaction; slotIndex: number; body: Uint8Array }[]>();
    for (const tx of transactions) {
      if (tx.txViewingPublicKey === undefined || tx.salt === undefined) continue;
      for (const [slotIndex, slot] of tx.outputSlots.entries()) {
        let frame: ReturnType<typeof decodeOutputData>;
        try {
          frame = decodeOutputData(slot.payload);
        } catch {
          continue;
        }
        if (frame.encoding !== "encrypted" || frame.scheme !== EncryptedScheme.confidential || frame.body.length <= VIEWING_KEY_LENGTH) continue;
        const key = hex(frame.body.subarray(0, VIEWING_KEY_LENGTH));
        byKey.set(key, [...(byKey.get(key) ?? []), { tx, slotIndex, body: frame.body }]);
      }
    }
    const notes: OneTimeNote[] = [];
    let scannedThrough = scan.scannedThrough;
    for (let index = 1, gap = 0; gap < VAULT_GAP_LIMIT; index++) {
      scannedThrough = Math.max(scannedThrough, index);
      const keypair = this.#keys.receiveKeypair(index);
      const outputs = byKey.get(hex(keypair.viewingPublicKey().toBytes())) ?? [];
      const ownTag = hex(new Uint8Array(addressEncoder.encode(keypair.shieldedAddress().solanaAddress())));
      for (const { tx, slotIndex, body } of outputs) {
        const slot = tx.outputSlots[slotIndex]!;
        if (hex(slot.viewTag) !== ownTag) continue;
        let plaintext: ReturnType<typeof decodeConfidential>;
        try {
          plaintext = decodeConfidential(keypair.decryptUtxo(body.slice(VIEWING_KEY_LENGTH), tx.txViewingPublicKey!, tx.salt!, slotIndex));
        } catch {
          continue;
        }
        // One-time notes count SOL only; a token payout to a one-time key is skipped, not an error.
        if (plaintext.assetId !== SOL_ASSET_ID) continue;
        const utxoHash = new Uint8Array(slot.outputContext.hash) as Bytes32;
        const nullifier = keypair.nullifier(utxoHash, plaintext.blinding);
        notes.push({
          index,
          utxoHash,
          leafIndex: slot.outputContext.leafIndex,
          amount: plaintext.amount,
          nullifier: new Uint8Array(nullifier),
          spent: nullifiers.has(hex(nullifier)),
          signature: tx.txSignature,
        });
      }
      if (outputs.length > 0 && !this.#used.has(index)) this.#markUsed(index);
      gap = outputs.length > 0 || this.#used.has(index) ? 0 : gap + 1;
    }
    const oneTime = new Map<number, bigint>();
    for (const note of notes) oneTime.set(note.index, (oneTime.get(note.index) ?? 0n) + (note.spent ? 0n : note.amount));
    this.#recovered = true;
    const vault = [...scan.utxos].sort((a, b) => a.index - b.index);
    return {
      vault,
      vaultBalance: vault.filter((utxo) => !utxo.spent).reduce((sum, utxo) => sum + utxo.amount, 0n),
      oneTime,
      oneTimeBalance: [...oneTime.values()].reduce((sum, amount) => sum + amount, 0n),
      oneTimeNotes: notes,
      usedIndices: this.usedIndices(),
      scannedThrough,
    };
  }

  /**
   * Resolves spends whose outcome was unknown: from the tree's listing the
   * mirror just read, else by signature status (with history). One that is
   * neither seen nor still valid (its blockhash expired) was dropped.
   */
  async #resolvePending(): Promise<void> {
    if (this.#pending.size === 0) return;
    const mirror = this.treeMirror;
    const rpc = this.#conn.client.solanaRpc;
    for (const [signature, entry] of [...this.#pending]) {
      let outcome: "landed" | "failed" | "dropped" | undefined = mirror.listedStatus(signature);
      if (outcome === undefined) {
        try {
          const status = (await rpc.getSignatureStatuses([signature as Signature], { searchTransactionHistory: true }).send()).value[0];
          if (status && (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized")) outcome = status.err === null ? "landed" : "failed";
          else if (!status && (await rpc.getBlockHeight({ commitment: "confirmed" }).send()) > entry.lastValidBlockHeight) outcome = "dropped";
        } catch {
          outcome = undefined;
        }
      }
      if (outcome !== undefined) {
        this.#outcomes.set(signature, outcome);
        this.#pending.delete(signature);
        this.#save();
      }
    }
  }

  /** A spend's outcome: "pending" while unknown, then how a later sync resolved it. */
  transactionOutcome(signature: string): "pending" | "landed" | "failed" | "dropped" | undefined {
    return this.#pending.has(signature) ? "pending" : this.#outcomes.get(signature);
  }

  /** Signatures of spends whose outcome is still unknown. */
  pendingTransactions(): string[] {
    return [...this.#pending.keys()];
  }

  /** Refuses inputs of a spend whose outcome is still unknown: that spend is never submitted twice. */
  #checkNotPending(inputs: readonly FoundVaultUtxo[]): void {
    const pending = new Set([...this.#pending.values()].flatMap((entry) => entry.nullifiers));
    const held = inputs.find((utxo) => pending.has(hex(utxo.nullifier)));
    if (held) {
      throw new B2Error("SPEND_PENDING", "request", "this vault UTXO is an input of a spend whose outcome is not known yet; sync first", {
        details: { signatures: [...this.#pending.keys()] },
      });
    }
  }

  #isPending(utxo: FoundVaultUtxo): boolean {
    return [...this.#pending.values()].some((entry) => entry.nullifiers.includes(hex(utxo.nullifier)));
  }

  /** Sends a prepared vault transaction; an unknown outcome is kept pending, its inputs held. */
  async #sendVault<T extends Parameters<typeof sendPreparedVault>[1]>(prepared: T, inputs: readonly FoundVaultUtxo[]): Promise<Awaited<ReturnType<typeof sendPreparedVault>>> {
    this.#checkNotPending(inputs);
    try {
      return await sendPreparedVault(this.#conn, prepared);
    } catch (error) {
      if (error instanceof B2Error && error.code === "CONFIRM_UNKNOWN") {
        this.#pending.set(error.details?.["signature"] as string, {
          nullifiers: inputs.map((utxo) => hex(utxo.nullifier)),
          lastValidBlockHeight: BigInt(error.details?.["lastValidBlockHeight"] as string),
        });
        this.#save();
      }
      throw error;
    }
  }

  /** `mirror export <file>`: the tree mirror cut at the newest finalized slot, as a snapshot of public chain data. */
  async exportMirror(file: string, options: Readonly<{ injectedFinalizedSlot?: bigint }> = {}): Promise<{ bytes: number; transactions: number; finalizedSlot: string | null; newestFinalizedSlot: string; checkedAgainst: string }> {
    return this.treeMirror.exportTo(file, options);
  }

  /** `mirror import <file>`: a checked snapshot, or `SNAPSHOT_REJECTED` and a rebuild from the chain. */
  async importMirror(file: string): Promise<SnapshotImport> {
    this.#inc = undefined;
    this.#vaultTxs = undefined;
    return this.treeMirror.importFrom(file);
  }

  /** As `importMirror`, from the snapshot's text (a browser has no file path). */
  async importMirrorText(text: string): Promise<SnapshotImport> {
    this.#inc = undefined;
    this.#vaultTxs = undefined;
    return this.treeMirror.import(text);
  }

  /** The web wallet's compact snapshot of the tree mirror (`TreeMirror.webSnapshot`). */
  async exportWebSnapshot(options: Readonly<{ injectedFinalizedSlot?: bigint }> = {}): ReturnType<TreeMirror["webSnapshot"]> {
    return this.treeMirror.webSnapshot(options);
  }

  /** A web snapshot, checked against the chain; a rejection leaves the mirror empty unless `rebuild` (`TreeMirror.importWebSnapshot`). */
  async importWebSnapshot(input: Parameters<TreeMirror["importWebSnapshot"]>[0], options: Parameters<TreeMirror["importWebSnapshot"]>[1] = {}): ReturnType<TreeMirror["importWebSnapshot"]> {
    this.#inc = undefined;
    this.#vaultTxs = undefined;
    return this.treeMirror.importWebSnapshot(input, options);
  }

  /** A wallet hands out indices only once it knows which the chain already uses. */
  async #ensureRecovered(): Promise<void> {
    if (!this.#recovered) {
      if (this.#usesDefaultMirror()) await this.syncAll();
      else await this.recover();
    }
  }

  async #mirrorVaultTransactions(vaultTag: string): Promise<{ list: IndexedShieldedTransaction[]; cursor: number; lastSignature: string | null; fullReset: boolean }> {
    const prev = this.#vaultTxs;
    const delta = await this.treeMirror.shieldedTransactionsSince(prev?.cursor ?? 0, prev?.lastSignature ?? null, this.#fromSlot);
    const matching = delta.transactions.filter((tx) => isVaultTagged(tx, vaultTag));
    const list = delta.fullReset || prev === undefined ? matching : [...prev.list, ...matching];
    this.#vaultTxs = { cursor: delta.nextCursor, lastSignature: delta.lastSignature, list };
    return { list, cursor: delta.nextCursor, lastSignature: delta.lastSignature, fullReset: delta.fullReset };
  }

  /** Every vault UTXO for this wallet's keys, spent or not. */
  async vaultUtxos(): Promise<FoundVaultUtxo[]> {
    if (!this.#usesDefaultMirror()) {
      return [...(await this.#scanVault()).utxos].sort((a, b) => a.index - b.index);
    }
    await this.#saving;
    const vault = await vaultAuthority(this.#vault.programId);
    const vaultTag = hex(vault.ownerTag());
    const prevInc = this.#inc && this.#inc.tree === this.#conn.client.tree && this.#inc.programId === this.#vault.programId ? this.#inc : undefined;
    if (prevInc && this.#inFlightVaultScans === 0) {
      const delta = await this.treeMirror.shieldedTransactionsSince(prevInc.cursor, prevInc.lastSignature, this.#fromSlot);
      const book = await this.#loadAssets(this.#vaultCache);
      const highestUsed = Math.max(0, ...this.#used, ...prevInc.utxos.map((u) => u.index), ...prevInc.oneTimeNotes.map((n) => n.index));
      if (!delta.fullReset && delta.transactions.length === 0 && prevInc.assetsFingerprint === book.fingerprint && highestUsed + VAULT_GAP_LIMIT <= prevInc.scannedThrough) {
        await this.#resolvePending();
        return [...prevInc.utxos];
      }
      if (this.#vaultTxs && !delta.fullReset && this.#vaultTxs.cursor === prevInc.cursor) {
        const matching = delta.transactions.filter((tx) => isVaultTagged(tx, vaultTag));
        this.#vaultTxs = { cursor: delta.nextCursor, lastSignature: delta.lastSignature, list: [...this.#vaultTxs.list, ...matching] };
      } else if (delta.fullReset) {
        this.#vaultTxs = { cursor: delta.nextCursor, lastSignature: delta.lastSignature, list: delta.transactions.filter((tx) => isVaultTagged(tx, vaultTag)) };
      }
    }
    this.#inFlightVaultScans++;
    try {
      const { list } = await this.#mirrorVaultTransactions(vaultTag);
      const extracted = extractVaultScanInputs(list, vaultTag);
      const { clearKeys, spent } = extracted;
      const outputs = withPublished(extracted.outputs, await this.#published());
      const book = await this.#loadAssets(this.#vaultCache);
      let scan: VaultScan;
      if (outputs.length === 0 && clearKeys.size === 0) {
        const highestUsed = Math.max(0, ...this.#used);
        scan = { utxos: [], usedIndices: [], scannedThrough: highestUsed + VAULT_GAP_LIMIT, outputs: 0, keys: 0 };
      } else {
        const address = await this.addressKey();
        const material = this.#keys.addressViewMaterial();
        try {
          this.#trialDecryptions += outputs.length;
          scan = await scanVaultOutputs({
            conn: this.#conn,
            config: this.#vault,
            assets: book.registry,
            outputs,
            spent,
            clearKeys,
            keys: {
              keypair: (index) => this.#keys.receiveKeypair(index),
              claim: (index) => this.#claim(index),
              address: { material, claim: address.claim },
            },
            knownUsed: this.#used,
            cache: this.#vaultCache,
          });
        } finally {
          material.fill(0);
        }
      }
      await this.#resolvePending();
      const fresh = scan.usedIndices.filter((index) => !this.#used.has(index));
      if (fresh.length > 0) this.#markUsed(...fresh);
      return [...scan.utxos].sort((a, b) => a.index - b.index);
    } finally {
      this.#inFlightVaultScans--;
    }
  }

  /** Payments to the reusable address with a positive amount, spent or not. */
  async addressPayments(): Promise<FoundVaultUtxo[]> {
    return (await this.vaultUtxos()).filter((utxo) => utxo.source === "address" && utxo.amount > 0n);
  }

  /**
   * A vault output this wallet created in `prepared`, sent as `signature`, as
   * a spendable UTXO, if its claim is one of this wallet's (evidence: an
   * output a sender made with its own claim).
   */
  async adoptCreatedOutput(prepared: PreparedWalletTransfer, slot: keyof typeof VAULT_SLOTS.transfer, signature: Signature): Promise<FoundVaultUtxo> {
    const output = await adoptVaultOutput({ conn: this.#conn, config: this.#vault, prepared, slot, signature, source: "request", index: 0 });
    if (hex(output.claim) === hex((await this.addressKey()).claim)) return { ...output, source: "address", index: 0, spent: false };
    for (const index of this.#used) {
      if (hex(await this.#claim(index)) === hex(output.claim)) return { ...output, source: "request", index, spent: false };
    }
    throw new B2Error("VAULT_UTXO_NOT_FOUND", "request", "this output's claim is none of this wallet's");
  }

  /** The wallet's unspent vault balance. */
  async vaultBalance(): Promise<bigint> {
    return (await this.vaultUtxos()).filter((utxo) => !utxo.spent).reduce((sum, utxo) => sum + utxo.amount, 0n);
  }

  /** Vault UTXOs addressed to the given indices, found by trial decryption. */
  async findVaultUtxos(indices: readonly number[]): Promise<FoundVaultUtxo[]> {
    return [...(await this.#scanVault(indices)).utxos];
  }

  /**
   * A vault request for key `index` (>= 1): the claim of the secret only this
   * mnemonic derives, and the key's viewing public key. The payer never
   * learns the secret. A second request at a used index throws REQUEST_INDEX_USED.
   */
  async vaultRequest(index: number): Promise<string> {
    this.#claimIndex(index);
    const request = encodeVaultRequest({ claim: await this.#claim(index), viewingPublicKey: this.#keys.receiveKeypair(index).viewingPublicKey() });
    this.#markUsed(index);
    return request;
  }

  /** A vault request at the next unused index. */
  async issueVaultRequest(): Promise<IssuedRequest> {
    await this.#ensureRecovered();
    const index = this.#nextUnused();
    return { index, request: await this.vaultRequest(index) };
  }

  #paidId(payee: VaultRequest): string {
    return hex(sha256(new Uint8Array([...payee.claim, ...payee.viewingPublicKey.toBytes()])));
  }

  /**
   * A version 2 request is paid once. Outputs no longer show the request's
   * viewing key, so only the wallet that paid it knows; an address is paid
   * any number of times.
   */
  #checkUnpaid(payee: VaultRequest): void {
    if (payee.version === VAULT_REQUEST_VERSION && this.#paid.has(this.#paidId(payee))) {
      throw new B2Error("REQUEST_ALREADY_PAID", "request", "this wallet already paid this request; ask for a new request");
    }
  }

  #recordPaid(payee: VaultRequest): void {
    if (payee.version !== VAULT_REQUEST_VERSION) return;
    this.#paid.add(this.#paidId(payee));
    this.#save();
  }

  /** Builds and checks a vault deposit to an address or a vault request without signing it. */
  async prepareVaultDeposit(payee: string, amount: bigint, options: VaultDepositOptions = {}): Promise<PreparedVaultDeposit> {
    const decoded = decodeVaultPayee(payee);
    checkAmount(amount, options.allowZeroAmount === true);
    const from = options.from ?? MAIN_WALLET_INDEX;
    const keypair = from === MAIN_WALLET_INDEX ? this.#keys.mainKeypair() : this.#keys.receiveKeypair(from);
    const spender = keypair.shieldedAddress().solanaAddress();
    const sponsor = this.#requireSponsor([], spender);
    this.#checkUnpaid(decoded);
    const account = await this.#syncOneLocally(from);
    const inputs = selectInputs(account.walletUtxos(), amount > 0n ? amount : 1n);
    const prepared = await prepareVaultDeposit({
      conn: this.#conn,
      config: this.#vault,
      sponsor,
      depositor: keypair,
      inputs,
      request: decoded,
      amount,
      forbidden: from === MAIN_WALLET_INDEX ? [] : [this.mainAddress],
    });
    this.#vaultBuilt.push(prepared.built);
    return prepared;
  }

  /** Deposits a private balance to the shared vault for an address or a vault request, which may be this wallet's own. */
  async vaultDeposit(payee: string, amount: bigint, options: VaultDepositOptions = {}): Promise<VaultDepositSent> {
    const prepared = await this.prepareVaultDeposit(payee, amount, options);
    const sent = await this.#sendVault(prepared, []);
    this.#recordPaid(decodeVaultPayee(payee));
    // The deposit landed; the depositor's notes refresh on their next sync if this one fails.
    await this.#syncOneLocally(options.from ?? MAIN_WALLET_INDEX).catch(() => undefined);
    return { ...sent, built: prepared.built, depositorView: prepared.depositorView };
  }

  /**
   * Builds and checks a transfer inside the vault without signing it: one or
   * two of this wallet's vault UTXOs, each with its own secret, into a
   * payment for `payee`, an address or a vault request (zero allowed), and a
   * change at the next unused index.
   */
  async prepareVaultTransfer(payee: string, amount: bigint, options: PrepareVaultTransferOptions = {}): Promise<PreparedWalletTransfer> {
    const decoded = decodeVaultPayee(payee);
    checkAmount(amount, true);
    const { sponsor, relay } = this.#feeRoute(options.fee, this.mainAddress, false);
    await this.#ensureRecovered();
    this.#checkUnpaid(decoded);
    const inputs = options.inputs
      ? [...options.inputs]
      : selectVaultInputs((await this.vaultUtxos()).filter((utxo) => !utxo.spent && !this.#isPending(utxo)), amount);
    this.#checkNotPending(inputs);
    if (inputs.length < 1 || inputs.length > VAULT_MAX_TRANSFER_INPUTS) {
      throw new B2Error("VAULT_INPUTS_INVALID", "request", "a transfer spends one or two vault UTXOs", { details: { inputs: inputs.length } });
    }
    if (!options.allowDuplicateInputs && inputs.length === 2 && sameUtxo(inputs[0]!, inputs[1]!)) {
      throw new B2Error("INPUTS_NOT_DISTINCT", "policy", "the two inputs are the same vault UTXO");
    }
    const assetIds = new Set(inputs.map((utxo) => utxo.assetId));
    if (assetIds.size !== 1) {
      throw new B2Error("ASSET_MISMATCH", "request", "every input of a transfer must be the same asset", {
        details: { assetIds: [...assetIds].map((id) => id.toString()) },
      });
    }
    const book = this.#assets ?? (await this.#loadAssets());
    const total = inputs.reduce((sum, utxo) => sum + utxo.amount, 0n);
    if (options.changeAmount === undefined && total < amount) {
      throw new B2Error("INSUFFICIENT_FUNDS", "request", "the inputs cannot cover this payment", {
        details: { requested: amount.toString(), inputs: total.toString() },
      });
    }
    const changeAmount = options.changeAmount ?? total - amount;
    const changeIndex = this.#nextUnused();
    const secrets = inputs.map((utxo, position) => options.secrets?.[position] ?? this.#secret(utxo));
    try {
      const prepared = await prepareVaultTransfer({
        conn: this.#conn,
        config: this.#vault,
        sponsor,
        sender: this.#keys.receiveKeypair(changeIndex),
        inputs: inputs.map((utxo, position) => ({ utxo, secret: secrets[position]! })),
        request: decoded,
        paymentAmount: amount,
        change: { claim: await this.#claim(changeIndex), amount: changeAmount },
        forbidden: [this.mainAddress],
        assets: book.registry,
        ...(options.claimOverride === undefined ? {} : { claimOverride: options.claimOverride }),
        ...(options.forgePayload === undefined ? {} : { forgePayload: options.forgePayload }),
      });
      this.#markUsed(changeIndex);
      this.#vaultBuilt.push(prepared.built);
      return {
        ...prepared,
        ...(relay ? { relay } : {}),
        change: { index: changeIndex, amount: changeAmount, utxoHash: prepared.outputHashes[VAULT_SLOTS.transfer.change]! },
        rebuild: () => this.prepareVaultTransfer(payee, amount, { ...options, inputs }),
      };
    } finally {
      secrets.forEach((secret, position) => {
        if (options.secrets?.[position] === undefined) secret.fill(0);
      });
    }
  }

  /** Pays an address or a vault request from this wallet's vault UTXOs; nothing leaves the vault and the sponsor signs alone. */
  async vaultTransfer(payee: string, amount: bigint, options: VaultTransferOptions = {}): Promise<VaultTransferSent> {
    const spent = options.inputs?.find((utxo) => utxo.spent);
    if (spent) throw new B2Error("VAULT_UTXO_SPENT", "request", "this vault UTXO was already spent", { details: { index: spent.index } });
    const prepared = await this.prepareVaultTransfer(payee, amount, options);
    const sent = await this.#sendVault(prepared, prepared.inputs);
    this.#recordPaid(decodeVaultPayee(payee));
    return { ...sent, built: prepared.built, inputs: prepared.inputs, payment: prepared.payment, change: prepared.change };
  }

  /**
   * Builds and checks a release without signing it: `amount` (the whole UTXO
   * by default) to one-time key `to`, the rest as change in the vault at the
   * next unused index.
   */
  async prepareVaultRelease(utxo: FoundVaultUtxo, options: PrepareVaultReleaseOptions = {}): Promise<PreparedWalletRelease> {
    const amount = checkAmount(options.amount ?? utxo.amount, false);
    if (amount > utxo.amount) {
      throw new B2Error("INSUFFICIENT_FUNDS", "request", "the payout exceeds the vault UTXO", {
        details: { requested: amount.toString(), held: utxo.amount.toString() },
      });
    }
    await this.#ensureRecovered();
    this.#checkNotPending([utxo]);
    if (options.to !== undefined) this.#claimIndex(options.to);
    const to = options.to ?? this.#nextUnused();
    const changeIndex = this.#nextUnused([to]);
    const recipient = this.#keys.receiveKeypair(to);
    const sponsor = this.#requireSponsor([], recipient.shieldedAddress().solanaAddress());
    const secret = options.secret ?? this.#secret(utxo);
    const change = utxo.amount - amount;
    try {
      const prepared = await prepareVaultRelease({
        conn: this.#conn,
        config: this.#vault,
        sponsor,
        sender: this.#keys.receiveKeypair(changeIndex),
        recipient,
        utxo,
        secret,
        payoutAmount: amount,
        change: { claim: await this.#claim(changeIndex), amount: change },
        forbidden: [this.mainAddress],
        ...(utxo.assetId === 1n ? {} : { assets: (this.#assets ?? (await this.#loadAssets())).registry }),
      });
      this.#markUsed(to, changeIndex);
      this.#vaultBuilt.push(prepared.built);
      const { to: _to, ...again } = options;
      return {
        ...prepared,
        payout: { index: to, amount, utxoHash: prepared.outputHashes[VAULT_SLOTS.release.payout]! },
        change: { index: changeIndex, amount: change, utxoHash: prepared.outputHashes[VAULT_SLOTS.release.change]! },
        rebuild: () => this.prepareVaultRelease(utxo, again),
      };
    } finally {
      if (options.secret === undefined) secret.fill(0);
    }
  }

  /** Releases part or all of a vault UTXO to a one-time key; the rest stays in the vault. The sponsor signs alone. */
  async vaultRelease(utxo: FoundVaultUtxo, options: VaultReleaseOptions = {}): Promise<VaultReleaseSent> {
    if (utxo.spent) {
      throw new B2Error("VAULT_UTXO_SPENT", "request", "this vault UTXO was already spent", { details: { index: utxo.index } });
    }
    const prepared = await this.prepareVaultRelease(utxo, options);
    const sent = await this.#sendVault(prepared, [utxo]);
    // The release landed; the payout is a one-time key's note, refreshed on its next sync if this one fails.
    await this.#syncOneLocally(prepared.payout.index).catch(() => undefined);
    return { ...sent, built: prepared.built, payout: prepared.payout, change: prepared.change };
  }

  /** Vault outputs handed to the helper's trial decryption so far (a wallet with a creation slot hands it none from before). */
  get trialDecryptions(): number {
    return this.#trialDecryptions;
  }

  /**
   * The balances as of the last completed sync, read without the network:
   * what a returning wallet shows at once (none for a new wallet). Assets
   * other than SOL appear once a sync has read the registry.
   */
  knownBalances(): AssetBalance[] {
    const totals = new Map<bigint, bigint>();
    for (const utxo of this.#inc?.utxos ?? []) {
      if (utxo.spent || this.#isPending(utxo)) continue;
      totals.set(utxo.assetId, (totals.get(utxo.assetId) ?? 0n) + utxo.amount);
    }
    const out: AssetBalance[] = [];
    for (const [assetId, amount] of totals) {
      const info = this.#assets?.byId(assetId);
      if (info) out.push({ asset: assetName(info), amount, decimals: info.decimals });
      else if (assetId === SOL_ASSET_ID) out.push({ asset: SOL, amount, decimals: 9 });
    }
    return out.sort((a, b) => (a.asset === SOL ? -1 : b.asset === SOL ? 1 : String(a.asset).localeCompare(String(b.asset))));
  }

  /** Unspent vault balances per asset, in base units, from the seed and the scan alone. */
  async balances(): Promise<AssetBalance[]> {
    const utxos = await this.vaultUtxos();
    const book = this.#assets!;
    const totals = new Map<bigint, bigint>();
    for (const utxo of utxos) {
      if (utxo.spent) continue;
      totals.set(utxo.assetId, (totals.get(utxo.assetId) ?? 0n) + utxo.amount);
    }
    return [...totals.entries()]
      .map(([assetId, amount]) => {
        const info = book.byId(assetId);
        if (!info) throw new B2Error("ASSET_UNSUPPORTED", "request", "scanned an asset the pool no longer lists", { details: { assetId: assetId.toString() } });
        return { asset: assetName(info), amount, decimals: info.decimals };
      })
      .sort((a, b) => (a.asset === SOL ? -1 : b.asset === SOL ? 1 : String(a.asset).localeCompare(String(b.asset))));
  }

  /**
   * History from the seed and public chain data alone, classified from facts
   * in this order: a transaction that spends the wallet's coins is an
   * "unshield" if it has a public withdrawal, else "sent", for its inputs
   * minus change; any other own output is a "shield" if its transaction has a
   * public deposit (whoever made it), else "received". The public leg is read
   * from the vault instruction of each vault-tagged transaction, all of which
   * are fetched (and cached). A send's recipient is not recovered.
   */
  async history(): Promise<HistoryEntry[]> {
    const utxos = await this.vaultUtxos();
    const book = this.#assets!;
    let tagged: readonly { slot: bigint; eventIndex?: number; txSignature: Signature; nullifiers: readonly Uint8Array[] }[];
    if (this.#usesDefaultMirror()) {
      const tip = this.treeMirror.listedCount;
      if (this.#inc && this.#inc.cursor === tip && (!this.#vaultTxs || this.#vaultTxs.cursor < tip)) tagged = this.#inc.vaultTagged;
      else if (this.#vaultTxs && this.#vaultTxs.cursor === tip) tagged = this.#vaultTxs.list;
      else {
        const vault = await vaultAuthority(this.#vault.programId);
        tagged = (await this.#mirrorVaultTransactions(hex(vault.ownerTag()))).list;
      }
    } else {
      tagged = await vaultTaggedTransactions(this.#conn, this.#vault);
    }
    const spent = new Set(utxos.map((utxo) => hex(utxo.nullifier)));
    const received = new Set(utxos.map((utxo) => utxo.signature));
    // Only this wallet's transactions: the rest of the pool's are never read.
    const ordered = [...tagged]
      .filter((tx) => received.has(tx.txSignature) || tx.nullifiers.some((nullifier) => spent.has(hex(nullifier))))
      .sort((a, b) => (a.slot < b.slot ? -1 : a.slot > b.slot ? 1 : (a.eventIndex ?? 0) - (b.eventIndex ?? 0)));
    const signatures = [...new Set(ordered.map((tx) => tx.txSignature))];
    const raw = await readRawTransactions(this.#conn, this.#transactions, signatures);
    const legsOf = (signature: string) => {
      const tx = raw.get(signature);
      const instruction = tx?.instructions.find((entry) => tx.accountKeys[entry.programIdIndex] === this.#vault.programId);
      if (!tx || !instruction) return [];
      const accounts = instruction.accounts.map((index) => tx.accountKeys[index]!);
      return decodeVaultInstruction(new Uint8Array(base58Bytes(instruction.data)), { universal: usesVaultUniversal(this.#vault) }).interfaceTransfers.map((leg) => ({
        leg,
        counterparty: settlementCounterparty(leg, accounts) as Address | undefined,
      }));
    };
    const name = (assetId: bigint): AssetName => {
      const info = book.byId(assetId);
      if (!info) throw new B2Error("ASSET_UNSUPPORTED", "request", "scanned an asset the pool no longer lists", { details: { assetId: assetId.toString() } });
      return assetName(info);
    };
    const entries: HistoryEntry[] = [];
    const seen = new Set<string>();
    for (const tx of ordered) {
      if (seen.has(tx.txSignature)) continue;
      seen.add(tx.txSignature);
      const nullifiers = new Set(tx.nullifiers.map((nullifier) => hex(nullifier)));
      const inputs = utxos.filter((utxo) => nullifiers.has(hex(utxo.nullifier)));
      const outputs = utxos.filter((utxo) => utxo.signature === tx.txSignature);
      const legs = legsOf(tx.txSignature);
      if (inputs.length > 0) {
        const amount = inputs.reduce((sum, utxo) => sum + utxo.amount, 0n) - outputs.reduce((sum, utxo) => sum + utxo.amount, 0n);
        const withdrawal = legs.find(({ leg }) => leg.kind === "solWithdrawal" || leg.kind === "splWithdrawal");
        if (withdrawal) {
          entries.push({ direction: "unshield", asset: name(inputs[0]!.assetId), amount, signature: tx.txSignature, ...(withdrawal.counterparty ? { counterparty: withdrawal.counterparty } : {}) });
        } else if (amount > 0n) {
          entries.push({ direction: "sent", asset: name(inputs[0]!.assetId), amount, signature: tx.txSignature });
        }
        continue;
      }
      const deposit = legs.find(({ leg }) => leg.kind === "solDeposit" || leg.kind === "splDeposit");
      for (const output of outputs) {
        if (output.amount === 0n) continue;
        entries.push(
          deposit
            ? { direction: "shield", asset: name(output.assetId), amount: output.amount, signature: tx.txSignature, ...(deposit.counterparty ? { counterparty: deposit.counterparty } : {}) }
            : { direction: "received", asset: name(output.assetId), amount: output.amount, signature: tx.txSignature },
        );
      }
    }
    return entries;
  }

  /** Shield `amount` of `asset` from a public account into this wallet's reusable address. */
  async shield(options: ShieldOptions): Promise<VaultSent & { amount: bigint; asset: AssetInfo }> {
    const amount = checkAmount(options.amount, false);
    const book = await this.#loadAssets();
    const asset = await checkMint(this.#conn, book, options.asset);
    const from = await settlementAccount(options.from.address, asset);
    const sponsor = options.sponsor ? this.#feeRoute({ sponsor: options.sponsor }, this.mainAddress, false).sponsor : this.#requireSponsor([], this.mainAddress);
    if (sponsor.address === options.from.address && !(options.payFeeFromSource && options.sponsor)) {
      throw new B2Error("SPONSOR_IS_PARTICIPANT", "request", "the sponsor must be a separate keypair");
    }
    const payee = decodeVaultPayee(await this.address());
    const build = () =>
      prepareVaultShield({
        conn: this.#conn,
        config: this.#vault,
        sponsor,
        source: options.from,
        assets: book.registry,
        asset,
        from,
        amount,
        request: payee,
        forbidden: [this.mainAddress],
      });
    const prepared = await build();
    this.#vaultBuilt.push(prepared.built);
    const sent = await this.#sendVault({ ...prepared, rebuild: build }, []);
    return { ...sent, built: prepared.built, amount, asset };
  }

  /**
   * A private transfer of `amount` of `asset` to a `b2:` address or request.
   * The asset comes from the registry the sync read; no request names it.
   */
  async send(options: SendOptions): Promise<VaultTransferSent> {
    if (typeof options.to !== "string" || !options.to.startsWith(REQUEST_PREFIX)) {
      throw new B2Error("USE_UNSHIELD", "request", "send a public Solana address with unshield, not send");
    }
    const amount = checkAmount(options.amount, true);
    await this.#ensureRecovered();
    const utxos = await this.vaultUtxos();
    const asset = this.#assets!.get(options.asset);
    const candidates = utxos.filter((utxo) => !utxo.spent && !this.#isPending(utxo) && utxo.assetId === asset.assetId);
    return this.vaultTransfer(options.to, amount, { inputs: selectVaultInputs(candidates, amount), ...(options.fee ? { fee: options.fee } : {}) });
  }

  /** Unshield `amount` of `asset` to a public Solana account (its ATA for a mint). */
  async unshield(options: UnshieldOptions): Promise<VaultSent & { amount: bigint; asset: AssetInfo; recipient: Address }> {
    const amount = checkAmount(options.amount, false);
    await this.#ensureRecovered();
    const utxos = await this.vaultUtxos();
    const book = this.#assets!;
    const asset = await checkMint(this.#conn, book, options.asset);
    // An unshield spends exactly one vault UTXO: the smallest that covers the payout and the B2 fee.
    const fee = unshieldFee(this.#vault, amount);
    const utxo = utxos
      .filter((entry) => !entry.spent && !this.#isPending(entry) && entry.assetId === asset.assetId && entry.amount >= amount + fee)
      .sort((a, b) => (a.amount < b.amount ? -1 : a.amount > b.amount ? 1 : 0))[0];
    if (!utxo) {
      throw new B2Error("INSUFFICIENT_FUNDS", "request", "no single vault UTXO covers this unshield", { details: { requested: amount.toString(), fee: fee.toString() } });
    }
    const changeIndex = this.#nextUnused();
    const { sponsor, relay } = this.#feeRoute(options.fee, options.to, true);
    const secret = this.#secret(utxo);
    try {
      const changeClaim = await this.#claim(changeIndex);
      const build = () =>
        prepareVaultUnshield({
          conn: this.#conn,
          config: this.#vault,
          sponsor,
          sender: this.#keys.receiveKeypair(changeIndex),
          assets: book.registry,
          asset,
          utxo,
          secret,
          payoutAmount: amount,
          change: { claim: changeClaim, amount: utxo.amount - amount - fee },
          to: options.to,
          forbidden: [this.mainAddress],
          ...(options.feeViewingPublicKey ? { feeViewingPublicKey: options.feeViewingPublicKey } : {}),
        });
      const prepared = await build();
      this.#markUsed(changeIndex);
      this.#vaultBuilt.push(prepared.built);
      return { ...(await this.#sendVault({ ...prepared, rebuild: build, ...(relay ? { relay } : {}) }, [utxo])), built: prepared.built, amount, asset, recipient: options.to };
    } finally {
      secret.fill(0);
    }
  }

  /**
   * Drops secrets. Callers that use a file state store should `await wallet.flush()`
   * before tearing the store down; destroy itself cannot block on I/O.
   */
  async flush(): Promise<void> {
    await this.#saving;
  }

  destroy(): void {
    this.#accounts.clear();
    this.#claims.clear();
    this.#vaultCache.found.clear();
    this.#vaultCache.tried.clear();
    this.#vaultCache.recognized.clear();
    this.#addressKey = undefined;
    this.#assets = undefined;
    this.#inc = undefined;
    this.#vaultTxs = undefined;
    this.#keys.destroy();
  }
}
