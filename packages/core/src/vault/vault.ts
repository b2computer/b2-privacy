// The vault client, following zolana sdk-tests/timelock-escrow/typescript/
// escrow.ts at cli-v0.10.0 (Apache-2.0). The program transaction builder and
// the program prover come from `vault-prover` (native) where escrow.ts uses
// the program's wasm module, which `zolana zk compile --skip-wasm` omits.

import { SOL_MINT, type ShieldedKeypair, type WalletUtxo } from "@heliuslabs/spr";
import { NullifierKeyProofAuthority } from "@heliuslabs/spr/client";
import {
  SHIELDED_POOL_CPI_AUTHORITY,
  SOL_INTERFACE,
  TransactWithdrawal,
  encodeTransactInstructionData,
  type TransactInstructionData,
} from "@heliuslabs/spr/interface";
import { bytes32, bytes64, randomBlinding, ViewingKey, X25519PublicKey } from "@heliuslabs/spr/keypair";
import {
  ProgramOwner,
  ShieldedPda,
  bindProgramTransaction,
  toProgramWalletUtxo,
  transactCpiAccounts,
  type ProgramTransaction,
} from "@heliuslabs/spr/program";
import {
  AssetRegistry,
  EncryptedScheme,
  SppProofInputs,
  createExternalData,
  decodeConfidential,
  decodeOutputData,
  type IndexedShieldedTransaction,
  type ProofOutputUtxo,
} from "@heliuslabs/spr/transaction";
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  assertIsTransactionWithBlockhashLifetime,
  compileTransaction,
  createTransactionMessage,
  getAddressDecoder,
  getAddressEncoder,
  getBase58Encoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getProgramDerivedAddress,
  getPublicKeyFromAddress,
  getSignatureFromTransaction,
  isSignerRole,
  isWritableRole,
  partiallySignTransactionMessageWithSigners,
  pipe,
  sendTransactionWithoutConfirmingFactory,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  verifySignature,
  type AccountMeta,
  type AccountSignerMeta,
  type Address,
  type Instruction,
  type Signature,
  type SignatureBytes,
  type TransactionSigner,
} from "@solana/kit";
import type { TransactionSubmitter } from "../relay.js";
import { getCreateAssociatedTokenAccountInstructionAsync } from "@heliuslabs/spr/instructions";
import { assetName, settlementAccount, type AssetBook, type AssetInfo, type AssetName } from "../assets.js";
import { DEPOSIT_TAG, RELEASE_TAG, TRANSFER_TAG } from "./layout.js";
import * as settlement from "b2-settlement-crypto";
import { assertLocalProver, mirrorFor, parseShieldedTransactions, proveWithMirror, rootsStillInHistory, type ProofRoots } from "../mirror.js";
import { rawRecordFrom, readRawTransactions, type RpcTransaction } from "../rawtx.js";
import type { VaultReads } from "../reads.js";
import { MemoryTransactionCache } from "../txcache.js";
import type { TransactionCache } from "../txcache.js";
import type { B2Connection } from "../connection.js";
import { B2Error, describeCause, simulationLogs, type B2ErrorCode } from "../errors.js";
import type { VaultRequest } from "../request.js";
import { callVaultHelper, DEFAULT_VAULT_ARTIFACTS, type VaultArtifacts } from "./helper.js";

export const VAULT_PROGRAM_ID = address("793brjEpE1QmwpK9FxuxNfVdNEzmEdii4ao7FBZ12TPE");
export const VAULT_PDA_SEED = "vault";
/** The deposit's vault output. */
export const VAULT_OUTPUT_SLOT = 1;
/** Output positions of each vault instruction. */
export const VAULT_SLOTS = Object.freeze({
  deposit: Object.freeze({ change: 0, vault: 1 }),
  release: Object.freeze({ payout: 0, change: 1 }),
  transfer: Object.freeze({ payment: 0, change: 1 }),
});
/** Recovery stops after this many consecutive unused indices. */
export const VAULT_GAP_LIMIT = 20;
/** A transfer spends at most this many vault UTXOs. */
export const VAULT_MAX_TRANSFER_INPUTS = 2;
const TRANSACT_COMPUTE_UNIT_LIMIT = 1_400_000;
const LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 64 * 1024 * 1024;
const VIEWING_KEY_LENGTH = 33;
/** Plaintext offset of the amount: it follows the u64 asset id. */
const AMOUNT_OFFSET = 8;

const addressDecoder = getAddressDecoder();
const addressEncoder = getAddressEncoder();

/** About 60 s of status polls before a submission counts as dropped. */
/** Status polls (every STATUS_POLL_MS) before the outcome counts as unknown; past the blockhash's lifetime on localnet. */
const SEND_STATUS_POLLS = 480;
const STATUS_POLL_MS = 250;
/** Consecutive failed status reads after which the outcome counts as unknown. */
const STATUS_READ_FAILURES = 12;

export interface VaultConfig {
  readonly programId: Address;
  readonly artifacts: VaultArtifacts;
  /**
   * The vault state account of a `mainnet-beta` program (its deposit caps):
   * deposits and releases then name it last. Absent for the localnet program.
   */
  readonly stateAccount?: Address;
  /**
   * The program runs vault_universal (lock notes, the config account, the
   * unshield with the B2 fee). Without it: true unless a state account is
   * named (the mainnet beta). The mainnet program after the S5c upgrade has
   * both a state account and vault_universal.
   */
  readonly universal?: boolean;
  /**
   * Raw transactions the tree mirror replays; the wallet passes the cache its
   * history uses, so both share one. The connection's in-memory cache when absent.
   */
  readonly transactionCache?: TransactionCache;
}

export const DEFAULT_VAULT_CONFIG: VaultConfig = Object.freeze({
  programId: VAULT_PROGRAM_ID,
  artifacts: DEFAULT_VAULT_ARTIFACTS,
});

export type VaultCircuit = "deposit" | "release" | "transfer1" | "transfer2" | "vault_universal" | "shield" | "unshield";

/**
 * Whether the program runs vault_universal and the unshield with the B2 fee:
 * `universal` when set; otherwise every program without a state account (the
 * mainnet beta keeps transfer1, transfer2 and the unshield without a fee).
 */
export const usesVaultUniversal = (config: VaultConfig): boolean => config.universal ?? config.stateAccount === undefined;

export const VAULT_CONFIG_SEED = "config";
/** Tag of the instruction that creates or updates the config account (3 is the mainnet state account's INIT_STATE). */
export const INIT_CONFIG_TAG = 4;
/** Tag of the instruction that sets adjustable pool limits (`max_shield_lamports`, `max_total_lamports`) on the config account. */
export const SET_LIMITS_TAG = 5;
/** Default pool limits while the config account is v1 (before `SET_LIMITS` is called). */
export const DEFAULT_MAX_SHIELD_LAMPORTS = 1_000_000_000n;
export const DEFAULT_MAX_TOTAL_LAMPORTS = 25_000_000_000n;
/** The B2 fee on an unshield, in basis points of the payout. */
export const UNSHIELD_FEE_BPS = 25n;

/** The B2 fee an unshield of `payout` pays the treasury: `ceil(payout · 25 / 10000)`, none on the mainnet beta. */
export function unshieldFee(config: VaultConfig, payout: bigint): bigint {
  return usesVaultUniversal(config) ? (payout * UNSHIELD_FEE_BPS + 9_999n) / 10_000n : 0n;
}

/** The program's config account (vault_universal builds): it holds `TREASURY_OWNER` and (v2) pool limits. */
export async function vaultConfigPda(programId: Address): Promise<Address> {
  const [pda] = await getProgramDerivedAddress({ programAddress: programId, seeds: [VAULT_CONFIG_SEED] });
  return pda;
}

const treasuryOwners = new Map<string, Promise<Uint8Array>>();

function validConfigBytes(data: Uint8Array): boolean {
  return (data.length === 40 && data[0] === 1) || (data.length === 56 && data[0] === 2);
}

/** `TREASURY_OWNER` from the program's config account, read once per process (only the upgrade authority can change it). */
export function readTreasuryOwner(conn: B2Connection, config: VaultConfig): Promise<Uint8Array> {
  const key = config.programId;
  let owner = treasuryOwners.get(key);
  if (!owner) {
    owner = (async () => {
      const account = await vaultConfigPda(config.programId);
      const { value } = await conn.client.solanaRpc.getAccountInfo(account, { encoding: "base64", commitment: "confirmed" }).send();
      if (!value) throw new B2Error("TRANSACTION_NOT_FOUND", "network", "the vault config account does not exist");
      const data = new Uint8Array(getBase64Encoder().encode(value.data[0]));
      if (!validConfigBytes(data)) throw new B2Error("TRANSACTION_NOT_FOUND", "network", "the vault config account is not the program's");
      return data.slice(8, 40);
    })();
    treasuryOwners.set(key, owner);
    owner.catch(() => treasuryOwners.delete(key));
  }
  return owner;
}

/** On-chain pool limits from the config account (v1 defaults to 1 SOL / 25 SOL; v2 holds the limits set by `SET_LIMITS`). */
export async function readVaultLimits(conn: B2Connection, config: VaultConfig): Promise<{ readonly maxShieldLamports: bigint; readonly maxTotalLamports: bigint }> {
  const account = await vaultConfigPda(config.programId);
  const { value } = await conn.client.solanaRpc.getAccountInfo(account, { encoding: "base64", commitment: "confirmed" }).send();
  if (!value) return { maxShieldLamports: DEFAULT_MAX_SHIELD_LAMPORTS, maxTotalLamports: DEFAULT_MAX_TOTAL_LAMPORTS };
  const data = new Uint8Array(getBase64Encoder().encode(value.data[0]));
  if (data.length === 40 && data[0] === 1) {
    return { maxShieldLamports: DEFAULT_MAX_SHIELD_LAMPORTS, maxTotalLamports: DEFAULT_MAX_TOTAL_LAMPORTS };
  }
  if (data.length === 56 && data[0] === 2) {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    return { maxShieldLamports: view.getBigUint64(40, true), maxTotalLamports: view.getBigUint64(48, true) };
  }
  throw new B2Error("TRANSACTION_NOT_FOUND", "network", "the vault config account is not the program's");
}

const BPF_LOADER_UPGRADEABLE = address("BPFLoaderUpgradeab1e11111111111111111111111");

/** The program's ProgramData account (upgradeable loader), which names its upgrade authority. */
export async function vaultProgramDataAddress(programId: Address): Promise<Address> {
  const [pda] = await getProgramDerivedAddress({ programAddress: BPF_LOADER_UPGRADEABLE, seeds: [addressEncoder.encode(programId)] });
  return pda;
}

/** Creates or updates a program's config account with `treasuryOwner`; only the program's upgrade authority may sign, and it pays the rent. */
export async function vaultInitConfigInstruction(programId: Address, authority: TransactionSigner, treasuryOwner: Uint8Array): Promise<Instruction> {
  return {
    programAddress: programId,
    accounts: [
      signerMeta(authority, AccountRole.WRITABLE_SIGNER),
      { address: await vaultConfigPda(programId), role: AccountRole.WRITABLE },
      { address: SYSTEM_PROGRAM, role: AccountRole.READONLY },
      { address: await vaultProgramDataAddress(programId), role: AccountRole.READONLY },
    ],
    data: concat(Uint8Array.of(INIT_CONFIG_TAG), bytes32(treasuryOwner)),
  };
}

/** Sets `maxShieldLamports` and `maxTotalLamports` on the config account (reallocing v1 -> v2 if needed); signed by the upgrade authority. */
export async function vaultSetLimitsInstruction(
  programId: Address,
  authority: TransactionSigner,
  limits: Readonly<{ maxShieldLamports: bigint; maxTotalLamports: bigint }>,
): Promise<Instruction> {
  const payload = new Uint8Array(17);
  payload[0] = SET_LIMITS_TAG;
  const view = new DataView(payload.buffer);
  view.setBigUint64(1, limits.maxShieldLamports, true);
  view.setBigUint64(9, limits.maxTotalLamports, true);
  return {
    programAddress: programId,
    accounts: [
      signerMeta(authority, AccountRole.WRITABLE_SIGNER),
      { address: await vaultConfigPda(programId), role: AccountRole.WRITABLE },
      { address: SYSTEM_PROGRAM, role: AccountRole.READONLY },
      { address: await vaultProgramDataAddress(programId), role: AccountRole.READONLY },
    ],
    data: payload,
  };
}

/** A key share or key secret's point `s·Base8`, x then y (32 bytes each, big-endian). */
export async function lockPoint(_config: VaultConfig, scalar: Uint8Array): Promise<Uint8Array> {
  const value = settlement.fromBytes32(scalar);
  if (scalar.length !== 32 || value >= settlement.SHARE_BOUND) throw new B2Error("BUILD_FAILED", "request", "a key share or key secret is below 2^250");
  return settlement.bjToBytes64(settlement.bjBaseMul(value));
}

/** A lock note's opening: points x then y (64 bytes), slots, the refund owner's claim and the fee. */
export interface VaultLockTerms {
  readonly claimantShare: Uint8Array;
  readonly claimantKey: Uint8Array;
  readonly refunderShare: Uint8Array;
  readonly refunderKey: Uint8Array;
  readonly codeHash: Uint8Array;
  readonly refundSlot: bigint;
  readonly lateClaimSlot: bigint;
  readonly refundOwner: Uint8Array;
  readonly feeBps: number;
}

/** The claim of a lock note with these terms. */
export async function lockHash(_config: VaultConfig, terms: VaultLockTerms): Promise<Uint8Array> {
  await settlement.ready();
  return settlement.lockOwner({
    claimantShare: settlement.bjFromBytes64(terms.claimantShare),
    claimantKey: settlement.bjFromBytes64(terms.claimantKey),
    refunderShare: settlement.bjFromBytes64(terms.refunderShare),
    refunderKey: settlement.bjFromBytes64(terms.refunderKey),
    codeHash: settlement.fromBytes32(terms.codeHash),
    refundSlot: terms.refundSlot,
    lateClaimSlot: terms.lateClaimSlot,
    refundOwner: settlement.fromBytes32(terms.refundOwner),
    feeBps: terms.feeBps,
  });
}

/** Decodes a reveal's R; with the secret of the key it was made to, also unmasks the share (unchecked). */
export async function openReveal(_config: VaultConfig, reveal: Uint8Array, secret?: Uint8Array): Promise<{ valid: boolean; share?: Uint8Array }> {
  await settlement.ready();
  const opened = settlement.unmaskReveal(reveal, secret ? settlement.fromBytes32(secret) : undefined);
  return { valid: opened.valid, ...(opened.share !== undefined ? { share: settlement.toBytes32(opened.share) } : {}) };
}

/** Spending a lock note by one of its paths; the transfer's one input is the note. */
export interface VaultLockSpend {
  readonly path: "claim" | "lateClaim" | "refund";
  readonly terms: VaultLockTerms;
  /** s_c, or s_r on a refund. */
  readonly share: Uint8Array;
  /** w, for a claim. */
  readonly code?: Uint8Array;
  /** k; random when absent. */
  readonly nonce?: Uint8Array;
}

export interface CompressedProgramProof {
  readonly a: Uint8Array;
  readonly b: Uint8Array;
  readonly c: Uint8Array;
}

/** The one PDA every vault UTXO is owned by. */
export function vaultAuthority(programId: Address): Promise<ProgramOwner> {
  return ProgramOwner.find([VAULT_PDA_SEED], programId);
}

/** The vault PDA and the bump each vault instruction names. */
export async function vaultPda(programId: Address): Promise<{ address: Address; bump: number }> {
  const [pda, bump] = await getProgramDerivedAddress({ programAddress: programId, seeds: [VAULT_PDA_SEED] });
  return { address: pda, bump };
}

/** `Poseidon(TAG_CLAIM, secret)`, computed by the circuit's own code. */
export async function vaultClaim(config: VaultConfig, secret: Uint8Array): Promise<Uint8Array> {
  const response = (await callVaultHelper(config.artifacts, "claim", { secret })) as { claim: Uint8Array };
  return new Uint8Array(response.claim);
}

/** The program circuit's proof, from the native helper; verified with the program's key. */
export async function proveProgram(
  config: VaultConfig,
  circuit: VaultCircuit,
  transaction: Pick<ProgramTransaction, "proofInputs" | "publicHash">,
): Promise<{ proof: CompressedProgramProof; proveMs: number }> {
  const response = (await callVaultHelper(config.artifacts, "prove", {
    circuit,
    proofInputs: transaction.proofInputs,
    publicHash: transaction.publicHash,
  })) as { a: Uint8Array; b: Uint8Array; c: Uint8Array; proveMs: number };
  return { proof: { a: response.a, b: response.b, c: response.c }, proveMs: response.proveMs };
}

/** A vault output's one-time key: R, which its message publishes, and V', the key it is encrypted to. */
export interface OnetimeKey {
  readonly slot: number;
  readonly r: Uint8Array;
  readonly key: Uint8Array;
}

interface BoundVault {
  readonly transaction: ProgramTransaction;
  /** One per vault output, in slot order. */
  readonly onetimeKeys: readonly OnetimeKey[];
  /** A vault_universal transfer's reveal (R, c). */
  readonly reveal?: Uint8Array;
}

function bindVault(config: VaultConfig, op: "deposit" | "release" | "transfer" | "shield" | "unshield", assets: AssetRegistry) {
  return async (body: Record<string, unknown>, sender: Uint8Array, payer: string): Promise<BoundVault> => {
    // The SDK reduces a builder's error to a sanitized cause; keep the helper's own.
    let helperError: B2Error | undefined;
    let onetimeKeys: OnetimeKey[] = [];
    let reveal: Uint8Array | undefined;
    const build = bindProgramTransaction(
      async (inputs: Record<string, unknown>, senderBytes: Uint8Array, payerAddress: string) => {
        try {
          const {
            onetimeKeys: keys,
            reveal: revealed,
            ...response
          } = (await callVaultHelper(config.artifacts, op, { ...inputs, sender: senderBytes, payer: payerAddress })) as Record<string, unknown> & {
            onetimeKeys: readonly { slot: number | bigint; r: Uint8Array; key: Uint8Array }[];
            reveal?: Uint8Array;
          };
          if (revealed !== undefined) reveal = new Uint8Array(revealed);
          onetimeKeys = keys
            .map((entry) => Object.freeze({ slot: Number(entry.slot), r: new Uint8Array(entry.r), key: new Uint8Array(entry.key) }))
            .sort((a, b) => a.slot - b.slot);
          return response;
        } catch (error) {
          if (error instanceof B2Error) helperError = error;
          throw error;
        }
      },
      { assets },
    );
    try {
      const transaction = await build(body, sender, payer);
      return { transaction, onetimeKeys, ...(reveal ? { reveal } : {}) };
    } catch (error) {
      if (helperError) throw helperError;
      throw new B2Error("BUILD_FAILED", "sdk", describeCause(error), { cause: error });
    }
  };
}

/**
 * Evidence only: what a forged payload claims. The ciphertext is AES-CTR, so
 * XOR-ing it changes the decrypted field and nothing else: `amount` flips the
 * amount's low bit; `assetId` makes the payload name that asset id while the
 * commitment keeps the real one.
 */
export type PayloadForgery = "amount" | Readonly<{ assetId: bigint }>;

/** Plaintext offsets: asset id (u64 LE), then amount (u64 LE). */
const ASSET_ID_OFFSET = 0;

function forgedPayload(data: Uint8Array, forgery: PayloadForgery, realAssetId: bigint): Uint8Array {
  const frame = decodeOutputData(data);
  const copy = new Uint8Array(data);
  const start = data.length - frame.body.length + VIEWING_KEY_LENGTH;
  if (forgery === "amount") {
    copy[start + AMOUNT_OFFSET] = (copy[start + AMOUNT_OFFSET] ?? 0) ^ 1;
    return copy;
  }
  const xor = realAssetId ^ forgery.assetId;
  for (let byte = 0; byte < 8; byte++) copy[start + ASSET_ID_OFFSET + byte] = (copy[start + ASSET_ID_OFFSET + byte] ?? 0) ^ Number((xor >> BigInt(byte * 8)) & 0xffn);
  return copy;
}

/**
 * The privacy proof's inputs with one message per vault output, in slot
 * order, each the vault PDA's tag and the output's R. The external-data hash
 * the proof binds covers the messages.
 */
async function withOnetimeMessages(
  config: VaultConfig,
  inputs: SppProofInputs,
  onetimeKeys: readonly OnetimeKey[],
  forge?: Readonly<{ slot: number; forgery: PayloadForgery; realAssetId: bigint }>,
): Promise<SppProofInputs> {
  const viewTag = bytes32(new Uint8Array(addressEncoder.encode((await vaultPda(config.programId)).address)));
  const external = inputs.externalData;
  const outputs = external.outputs.map((output, slot) =>
    slot === forge?.slot && output.data !== undefined ? { ...output, data: forgedPayload(output.data, forge.forgery, forge.realAssetId) } : output,
  );
  return new SppProofInputs({
    payer: inputs.payer,
    inputUtxos: inputs.inputUtxos,
    outputs: inputs.outputs,
    externalData: createExternalData({ ...external, outputs, messages: onetimeKeys.map((entry) => ({ viewTag, data: entry.r })) }),
    blindingSeed: inputs.blindingSeed,
    outputTreeId: inputs.outputTreeId,
    cacheAccounts: inputs.cacheAccounts,
  });
}

function concat(...parts: readonly Uint8Array[]): Uint8Array {
  const bytes = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

function proofBytes(proof: CompressedProgramProof): Uint8Array {
  return concat(bytes32(proof.a), bytes64(proof.b), bytes32(proof.c));
}

function signerMeta(
  account: TransactionSigner,
  role: AccountRole.READONLY_SIGNER | AccountRole.WRITABLE_SIGNER,
): AccountSignerMeta {
  return { address: account.address, role, signer: account };
}

interface InstructionInput {
  readonly programId: Address;
  readonly conn: B2Connection;
  readonly sponsor: TransactionSigner;
  readonly proof: CompressedProgramProof;
  readonly transact: TransactInstructionData;
  /** `VaultConfig.stateAccount`: appended to a deposit's or release's accounts. */
  readonly stateAccount?: Address | undefined;
}

/** A vault_universal transfer's arguments after the bump: the reveal, then the slot bound (u64 LE). */
export interface UniversalTransferArgs {
  readonly reveal: Uint8Array;
  readonly slotBound: bigint;
}

function universalArgs(args: UniversalTransferArgs): Uint8Array {
  if (args.reveal.length !== 64) throw new B2Error("BUILD_FAILED", "sdk", "a reveal is 64 bytes");
  const slot = new Uint8Array(8);
  new DataView(slot.buffer).setBigUint64(0, args.slotBound, true);
  return concat(args.reveal, slot);
}

/** A shield's or unshield's public leg: the asset, the public account, and for a shield its signer. */
export interface PublicLeg {
  readonly asset: AssetInfo;
  /** The token account or SOL account the leg settles with. */
  readonly account: Address;
  /** A shield's source owner, who signs; absent for an unshield. */
  readonly source?: TransactionSigner;
}

/**
 * A deposit leg's settlement group (`InterfaceTransfer::settlement_account_count`):
 * SOL `sol_interface, source`; SPL `mint, spl_interface, token_authority,
 * user_token_account, token_program`.
 */
function checkedTokenProgram(asset: AssetInfo): Address {
  if (asset.tokenProgram === null) throw new B2Error("ASSET_UNSUPPORTED", "request", "the mint's token program was not checked", { details: { mint: asset.mint } });
  return asset.tokenProgram;
}

function depositSettlement(leg: PublicLeg & { source: TransactionSigner }): AccountMeta[] {
  if (leg.asset.splInterface === null) {
    return [
      { address: SOL_INTERFACE, role: AccountRole.WRITABLE },
      signerMeta(leg.source, AccountRole.WRITABLE_SIGNER),
    ];
  }
  return [
    { address: leg.asset.mint, role: AccountRole.READONLY },
    { address: leg.asset.splInterface, role: AccountRole.WRITABLE },
    signerMeta(leg.source, AccountRole.READONLY_SIGNER),
    { address: leg.account, role: AccountRole.WRITABLE },
    { address: checkedTokenProgram(leg.asset), role: AccountRole.READONLY },
  ];
}

function withdrawal(leg: PublicLeg) {
  return leg.asset.splInterface === null
    ? TransactWithdrawal.sol({ recipient: leg.account })
    : TransactWithdrawal.spl({ mint: leg.asset.mint, splTokenInterface: leg.asset.splInterface, recipientTokenAccount: leg.account, tokenProgram: checkedTokenProgram(leg.asset) });
}

/**
 * Instruction data: tag, the instruction's own arguments ending in the vault
 * bump, then the privacy program's transact data. Accounts: the vault
 * program's own, then the privacy program's CPI list with the vault PDA last.
 */
async function programTransact(
  input: InstructionInput,
  tag: number,
  args: Uint8Array,
  accounts: readonly AccountMeta[],
  ownerSigners: readonly TransactionSigner[],
  leg?: Readonly<{ deposit?: PublicLeg & { source: TransactionSigner }; withdrawal?: PublicLeg }>,
  afterBump: Uint8Array = new Uint8Array(),
  withConfigForState = false,
): Promise<Instruction> {
  const pda = await vaultPda(input.programId);
  const sppAccounts = await transactCpiAccounts({
    payer: input.sponsor,
    inputTree: input.conn.client.tree,
    outputTree: input.conn.client.tree,
    ownerSigners,
    data: input.transact,
    signerPdas: [pda.address],
    ...(leg?.withdrawal ? { withdrawal: withdrawal(leg.withdrawal) } : {}),
  });
  const state: AccountMeta[] =
    input.stateAccount !== undefined && (tag === DEPOSIT_TAG || tag === RELEASE_TAG)
      ? [
          { address: input.stateAccount, role: AccountRole.WRITABLE },
          ...(tag === DEPOSIT_TAG && withConfigForState ? [{ address: await vaultConfigPda(input.programId), role: AccountRole.READONLY }] : []),
        ]
      : [];
  return {
    programAddress: input.programId,
    accounts: [...accounts, ...sppAccounts, ...(leg?.deposit ? depositSettlement(leg.deposit) : []), ...state],
    data: concat(Uint8Array.of(tag), args, Uint8Array.of(pda.bump), afterBump, encodeTransactInstructionData(input.transact)),
  };
}

/** The sponsor, then on a vault_universal build the config account. */
async function sponsorAccounts(input: InstructionInput, universal: boolean): Promise<AccountMeta[]> {
  const sponsor = signerMeta(input.sponsor, AccountRole.WRITABLE_SIGNER);
  return universal ? [sponsor, { address: await vaultConfigPda(input.programId), role: AccountRole.READONLY }] : [sponsor];
}

/** Tag of the `mainnet-beta` program's instruction that creates its vault state account. */
export const INIT_STATE_TAG = 3;
const SYSTEM_PROGRAM = address("11111111111111111111111111111111");

/** Creates a `mainnet-beta` program's vault state account; `payer` pays its rent. Made once. */
export function vaultInitStateInstruction(programId: Address, payer: TransactionSigner, stateAccount: Address): Instruction {
  return {
    programAddress: programId,
    accounts: [signerMeta(payer, AccountRole.WRITABLE_SIGNER), { address: stateAccount, role: AccountRole.WRITABLE }, { address: SYSTEM_PROGRAM, role: AccountRole.READONLY }],
    data: Uint8Array.of(INIT_STATE_TAG),
  };
}

/** The SOL a `mainnet-beta` vault holds by its own count: shields minus unshields, in lamports. */
export async function readVaultTotal(conn: B2Connection, stateAccount: Address): Promise<bigint> {
  const { value } = await conn.client.solanaRpc.getAccountInfo(stateAccount, { encoding: "base64", commitment: "confirmed" }).send();
  if (!value) throw new B2Error("TRANSACTION_NOT_FOUND", "network", "the vault state account does not exist");
  const data = new Uint8Array(getBase64Encoder().encode(value.data[0]));
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(8, true);
}

/** Deposit: the depositor signs as owner of the spent UTXOs; the sponsor pays. */
export function vaultDepositInstruction(
  input: InstructionInput & Readonly<{ depositor: TransactionSigner; viewingPublicKey: X25519PublicKey }>,
): Promise<Instruction> {
  return programTransact(
    input,
    DEPOSIT_TAG,
    concat(proofBytes(input.proof), input.viewingPublicKey.toBytes()),
    [signerMeta(input.depositor, AccountRole.READONLY_SIGNER)],
    [input.depositor],
  );
}

/** Release: the sponsor is the only signer; the program signs for the vault PDA. */
export function vaultReleaseInstruction(input: InstructionInput): Promise<Instruction> {
  return programTransact(input, RELEASE_TAG, proofBytes(input.proof), [signerMeta(input.sponsor, AccountRole.WRITABLE_SIGNER)], []);
}

/**
 * Transfer inside the vault: the sponsor is the only signer; the program
 * signs for the vault PDA. A vault_universal transfer (`universal`) also
 * names the config account and carries the reveal and the slot bound.
 */
export async function vaultTransferInstruction(input: InstructionInput & Readonly<{ universal?: UniversalTransferArgs }>): Promise<Instruction> {
  const accounts = await sponsorAccounts(input, input.universal !== undefined);
  return programTransact(input, TRANSFER_TAG, proofBytes(input.proof), accounts, [], undefined, input.universal ? universalArgs(input.universal) : undefined);
}

/**
 * Shield, the deposit instruction with a public deposit leg: the sponsor
 * pays, the leg's source signs for its account, the program signs for the
 * vault PDA, which owns the reserved address. No one-time key in the
 * arguments: those 33 bytes are zero.
 */
export function vaultShieldInstruction(input: InstructionInput & Readonly<{ leg: PublicLeg & { source: TransactionSigner }; universal?: boolean }>): Promise<Instruction> {
  return programTransact(
    input,
    DEPOSIT_TAG,
    concat(proofBytes(input.proof), new Uint8Array(VIEWING_KEY_LENGTH)),
    [signerMeta(input.sponsor, AccountRole.WRITABLE_SIGNER)],
    [],
    { deposit: input.leg },
    new Uint8Array(),
    input.universal === true,
  );
}

/**
 * Unshield, the release instruction with a public withdrawal leg: the sponsor
 * is the only signer. With the B2 fee (`universal`) it names the config account.
 */
export async function vaultUnshieldInstruction(input: InstructionInput & Readonly<{ leg: PublicLeg; universal?: boolean }>): Promise<Instruction> {
  return programTransact(input, RELEASE_TAG, proofBytes(input.proof), await sponsorAccounts(input, input.universal === true), [], { withdrawal: input.leg });
}

/** A vault transaction as checked before signing. */
export interface VaultBuilt {
  readonly kind: "vault-deposit" | "vault-release" | "vault-transfer" | "vault-shield" | "vault-unshield";
  readonly vaultCircuit: VaultCircuit;
  readonly programId: Address;
  readonly feePayer: Address;
  readonly signers: readonly Address[];
  readonly accounts: readonly Readonly<{ address: Address; signer: boolean; writable: boolean }>[];
  readonly circuit: TransactInstructionData["circuit"];
  readonly interfaceTransfers: readonly unknown[];
  readonly outputOwnerTags: readonly Address[];
  readonly nullifiers: readonly Uint8Array[];
  readonly instructionDataLength: number;
  readonly messageSize: number;
  readonly programProveMs: number;
  readonly sppProveMs: number;
  /** Every field of the transact instruction data; none of them is an asset. */
  readonly transactFields: readonly string[];
  signature: Signature | undefined;
}

export interface PreparedVaultTransaction {
  readonly kind: VaultBuilt["kind"];
  /**
   * Builds the same transaction again (fresh proofs); set by the wallet. A
   * submission whose roots left the history before it landed is rebuilt and
   * resubmitted once.
   */
  readonly rebuild?: () => Promise<PreparedVaultTransaction>;
  /** Submits in place of the RPC (the fee relay); `feePayer` is then the relay's. */
  readonly relay?: TransactionSubmitter;
  /** Sent ahead of `instruction` in the same transaction: creating an unshield's token account. */
  readonly preInstructions?: readonly Instruction[];
  readonly instruction: Instruction;
  readonly transact: TransactInstructionData;
  readonly feePayer: TransactionSigner;
  readonly programProof: CompressedProgramProof;
  readonly built: VaultBuilt;
  /** Commitments of the outputs, in slot order. */
  readonly outputHashes: readonly Uint8Array[];
  /** The one-time key of each vault output, in slot order. */
  readonly onetimeKeys: readonly OnetimeKey[];
}

function policy(code: B2ErrorCode, message: string, details?: Record<string, unknown>): B2Error {
  return new B2Error(code, "policy", message, details === undefined ? {} : { details });
}

/**
 * The fail-closed checks before signing: no public leg, the vault program,
 * the sponsor as fee payer, exactly the expected signers, exactly two
 * outputs that name only the expected owners, and no forbidden address.
 */
async function inspect(
  input: Readonly<{
    kind: VaultBuilt["kind"];
    vaultCircuit: VaultCircuit;
    config: VaultConfig;
    conn: B2Connection;
    instruction: Instruction;
    transact: TransactInstructionData;
    feePayer: TransactionSigner;
    expectedSigners: readonly Address[];
    /** The owner tag each output must carry, in slot order. */
    outputTags: readonly Address[];
    /** One per vault output, in slot order. */
    onetimeKeys: readonly OnetimeKey[];
    /** The one public leg a shield or unshield carries; nothing else may have one. */
    leg?: Readonly<{ isDeposit: boolean; amount: bigint; asset: AssetInfo; account: Address }>;
    forbidden: readonly Address[];
    programProveMs: number;
    sppProveMs: number;
  }>,
): Promise<VaultBuilt> {
  const { transact, instruction } = input;
  if (instruction.programAddress !== input.config.programId) {
    throw policy("SIGNER_POLICY_VIOLATION", "the instruction must target the vault program");
  }
  if (input.leg === undefined ? transact.interfaceTransfers.length !== 0 : transact.interfaceTransfers.length !== 1) {
    throw policy("PUBLIC_LEG_FORBIDDEN", "only a shield or an unshield carries a public leg, and exactly one");
  }
  if (input.leg) {
    const [actual] = transact.interfaceTransfers;
    const spl = input.leg.asset.splInterface !== null;
    const kind = `${spl ? "spl" : "sol"}${input.leg.isDeposit ? "Deposit" : "Withdrawal"}`;
    const metas = instruction.accounts ?? [];
    if (actual?.kind !== kind || actual.amount !== input.leg.amount || !metas.some((meta) => meta.address === input.leg!.account) || (spl && !metas.some((meta) => meta.address === input.leg!.asset.mint))) {
      throw policy("PUBLIC_LEG_FORBIDDEN", "the public leg is not the one asked for", { expected: kind, actual: actual?.kind });
    }
  }
  const metas = instruction.accounts ?? [];
  if (metas.some((meta) => "lookupTableAddress" in meta)) {
    throw policy("LOOKUP_TABLE_FORBIDDEN", "address lookup tables are not used");
  }
  const accounts = metas.map((meta) => ({ address: meta.address, signer: isSignerRole(meta.role), writable: isWritableRole(meta.role) }));
  const feePayer = input.feePayer.address;
  const signers = [...new Set([feePayer, ...accounts.filter((account) => account.signer).map((account) => account.address)])];
  const expected = new Set(input.expectedSigners);
  if (signers.length !== expected.size || !signers.every((signer) => expected.has(signer))) {
    throw policy("SIGNER_POLICY_VIOLATION", "unexpected signers", { signers, expected: [...expected] });
  }
  if (transact.outputs.length !== input.outputTags.length) {
    throw policy("OWNER_TAG_MISMATCH", "a vault transaction has exactly two outputs", { outputs: transact.outputs.length });
  }
  const outputOwnerTags: Address[] = [];
  for (const [slot, output] of transact.outputs.entries()) {
    if (output.ownerTag.kind !== "inline") {
      throw policy("OWNER_TAG_MISMATCH", "an output tag points at a transaction account");
    }
    const tag = addressDecoder.decode(output.ownerTag.value);
    if (tag !== input.outputTags[slot]) {
      throw policy("OWNER_TAG_MISMATCH", "an output names an unexpected owner", { slot, tag });
    }
    outputOwnerTags.push(tag);
  }
  // Every vault output shows its own one-time key and carries its R; no static key.
  const pda = (await vaultPda(input.config.programId)).address;
  const vaultSlots = outputOwnerTags.flatMap((tag, slot) => (tag === pda ? [slot] : []));
  const keys = input.onetimeKeys;
  if (keys.length !== vaultSlots.length || transact.messages.length !== keys.length) {
    throw policy("ONETIME_KEY_MISMATCH", "every vault output needs one one-time key and one message", {
      vaultOutputs: vaultSlots.length,
      keys: keys.length,
      messages: transact.messages.length,
    });
  }
  for (const [position, entry] of keys.entries()) {
    const message = transact.messages[position]!;
    const data = transact.outputs[entry.slot]?.data;
    const shown = data === undefined ? undefined : decodeOutputData(data).body.subarray(0, VIEWING_KEY_LENGTH);
    if (
      entry.slot !== vaultSlots[position] ||
      addressDecoder.decode(message.viewTag) !== pda ||
      hex(message.data) !== hex(entry.r) ||
      shown === undefined ||
      hex(shown) !== hex(entry.key)
    ) {
      throw policy("ONETIME_KEY_MISMATCH", "a vault output does not show its one-time key or carry its R", { slot: entry.slot });
    }
  }
  for (const forbidden of input.forbidden) {
    if (signers.includes(forbidden) || accounts.some((account) => account.address === forbidden) || outputOwnerTags.includes(forbidden)) {
      throw policy("MAIN_WALLET_FORBIDDEN", "a forbidden address appears in the vault transaction");
    }
  }
  const { value: lifetime } = await input.conn.client.solanaRpc.getLatestBlockhash().send();
  const messageSize = compileTransaction(
    pipe(
      createTransactionMessage({ version: 1 }),
      (draft) => setTransactionMessageFeePayerSigner(input.feePayer, draft),
      (draft) => setTransactionMessageLifetimeUsingBlockhash(lifetime, draft),
      (draft) => appendTransactionMessageInstructions([instruction], draft),
    ),
  ).messageBytes.length;
  return {
    kind: input.kind,
    vaultCircuit: input.vaultCircuit,
    programId: input.config.programId,
    feePayer,
    signers,
    accounts,
    circuit: transact.circuit,
    interfaceTransfers: [...transact.interfaceTransfers],
    outputOwnerTags,
    nullifiers: transact.inputs.map((entry) => entry.nullifierHash),
    instructionDataLength: instruction.data?.length ?? 0,
    messageSize,
    programProveMs: input.programProveMs,
    sppProveMs: input.sppProveMs,
    transactFields: Object.keys(transact).sort(),
    signature: undefined,
  };
}

async function timed<T>(run: () => Promise<T>): Promise<[T, number]> {
  const started = performance.now();
  const value = await run();
  return [value, performance.now() - started];
}

/** The roots each locally proved transaction was built on, for the expiry check before a resubmission. */
const builtOn = new WeakMap<TransactInstructionData, ProofRoots>();

export function proofRootsOf(transact: TransactInstructionData): ProofRoots | undefined {
  return builtOn.get(transact);
}

/**
 * The privacy pool's proof. By default from the tree mirror (no request names
 * the coin); with the connection's test-only `indexerProofs`, the prover
 * fetches proof data from the indexer as before milestone 7.
 */
async function proveSpp(
  conn: B2Connection,
  proofInputs: Parameters<B2Connection["client"]["proveTransact"]>[0],
  keys: readonly (ShieldedPda | ShieldedKeypair)[],
  config: VaultConfig = DEFAULT_VAULT_CONFIG,
): Promise<[TransactInstructionData, number]> {
  await assertLocalProver(conn);
  if (conn.indexerProofs === true) {
    try {
      return await timed(() => conn.client.proveTransact(proofInputs, keys as Parameters<B2Connection["client"]["proveTransact"]>[1]));
    } catch (cause) {
      throw new B2Error("PROVE_FAILED", "prover", describeCause(cause), { cause });
    }
  }
  const authority = new NullifierKeyProofAuthority(await keys[0]!.nullifierKey(), conn.client.proofService);
  try {
    const [proved, ms] = await timed(() => proveWithMirror(conn, mirrorFor(conn, config.artifacts, config.transactionCache), proofInputs, authority));
    builtOn.set(proved.transact, proved.roots);
    return [proved.transact, ms];
  } finally {
    authority.destroy();
  }
}

/** Proves the privacy side of a spend of vault UTXOs: the PDA's nullifier secret is 0. */
async function proveVaultSpend(
  conn: B2Connection,
  config: VaultConfig,
  bound: BoundVault,
  sender: ShieldedKeypair,
  vault: ProgramOwner,
  forge?: Readonly<{ slot: number; forgery: PayloadForgery; realAssetId: bigint }>,
) {
  const pda = ShieldedPda.withViewingKey(vault.pda, ProgramOwner.nullifierKey(), sender.viewingKey());
  try {
    return await proveSpp(conn, await withOnetimeMessages(config, bound.transaction.transaction.encryptWithKeys(sender), bound.onetimeKeys, forge), [pda], config);
  } finally {
    pda.destroy();
  }
}

/** What only the depositor knows about its deposit: enough to recognize its vault UTXO's spend. */
export interface DepositorView {
  readonly utxoHash: Uint8Array;
  readonly blinding: Uint8Array;
  readonly amount: bigint;
  readonly changeBlinding: Uint8Array;
  readonly blindingSeed: Uint8Array;
}

export interface PreparedVaultDeposit extends PreparedVaultTransaction {
  readonly depositorView: DepositorView;
}

export async function prepareVaultDeposit(
  input: Readonly<{
    conn: B2Connection;
    config: VaultConfig;
    sponsor: TransactionSigner;
    depositor: ShieldedKeypair;
    inputs: readonly WalletUtxo[];
    request: VaultRequest;
    amount: bigint;
    forbidden: readonly Address[];
  }>,
): Promise<PreparedVaultDeposit> {
  const { conn, config, depositor } = input;
  const client = conn.client;
  const assets = new AssetRegistry();
  const vault = await vaultAuthority(config.programId);
  const depositorSigner = depositor.toSolanaSigner();
  const blindingSeed = randomBlinding();
  const bound = await bindVault(config, "deposit", assets)(
    {
      blindingSeed,
      outputTreeId: client.treeId,
      inputs: input.inputs.map((utxo) =>
        toProgramWalletUtxo(utxo, { nullifierPublicKey: depositor.nullifierPublicKey(), treeId: client.treeId, assets }),
      ),
      amount: input.amount,
      claim: input.request.claim,
      recipientViewingPubkey: input.request.viewingPublicKey.toBytes(),
    },
    depositor.shieldedAddress().toBytes(),
    input.sponsor.address,
  );
  const { transaction, onetimeKeys } = bound;
  const vaultKey = onetimeKeys.find((entry) => entry.slot === VAULT_SLOTS.deposit.vault);
  if (!vaultKey) throw new B2Error("BUILD_FAILED", "sdk", "the deposit's vault output has no one-time key");
  const { proof, proveMs } = await proveProgram(config, "deposit", transaction);
  const vaultOutput = transaction.transaction.outputs[VAULT_SLOTS.deposit.vault];
  const changeOutput = transaction.transaction.outputs[VAULT_SLOTS.deposit.change];
  const vaultHash = transaction.transaction.outputHashes[VAULT_SLOTS.deposit.vault];
  if (!vaultOutput || !vaultHash || !changeOutput) throw new B2Error("BUILD_FAILED", "sdk", "the deposit has no vault output");
  const [transact, sppProveMs] = await proveSpp(conn, await withOnetimeMessages(config, transaction.transaction.encryptWithKeys(depositor), onetimeKeys), [depositor], config);
  const instruction = await vaultDepositInstruction({
    programId: config.programId,
    conn,
    sponsor: input.sponsor,
    depositor: depositorSigner,
    proof,
    viewingPublicKey: X25519PublicKey.fromBytes(vaultKey.key),
    transact,
    stateAccount: config.stateAccount,
  });
  const vaultTag = addressDecoder.decode(vault.ownerTag());
  const built = await inspect({
    kind: "vault-deposit",
    vaultCircuit: "deposit",
    config,
    conn,
    instruction,
    transact,
    feePayer: input.sponsor,
    expectedSigners: [input.sponsor.address, depositorSigner.address],
    outputTags: [depositor.shieldedAddress().solanaAddress(), vaultTag],
    onetimeKeys,
    forbidden: input.forbidden,
    programProveMs: proveMs,
    sppProveMs,
  });
  return {
    kind: "vault-deposit",
    instruction,
    transact,
    feePayer: input.sponsor,
    programProof: proof,
    built,
    outputHashes: transaction.transaction.outputHashes.map((hash) => new Uint8Array(hash)),
    onetimeKeys,
    depositorView: {
      utxoHash: new Uint8Array(vaultHash),
      blinding: new Uint8Array(vaultOutput.blinding),
      amount: vaultOutput.amount,
      changeBlinding: new Uint8Array(changeOutput.blinding),
      blindingSeed: new Uint8Array(blindingSeed),
    },
  };
}

/** A vault UTXO this wallet can spend: found by the vault tag, decrypted, commitment and claim checked. */
export interface FoundVaultUtxo {
  /** Paid to the wallet's reusable address, or to index key `index` (a request or a change). */
  readonly source: "address" | "request";
  /** The index whose viewing key found it and whose secret spends it; 0 for the address. */
  readonly index: number;
  /** The pool's asset id: 1 for SOL, the registry's for a mint. */
  readonly assetId: bigint;
  readonly utxoHash: Uint8Array;
  readonly leafIndex: bigint;
  readonly amount: bigint;
  readonly claim: Uint8Array;
  readonly nullifier: Uint8Array;
  readonly spent: boolean;
  readonly signature: Signature;
  /** The UTXO in the form the program transaction builders take. */
  readonly walletUtxo: Readonly<Record<string, unknown>>;
  /** Its R and the one-time key it is encrypted to, both public. */
  readonly r: Uint8Array;
  readonly onetimeKey: Uint8Array;
}

/** A vault UTXO and the secret that spends it. */
export interface VaultSpend {
  readonly utxo: FoundVaultUtxo;
  readonly secret: Uint8Array;
}

/** The terms of a vault output this transaction creates. */
export interface VaultOutputTerms {
  readonly claim: Uint8Array;
  readonly amount: bigint;
  /**
   * The viewing key (33 bytes) the output is encrypted to instead of the
   * sender's: a B2 fee to the treasury, which then finds it by its own scan.
   */
  readonly viewingPublicKey?: Uint8Array;
}

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/** A vault output as the scan tries it: R from its message, the key it shows, its ciphertext, and its transaction's public key material. */
export interface VaultScanOutput {
  readonly signature: Signature;
  readonly slotIndex: number;
  readonly r: Uint8Array;
  readonly key: Uint8Array;
  readonly txViewingPk: Uint8Array;
  readonly salt: Uint8Array;
  readonly ciphertext: Uint8Array;
  readonly utxoHash: ReturnType<typeof bytes32>;
  readonly leafIndex: bigint;
}

/** The keys a scan tries: the wallet derives keypair and claim on demand. */
export interface VaultScanKeys {
  keypair(index: number): ShieldedKeypair;
  claim(index: number): Promise<Uint8Array>;
  /** The reusable address: the seed-derived viewing material and the claim. */
  readonly address?: Readonly<{ material: Uint8Array; claim: Uint8Array }> | undefined;
}

/** What a wallet keeps between scans: accepted UTXOs, and the keys each output was already tried with. */
export interface VaultScanCache {
  readonly found: Map<string, Omit<FoundVaultUtxo, "spent">>;
  readonly tried: Map<string, Set<string>>;
  /** Keys that recognized some output, accepted or not. */
  readonly recognized: Set<string>;
}

export function createVaultScanCache(): VaultScanCache {
  return { found: new Map(), tried: new Map(), recognized: new Set() };
}

export interface VaultScan {
  readonly utxos: readonly FoundVaultUtxo[];
  /** Indices some output was made for: vault UTXOs and change by one-time key, payouts by their key. */
  readonly usedIndices: readonly number[];
  /** The highest index the scan derived. */
  readonly scannedThrough: number;
  /** Vault outputs on chain, and keys tried on them. */
  readonly outputs: number;
  readonly keys: number;
}

const ADDRESS_KEY = "address";

export const isVaultTagged = (tx: IndexedShieldedTransaction, tag: string): boolean =>
  tx.outputSlots.some((slot) => hex(slot.viewTag) === tag) || tx.messages.some((message) => hex(message.viewTag) === tag);

const tagged = isVaultTagged;

/**
 * The tree mirror as the source of vault reads: every transaction of the
 * pool's tree from standard RPC, checked against the tree account, its
 * events rebuilt locally by the pool's parser. Nothing asks for a tag.
 */
export const MIRROR_READS: VaultReads = Object.freeze({
  async treeTransactions(conn, config) {
    return (await mirrorFor(conn, config.artifacts, config.transactionCache).shieldedTransactions()).transactions;
  },
  async vaultTransactions(conn, config) {
    const tag = hex((await vaultAuthority(config.programId)).ownerTag());
    return (await MIRROR_READS.treeTransactions(conn, config)).filter((tx) => tagged(tx, tag));
  },
  async transaction(conn, config, signature) {
    const records = await readRawTransactions(conn, config.transactionCache ?? new MemoryTransactionCache(), [signature]);
    return (await parseShieldedTransactions(conn, config.artifacts, [records.get(signature)!]))[0]!;
  },
} satisfies VaultReads);

let defaultReads: VaultReads | undefined;

/** Test only: the vault reads of every connection that sets none (undefined: the tree mirror). */
export function setDefaultVaultReads(reads: VaultReads | undefined): void {
  defaultReads = reads;
}

/** The connection's vault reads: the tree mirror unless a test set another source. */
export function vaultReads(conn: B2Connection): VaultReads {
  return conn.vaultReads ?? defaultReads ?? MIRROR_READS;
}

/** Every transaction tagged with the vault PDA, in chain order, picked locally from the tree's transactions. */
export async function vaultTaggedTransactions(conn: B2Connection, config: VaultConfig): Promise<IndexedShieldedTransaction[]> {
  return [...(await vaultReads(conn).vaultTransactions(conn, config))];
}

/**
 * Reads every transaction tagged with the vault PDA and tries each vault
 * output against the wallet's keys: the address and the given indices, or
 * the address and i = 1, 2, … until `gapLimit` consecutive indices find
 * nothing. A key recognizes an output when the one-time key it derives from
 * the output's R is the key the output shows; the helper then decrypts it.
 * An output is accepted only if its decrypted fields recompute to its
 * commitment and its claim is the key's. Its requests are the tree
 * mirror's chain-wide reads, the same for every wallet.
 */
/** Extracts scannable vault outputs, clear payout/change keys and nullifiers from vault-tagged transactions. */
export function extractVaultScanInputs(
  transactions: readonly IndexedShieldedTransaction[],
  vaultTag: string,
): { outputs: VaultScanOutput[]; clearKeys: Set<string>; spent: Set<string> } {
  const outputs: VaultScanOutput[] = [];
  /** Keys the other outputs of vault transactions show in the clear: payouts and deposit change. */
  const clearKeys = new Set<string>();
  for (const tx of transactions) {
    if (tx.txViewingPublicKey === undefined || tx.salt === undefined) continue;
    const rs = tx.messages.filter((message) => hex(message.viewTag) === vaultTag).map((message) => message.data);
    const vaultOutputs: Omit<VaultScanOutput, "r">[] = [];
    for (const [slotIndex, slot] of tx.outputSlots.entries()) {
      let frame: ReturnType<typeof decodeOutputData>;
      try {
        frame = decodeOutputData(slot.payload);
      } catch {
        continue;
      }
      if (frame.encoding !== "encrypted" || frame.scheme !== EncryptedScheme.confidential || frame.body.length <= VIEWING_KEY_LENGTH) continue;
      const key = frame.body.slice(0, VIEWING_KEY_LENGTH);
      if (hex(slot.viewTag) !== vaultTag) {
        clearKeys.add(hex(key));
        continue;
      }
      vaultOutputs.push({
        signature: tx.txSignature,
        slotIndex,
        key,
        txViewingPk: tx.txViewingPublicKey.toBytes(),
        salt: tx.salt,
        ciphertext: frame.body.slice(VIEWING_KEY_LENGTH),
        utxoHash: bytes32(new Uint8Array(slot.outputContext.hash)),
        leafIndex: slot.outputContext.leafIndex,
      });
    }
    // The program refuses a vault transaction without exactly one R per vault output.
    if (rs.length !== vaultOutputs.length) continue;
    vaultOutputs.forEach((output, position) => {
      const r = rs[position]!;
      if (r.length === VIEWING_KEY_LENGTH) outputs.push({ ...output, r });
    });
  }
  const spent = new Set(transactions.flatMap((tx) => tx.nullifiers.map((nullifier) => hex(nullifier))));
  return { outputs, clearKeys, spent };
}

export async function scanVault(
  input: Readonly<{
    conn: B2Connection;
    config: VaultConfig;
    keys: VaultScanKeys;
    /** Every mint the pool accepts; without it only SOL UTXOs are kept. */
    assets?: AssetRegistry;
    indices?: readonly number[];
    gapLimit?: number;
    /** Indices known used without an output (issued requests): the gap restarts after them. */
    knownUsed?: ReadonlySet<number>;
    cache?: VaultScanCache;
  }>,
): Promise<VaultScan> {
  const vault = await vaultAuthority(input.config.programId);
  const vaultTag = hex(vault.ownerTag());
  const transactions = await vaultTaggedTransactions(input.conn, input.config);
  const { outputs, clearKeys, spent } = extractVaultScanInputs(transactions, vaultTag);
  return scanVaultOutputs({ ...input, outputs, spent, clearKeys });
}

/**
 * The wallet's scan over given vault outputs: helper `scan` (recognize, then
 * decrypt), then each match accepted only if its fields recompute to its
 * commitment and its claim is the key's. `scanVault` feeds it the chain's
 * outputs; tests feed it crafted ones.
 */
export async function scanVaultOutputs(
  input: Readonly<{
    conn: B2Connection;
    config: VaultConfig;
    keys: VaultScanKeys;
    assets?: AssetRegistry;
    outputs: readonly VaultScanOutput[];
    /** Nullifiers already on chain. */
    spent?: ReadonlySet<string>;
    /** Keys that vault transactions show in the clear. */
    clearKeys?: ReadonlySet<string>;
    indices?: readonly number[];
    /** With `indices`: also try the address key. */
    withAddress?: boolean;
    gapLimit?: number;
    knownUsed?: ReadonlySet<number>;
    cache?: VaultScanCache;
  }>,
): Promise<VaultScan> {
  const { conn, config, keys, outputs } = input;
  const cache = input.cache ?? createVaultScanCache();
  const assets = input.assets ?? new AssetRegistry();
  const vault = await vaultAuthority(config.programId);
  const owner = vault.publicKey().toBytes();
  const nullifierPubkey = ProgramOwner.nullifierPublicKey();
  const clearKeys = input.clearKeys ?? new Set<string>();

  const tried = (output: VaultScanOutput): Set<string> => {
    const id = hex(output.utxoHash);
    let set = cache.tried.get(id);
    if (!set) cache.tried.set(id, (set = new Set()));
    return set;
  };
  const scanned = new Set<string>();
  const nullifierKey = ProgramOwner.nullifierKey();
  const accept = async (output: VaultScanOutput, keyId: string, bytes: Uint8Array): Promise<void> => {
    let plaintext: ReturnType<typeof decodeConfidential>;
    let mint: Address;
    try {
      plaintext = decodeConfidential(bytes);
      mint = assets.resolve(plaintext.assetId);
    } catch {
      return;
    }
    const candidate = {
      utxo: {
        owner,
        asset: { asset: mint, assetId: plaintext.assetId },
        amount: plaintext.amount,
        blinding: plaintext.blinding,
        data: { records: [...plaintext.data.records()] },
      },
      nullifierPubkey,
      utxoHash: output.utxoHash,
      nullifier: nullifierKey.nullifier(output.utxoHash, plaintext.blinding),
      treeId: conn.client.treeId,
      leafIndex: output.leafIndex,
    };
    // The helper recomputes the commitment from the decrypted fields and the data hash from the terms.
    let decoded: { utxo: Record<string, unknown>; claim: Uint8Array };
    try {
      decoded = (await callVaultHelper(config.artifacts, "vaultUtxo", { utxo: candidate })) as typeof decoded;
    } catch (error) {
      // The helper answered that the output does not check out: a rejection. A helper that could not answer is an error.
      if (error instanceof B2Error && typeof error.details?.["code"] === "string") return;
      throw error;
    }
    const index = keyId === ADDRESS_KEY ? 0 : Number(keyId);
    const claim = keyId === ADDRESS_KEY ? keys.address!.claim : await keys.claim(index);
    if (hex(decoded.claim) !== hex(claim)) return;
    cache.found.set(hex(output.utxoHash), {
      source: keyId === ADDRESS_KEY ? "address" : "request",
      index,
      assetId: plaintext.assetId,
      utxoHash: output.utxoHash,
      leafIndex: output.leafIndex,
      amount: plaintext.amount,
      claim: new Uint8Array(decoded.claim),
      nullifier: new Uint8Array(candidate.nullifier),
      signature: output.signature,
      walletUtxo: decoded.utxo,
      r: new Uint8Array(output.r),
      onetimeKey: new Uint8Array(output.key),
    });
  };
  const tryKeys = async (indices: readonly number[], withAddress: boolean): Promise<void> => {
    const batch: { id: string; key: Record<string, unknown> }[] = [];
    if (withAddress && keys.address) batch.push({ id: ADDRESS_KEY, key: { kind: "material", secret: keys.address.material } });
    for (const index of indices) batch.push({ id: String(index), key: { kind: "x25519", secret: keys.keypair(index).viewingKey().secretBytes() } });
    for (const entry of batch) scanned.add(entry.id);
    const pending = outputs.filter((output) => !cache.found.has(hex(output.utxoHash)) && batch.some((entry) => !tried(output).has(entry.id)));
    if (batch.length === 0 || pending.length === 0) return;
    const response = (await callVaultHelper(config.artifacts, "scan", {
      keys: batch.map((entry) => entry.key),
      outputs: pending.map((output) => ({
        r: output.r,
        key: output.key,
        txViewingPk: output.txViewingPk,
        salt: output.salt,
        slot: output.slotIndex,
        ciphertext: output.ciphertext,
      })),
    })) as { matches: readonly { output: number | bigint; key: number | bigint; plaintext: Uint8Array }[] };
    const matches = new Map<number, { entry: (typeof batch)[number]; plaintext: Uint8Array }[]>();
    for (const match of response.matches) {
      const position = Number(match.output);
      matches.set(position, [...(matches.get(position) ?? []), { entry: batch[Number(match.key)]!, plaintext: new Uint8Array(match.plaintext) }]);
    }
    // An output is marked tried only once it has been checked: a scan running meanwhile tries it itself
    // instead of skipping it, and a check that throws leaves it untried.
    for (const [position, output] of pending.entries()) {
      for (const { entry, plaintext } of matches.get(position) ?? []) {
        cache.recognized.add(entry.id);
        await accept(output, entry.id, plaintext);
      }
      for (const entry of batch) tried(output).add(entry.id);
    }
  };

  let scannedThrough = 0;
  const used = (index: number) => cache.recognized.has(String(index)) || clearKeys.has(hex(keys.keypair(index).viewingPublicKey().toBytes()));
  try {
    if (input.indices) {
      await tryKeys(input.indices, input.withAddress === true);
      scannedThrough = Math.max(0, ...input.indices);
    } else {
      const gapLimit = input.gapLimit ?? VAULT_GAP_LIMIT;
      await tryKeys(
        Array.from({ length: gapLimit }, (_, offset) => offset + 1),
        true,
      );
      scannedThrough = gapLimit;
      for (;;) {
        let highest = 0;
        for (let index = 1; index <= scannedThrough; index++) if (used(index) || input.knownUsed?.has(index)) highest = index;
        if (scannedThrough - highest >= gapLimit) break;
        const next = Array.from({ length: highest + gapLimit - scannedThrough }, (_, offset) => scannedThrough + offset + 1);
        await tryKeys(next, false);
        scannedThrough = highest + gapLimit;
      }
    }
  } finally {
    nullifierKey.destroy();
  }

  const spent = input.spent ?? new Set<string>();
  const found = [...cache.found.values()].filter((entry) => scanned.has(entry.source === "address" ? ADDRESS_KEY : String(entry.index)));
  const usedIndices: number[] = [];
  for (let index = 1; index <= scannedThrough; index++) if (scanned.has(String(index)) && used(index)) usedIndices.push(index);
  return {
    utxos: found.map((entry) => ({ ...entry, spent: spent.has(hex(entry.nullifier)) })),
    usedIndices,
    scannedThrough,
    outputs: outputs.length,
    keys: scanned.size,
  };
}

/**
 * A vault output this wallet created, as the creator knows it: its fields
 * from the program transaction, its leaf from the landed transaction. The
 * helper checks it against its commitment like any found UTXO.
 */
export async function adoptVaultOutput(
  input: Readonly<{
    conn: B2Connection;
    config: VaultConfig;
    prepared: PreparedVaultTransfer;
    slot: keyof typeof VAULT_SLOTS.transfer;
    signature: Signature;
    source: FoundVaultUtxo["source"];
    index: number;
  }>,
): Promise<Omit<FoundVaultUtxo, "spent">> {
  const slotIndex = VAULT_SLOTS.transfer[input.slot];
  const output = input.prepared.created[slotIndex];
  const onetime = input.prepared.onetimeKeys.find((entry) => entry.slot === slotIndex);
  const utxoHash = input.prepared.outputHashes[slotIndex];
  if (!output || !onetime || !utxoHash) throw new B2Error("VAULT_UTXO_NOT_FOUND", "request", "the transfer has no such output");
  const slot = (await vaultReads(input.conn).transaction(input.conn, input.config, input.signature))
    .flatMap((transaction) => transaction.outputSlots)
    .find((entry) => hex(new Uint8Array(entry.outputContext.hash)) === hex(utxoHash));
  if (!slot) throw new B2Error("VAULT_UTXO_NOT_FOUND", "request", "the transaction does not hold this output");
  const vault = await vaultAuthority(input.config.programId);
  const nullifierKey = ProgramOwner.nullifierKey();
  try {
    const nullifier = new Uint8Array(nullifierKey.nullifier(bytes32(utxoHash), output.blinding));
    const decoded = (await callVaultHelper(input.config.artifacts, "vaultUtxo", {
      utxo: {
        utxo: {
          owner: vault.publicKey().toBytes(),
          asset: { asset: output.mint?.asset ?? SOL_MINT, assetId: output.mint?.assetId ?? new AssetRegistry().assetId(SOL_MINT) },
          amount: output.amount,
          blinding: output.blinding,
          data: { records: [...output.data.records()] },
        },
        nullifierPubkey: ProgramOwner.nullifierPublicKey(),
        utxoHash: bytes32(utxoHash),
        nullifier,
        treeId: input.conn.client.treeId,
        leafIndex: slot.outputContext.leafIndex,
      },
    })) as { utxo: Record<string, unknown>; claim: Uint8Array };
    const mint = output.mint?.asset ?? SOL_MINT;
    const assetId = output.mint?.assetId ?? new AssetRegistry().assetId(SOL_MINT);
    return {
      source: input.source,
      index: input.index,
      assetId,
      utxoHash: new Uint8Array(utxoHash),
      leafIndex: slot.outputContext.leafIndex,
      amount: output.amount,
      claim: new Uint8Array(decoded.claim),
      nullifier,
      signature: input.signature,
      walletUtxo: decoded.utxo,
      r: new Uint8Array(onetime.r),
      onetimeKey: new Uint8Array(onetime.key),
    };
  } finally {
    nullifierKey.destroy();
  }
}

/** Vault UTXOs for the given candidates' keys and claims (the milestone 2 entry point). */
export async function findVaultUtxos(
  input: Readonly<{
    conn: B2Connection;
    config: VaultConfig;
    candidates: readonly Readonly<{ index: number; keypair: ShieldedKeypair; claim: Uint8Array }>[];
    /** Unused since the scan reads the tree mirror, which always syncs to the tip. */
    atSlot?: bigint;
  }>,
): Promise<FoundVaultUtxo[]> {
  const byIndex = new Map(input.candidates.map((candidate) => [candidate.index, candidate]));
  const scan = await scanVault({
    conn: input.conn,
    config: input.config,
    indices: input.candidates.map((candidate) => candidate.index),
    keys: {
      keypair: (index) => byIndex.get(index)!.keypair,
      claim: async (index) => byIndex.get(index)!.claim,
    },
  });
  return [...scan.utxos];
}

/**
 * The candidates' vault UTXOs among the outputs of one transaction, read at
 * `commitment` from the RPC alone (no tree mirror, one getTransaction):
 * undefined while the RPC has no such transaction at that commitment. Each
 * UTXO passes the scan's checks (its decrypted fields recompute to the
 * output's commitment, its claim is the candidate's). `ok`: the transaction
 * succeeded; `vault`: one of its top-level instructions is the vault
 * program's. `spent` is not known here and is always false.
 */
export async function findVaultUtxosInTransaction(
  input: Readonly<{
    conn: B2Connection;
    config: VaultConfig;
    signature: Signature;
    candidates: readonly Readonly<{ index: number; keypair: ShieldedKeypair; claim: Uint8Array }>[];
    commitment?: "confirmed" | "finalized";
  }>,
): Promise<{ ok: boolean; vault: boolean; utxos: FoundVaultUtxo[] } | undefined> {
  const fetched = await input.conn.client.solanaRpc
    .getTransaction(input.signature, { encoding: "json", maxSupportedTransactionVersion: 1 as never, commitment: input.commitment ?? "finalized" })
    .send();
  if (fetched === null) return undefined;
  const record = rawRecordFrom(input.signature, fetched as unknown as RpcTransaction);
  const vault = record.instructions.some((entry) => entry.stackHeight === 1 && record.accountKeys[entry.programIdIndex] === input.config.programId);
  if (record.err !== null || !vault) return { ok: record.err === null, vault, utxos: [] };
  const [transactions = []] = await parseShieldedTransactions(input.conn, input.config.artifacts, [record]);
  const tag = hex((await vaultAuthority(input.config.programId)).ownerTag());
  const { outputs, clearKeys } = extractVaultScanInputs(transactions, tag);
  const byIndex = new Map(input.candidates.map((candidate) => [candidate.index, candidate]));
  const scan = await scanVaultOutputs({
    conn: input.conn,
    config: input.config,
    outputs,
    clearKeys,
    indices: input.candidates.map((candidate) => candidate.index),
    keys: { keypair: (index) => byIndex.get(index)!.keypair, claim: async (index) => byIndex.get(index)!.claim },
  });
  return { ok: true, vault, utxos: [...scan.utxos] };
}

export interface VaultOutputRef {
  readonly index: number;
  readonly amount: bigint;
  readonly utxoHash: Uint8Array;
}

export interface PreparedVaultTransfer extends PreparedVaultTransaction {
  readonly inputs: readonly FoundVaultUtxo[];
  readonly payment: Readonly<{ amount: bigint; utxoHash: Uint8Array }>;
  /** The outputs as their creator knows them, in slot order. */
  readonly created: readonly ProofOutputUtxo[];
  /** vault_universal: the reveal and the slot bound the instruction carries. */
  readonly universal?: UniversalTransferArgs;
}

/**
 * A transfer inside the vault: one or two vault UTXOs, each with its own
 * secret, into a payment (claim from the recipient's address or request, a
 * one-time key from its viewing key) and a change (claim from `change`, a
 * one-time key from `sender`, the change key). The sponsor signs alone.
 */
export async function prepareVaultTransfer(
  input: Readonly<{
    conn: B2Connection;
    config: VaultConfig;
    sponsor: TransactionSigner;
    sender: ShieldedKeypair;
    inputs: readonly VaultSpend[];
    request: VaultRequest;
    paymentAmount: bigint;
    change: VaultOutputTerms;
    forbidden: readonly Address[];
    /** Pool asset registry covering every input's mint. */
    assets?: AssetRegistry;
    /** Evidence only: the payment carries this claim in place of the recipient's. */
    claimOverride?: Uint8Array;
    /** Evidence only: the payment's ciphertext is altered before proving. */
    forgePayload?: boolean | PayloadForgery;
    /** vault_universal: spend the one input, a lock note, by a lock path. */
    lock?: VaultLockSpend;
    /** vault_universal: the slot bound; the current confirmed slot when absent. */
    slotBound?: bigint;
  }>,
): Promise<PreparedVaultTransfer> {
  const { conn, config, sender } = input;
  if (input.lock !== undefined && !usesVaultUniversal(config)) {
    throw new B2Error("VAULT_INPUTS_INVALID", "request", "this vault program has no lock notes");
  }
  if (input.inputs.length < 1 || input.inputs.length > VAULT_MAX_TRANSFER_INPUTS) {
    throw new B2Error("VAULT_INPUTS_INVALID", "request", "a transfer spends one or two vault UTXOs", { details: { inputs: input.inputs.length } });
  }
  const assetIds = new Set(input.inputs.map((spend) => spend.utxo.assetId));
  if (assetIds.size !== 1) {
    throw new B2Error("ASSET_MISMATCH", "request", "every input of a transfer must be the same asset", {
      details: { assetIds: [...assetIds].map((id) => id.toString()) },
    });
  }
  const vault = await vaultAuthority(config.programId);
  const { bound, circuit, slotBound } = await bindTransfer({ ...input, vault });
  const { transaction, onetimeKeys } = bound;
  const { proof, proveMs } = await proveProgram(config, circuit, transaction);
  const forgery: PayloadForgery | undefined = input.forgePayload === true ? "amount" : input.forgePayload === false ? undefined : input.forgePayload;
  const forge = forgery === undefined ? undefined : { slot: VAULT_SLOTS.transfer.payment, forgery, realAssetId: input.inputs[0]!.utxo.assetId };
  const [transact, sppProveMs] = await proveVaultSpend(conn, config, bound, sender, vault, forge);
  const universal = bound.reveal && slotBound !== undefined ? { reveal: bound.reveal, slotBound } : undefined;
  const instruction = await vaultTransferInstruction({ programId: config.programId, conn, sponsor: input.sponsor, proof, transact, ...(universal ? { universal } : {}) });
  const vaultTag = addressDecoder.decode(vault.ownerTag());
  const built = await inspect({
    kind: "vault-transfer",
    vaultCircuit: circuit,
    config,
    conn,
    instruction,
    transact,
    feePayer: input.sponsor,
    expectedSigners: [input.sponsor.address],
    outputTags: [vaultTag, vaultTag],
    onetimeKeys,
    forbidden: input.forbidden,
    programProveMs: proveMs,
    sppProveMs,
  });
  const outputHashes = transaction.transaction.outputHashes.map((hash) => new Uint8Array(hash));
  return {
    kind: "vault-transfer",
    instruction,
    transact,
    feePayer: input.sponsor,
    programProof: proof,
    built,
    outputHashes,
    onetimeKeys,
    inputs: input.inputs.map((spend) => spend.utxo),
    payment: { amount: input.paymentAmount, utxoHash: outputHashes[VAULT_SLOTS.transfer.payment]! },
    created: [...transaction.transaction.outputs],
    ...(universal ? { universal } : {}),
  };
}

/** A slot bound the program accepts: the current confirmed slot, which `Clock.slot` is at or past. */
async function currentSlot(conn: B2Connection): Promise<bigint> {
  return BigInt(await conn.client.solanaRpc.getSlot({ commitment: "confirmed" }).send());
}

/** The transfer helper's program transaction for these inputs and outputs, before any proof. */
async function bindTransfer(
  input: Readonly<{
    conn: B2Connection;
    config: VaultConfig;
    sponsor: TransactionSigner;
    sender: ShieldedKeypair;
    inputs: readonly VaultSpend[];
    request: VaultRequest;
    paymentAmount: bigint;
    change: VaultOutputTerms;
    assets?: AssetRegistry;
    claimOverride?: Uint8Array;
    lock?: VaultLockSpend;
    slotBound?: bigint;
    vault: ProgramOwner;
  }>,
): Promise<{ bound: BoundVault; circuit: VaultCircuit; slotBound?: bigint }> {
  const universal = usesVaultUniversal(input.config);
  const slotBound = universal ? (input.slotBound ?? (await currentSlot(input.conn))) : undefined;
  const bound = await bindVault(input.config, "transfer", input.assets ?? new AssetRegistry())(
    {
      blindingSeed: randomBlinding(),
      outputTreeId: input.conn.client.treeId,
      inputs: input.inputs.map((spend) => ({ utxo: spend.utxo.walletUtxo, claim: spend.utxo.claim, secret: spend.secret })),
      paymentAmount: input.paymentAmount,
      paymentClaim: input.claimOverride ?? input.request.claim,
      paymentViewingPubkey: input.request.viewingPublicKey.toBytes(),
      changeAmount: input.change.amount,
      changeClaim: input.change.claim,
      ...(input.change.viewingPublicKey ? { changeViewingPubkey: input.change.viewingPublicKey } : {}),
      ...(universal
        ? { slotBound, treasuryOwner: await readTreasuryOwner(input.conn, input.config), ...(input.lock ? { lock: input.lock } : {}) }
        : {}),
    },
    input.vault.address(input.sender.viewingPublicKey()).toBytes(),
    input.sponsor.address,
  );
  const circuit: VaultCircuit = universal ? "vault_universal" : input.inputs.length === 1 ? "transfer1" : "transfer2";
  return { bound, circuit, ...(slotBound !== undefined ? { slotBound } : {}) };
}

/** The unshield helper's program transaction, before any proof. */
async function bindUnshield(
  input: Readonly<{
    conn: B2Connection;
    config: VaultConfig;
    sponsor: TransactionSigner;
    sender: ShieldedKeypair;
    assets: AssetRegistry;
    utxo: FoundVaultUtxo;
    secret: Uint8Array;
    payoutAmount: bigint;
    change: VaultOutputTerms;
    account: Address;
    vault: ProgramOwner;
    feeViewingPublicKey?: Uint8Array;
  }>,
): Promise<BoundVault> {
  const zeroSecret = randomBlinding();
  try {
    // The first output: the B2 fee to the treasury, or on the mainnet beta a zero-value one.
    const first = usesVaultUniversal(input.config)
      ? {
          feeAmount: unshieldFee(input.config, input.payoutAmount),
          treasuryOwner: await readTreasuryOwner(input.conn, input.config),
          ...(input.feeViewingPublicKey ? { feeViewingPubkey: input.feeViewingPublicKey } : {}),
        }
      : { zeroClaim: await vaultClaim(input.config, zeroSecret) };
    return await bindVault(input.config, "unshield", input.assets)(
      {
        blindingSeed: randomBlinding(),
        outputTreeId: input.conn.client.treeId,
        vault: { utxo: input.utxo.walletUtxo, claim: input.utxo.claim, secret: input.secret },
        recipient: new Uint8Array(addressEncoder.encode(input.account)),
        payoutAmount: input.payoutAmount,
        changeAmount: input.change.amount,
        changeClaim: input.change.claim,
        ...first,
      },
      input.vault.address(input.sender.viewingPublicKey()).toBytes(),
      input.sponsor.address,
    );
  } finally {
    zeroSecret.fill(0);
  }
}

function rightAligned(bytes: Uint8Array): Uint8Array {
  const field = new Uint8Array(32);
  field.set(bytes, 32 - bytes.length);
  return field;
}

/** A one-time key's R as the circuits' two public fields (`key_fields`): bytes 0..16 and 16..33, right-aligned. */
function onetimeKeyFields(key: Uint8Array): [Uint8Array, Uint8Array] {
  const lo = new Uint8Array(32);
  lo.set(key.subarray(0, 16), 16);
  const hi = new Uint8Array(32);
  hi.set(key.subarray(16, 33), 15);
  return [lo, hi];
}

/**
 * Evidence only (asset-binding test): an honest transfer's or unshield's
 * statement before any proof is made: the program transaction (its proof
 * inputs and public hash) and the privacy proof's inputs, with a prover that
 * tries to prove privacy-proof inputs a test has altered.
 */
export interface VaultStatement {
  readonly circuit: VaultCircuit;
  readonly program: ProgramTransaction;
  readonly spp: SppProofInputs;
  /** The program circuit's public fields before the transaction hash, in declaration order. */
  readonly publicFields: readonly Uint8Array[];
  proveSpp(inputs: SppProofInputs): Promise<TransactInstructionData>;
}

export async function buildVaultStatement(
  input: Readonly<{
    conn: B2Connection;
    config: VaultConfig;
    sponsor: TransactionSigner;
    sender: ShieldedKeypair;
    assets: AssetRegistry;
  }> &
    (
      | Readonly<{ kind: "transfer"; inputs: readonly VaultSpend[]; request: VaultRequest; paymentAmount: bigint; change: VaultOutputTerms; lock?: VaultLockSpend; slotBound?: bigint }>
      | Readonly<{ kind: "unshield"; utxo: FoundVaultUtxo; secret: Uint8Array; payoutAmount: bigint; change: VaultOutputTerms; account: Address }>
    ),
): Promise<VaultStatement> {
  const vault = await vaultAuthority(input.config.programId);
  const { bound, circuit, slotBound } =
    input.kind === "transfer"
      ? await bindTransfer({ ...input, vault })
      : { bound: await bindUnshield({ ...input, vault }), circuit: "unshield" as const, slotBound: undefined };
  const spp = await withOnetimeMessages(input.config, bound.transaction.transaction.encryptWithKeys(input.sender), bound.onetimeKeys);
  const ownerHash = vault.ownerHash();
  const keyFields = bound.onetimeKeys.flatMap((entry) => onetimeKeyFields(entry.r));
  const more: Uint8Array[] = [];
  if (usesVaultUniversal(input.config)) {
    if (bound.reveal && slotBound !== undefined) {
      const slot = new Uint8Array(32);
      new DataView(slot.buffer).setBigUint64(24, slotBound);
      more.push(rightAligned(bound.reveal.subarray(0, 16)), rightAligned(bound.reveal.subarray(16, 32)), bound.reveal.slice(32), slot);
    }
    more.push(await readTreasuryOwner(input.conn, input.config));
  }
  return {
    circuit,
    program: bound.transaction,
    spp,
    publicFields: [ownerHash, ...keyFields, ...more],
    async proveSpp(inputs: SppProofInputs): Promise<TransactInstructionData> {
      const pda = ShieldedPda.withViewingKey(vault.pda, ProgramOwner.nullifierKey(), input.sender.viewingKey());
      try {
        return (await proveSpp(input.conn, inputs, [pda], input.config))[0];
      } finally {
        pda.destroy();
      }
    },
  };
}

export interface PreparedVaultRelease extends PreparedVaultTransaction {
  readonly recipient: Address;
}

/**
 * A release: one vault UTXO into a payout for `recipient` (a one-time key)
 * and a change vault UTXO (claim from `change`, a one-time key from
 * `sender`, the change key), also when the change is zero. The sponsor
 * signs alone.
 */
export async function prepareVaultRelease(
  input: Readonly<{
    conn: B2Connection;
    config: VaultConfig;
    sponsor: TransactionSigner;
    sender: ShieldedKeypair;
    recipient: ShieldedKeypair;
    utxo: FoundVaultUtxo;
    secret: Uint8Array;
    payoutAmount: bigint;
    change: VaultOutputTerms;
    forbidden: readonly Address[];
    /** Pool asset registry covering a token UTXO's mint; SOL needs none. */
    assets?: AssetRegistry;
  }>,
): Promise<PreparedVaultRelease> {
  const { conn, config, recipient, sender } = input;
  const assets = input.assets ?? new AssetRegistry();
  const vault = await vaultAuthority(config.programId);
  const recipientAddress = recipient.shieldedAddress();
  const bound = await bindVault(config, "release", assets)(
    {
      blindingSeed: randomBlinding(),
      outputTreeId: conn.client.treeId,
      vault: { utxo: input.utxo.walletUtxo, claim: input.utxo.claim, secret: input.secret },
      recipient: recipientAddress.toBytes(),
      payoutAmount: input.payoutAmount,
      changeAmount: input.change.amount,
      changeClaim: input.change.claim,
    },
    vault.address(sender.viewingPublicKey()).toBytes(),
    input.sponsor.address,
  );
  const { transaction, onetimeKeys } = bound;
  const { proof, proveMs } = await proveProgram(config, "release", transaction);
  const [transact, sppProveMs] = await proveVaultSpend(conn, config, bound, sender, vault);
  const instruction = await vaultReleaseInstruction({ programId: config.programId, conn, sponsor: input.sponsor, proof, transact, stateAccount: config.stateAccount });
  const vaultTag = addressDecoder.decode(vault.ownerTag());
  const recipientTag = recipientAddress.solanaAddress();
  const built = await inspect({
    kind: "vault-release",
    vaultCircuit: "release",
    config,
    conn,
    instruction,
    transact,
    feePayer: input.sponsor,
    expectedSigners: [input.sponsor.address],
    outputTags: [recipientTag, vaultTag],
    onetimeKeys,
    forbidden: input.forbidden,
    programProveMs: proveMs,
    sppProveMs,
  });
  return {
    kind: "vault-release",
    instruction,
    transact,
    feePayer: input.sponsor,
    programProof: proof,
    built,
    outputHashes: transaction.transaction.outputHashes.map((hash) => new Uint8Array(hash)),
    onetimeKeys,
    recipient: recipientTag,
  };
}

export interface PreparedVaultShield extends PreparedVaultTransaction {
  readonly amount: bigint;
  readonly asset: AssetInfo;
  readonly created: readonly ProofOutputUtxo[];
}

/**
 * A shield: a public deposit of SOL or one SPL token into a vault UTXO for
 * `payee` (an address or a request). The source signs for its account; the
 * sponsor pays fees; the vault PDA owns the reserved address and the outputs.
 */
export async function prepareVaultShield(
  input: Readonly<{
    conn: B2Connection;
    config: VaultConfig;
    sponsor: TransactionSigner;
    /** Signs for the public account that funds the shield. */
    source: TransactionSigner;
    assets: AssetRegistry;
    asset: AssetInfo;
    /** The public account the deposit comes from. */
    from: Address;
    amount: bigint;
    request: VaultRequest;
    forbidden: readonly Address[];
  }>,
): Promise<PreparedVaultShield> {
  const { conn, config, asset } = input;
  if (input.amount === 0n) throw new B2Error("AMOUNT_INVALID", "request", "a shield amount must be positive");
  const vault = await vaultAuthority(config.programId);
  const ephemeral = ViewingKey.generate();
  const addressSeed = randomBlinding();
  const zeroSecret = randomBlinding();
  try {
    const bound = await bindVault(config, "shield", input.assets)(
      {
        blindingSeed: randomBlinding(),
        outputTreeId: conn.client.treeId,
        addressSeed,
        asset: { asset: asset.mint, assetId: asset.assetId },
        source: new Uint8Array(addressEncoder.encode(input.from)),
        amount: input.amount,
        claim: input.request.claim,
        zeroClaim: await vaultClaim(config, zeroSecret),
        recipientViewingPubkey: input.request.viewingPublicKey.toBytes(),
      },
      vault.address(ephemeral.publicKey()).toBytes(),
      input.sponsor.address,
    );
    const { transaction, onetimeKeys } = bound;
    const { proof, proveMs } = await proveProgram(config, "shield", transaction);
    const pda = ShieldedPda.withViewingKey(vault.pda, ProgramOwner.nullifierKey(), ephemeral);
    let sppProveMs: number;
    let transact: TransactInstructionData;
    try {
      [transact, sppProveMs] = await proveSpp(conn, await withOnetimeMessages(config, transaction.transaction.encryptWithKeys(ephemeral), onetimeKeys), [pda], config);
    } finally {
      pda.destroy();
    }
    const leg: PublicLeg & { source: TransactionSigner } = { asset, account: input.from, source: input.source };
    const instruction = await vaultShieldInstruction({ programId: config.programId, conn, sponsor: input.sponsor, proof, transact, leg, stateAccount: config.stateAccount, universal: usesVaultUniversal(config) });
    const vaultTag = addressDecoder.decode(vault.ownerTag());
    const built = await inspect({
      kind: "vault-shield",
      vaultCircuit: "shield",
      config,
      conn,
      instruction,
      transact,
      feePayer: input.sponsor,
      expectedSigners: [input.sponsor.address, input.source.address],
      outputTags: [vaultTag, vaultTag],
      onetimeKeys,
      leg: { isDeposit: true, amount: input.amount, asset, account: input.from },
      forbidden: input.forbidden,
      programProveMs: proveMs,
      sppProveMs,
    });
    return {
      kind: "vault-shield",
      instruction,
      transact,
      feePayer: input.sponsor,
      programProof: proof,
      built,
      outputHashes: transaction.transaction.outputHashes.map((hash) => new Uint8Array(hash)),
      onetimeKeys,
      amount: input.amount,
      asset,
      created: [...transaction.transaction.outputs],
    };
  } finally {
    ephemeral.destroy();
    zeroSecret.fill(0);
  }
}

export interface PreparedVaultUnshield extends PreparedVaultTransaction {
  readonly amount: bigint;
  /** The B2 fee paid to the treasury output (`unshieldFee`). */
  readonly fee: bigint;
  readonly asset: AssetInfo;
  readonly recipient: Address;
  readonly created: readonly ProofOutputUtxo[];
}

/**
 * An unshield: one vault UTXO pays `amount` to a public account (an associated
 * token account for a mint, created in the same transaction when missing) and
 * keeps the rest as vault change. The sponsor pays fees and rent.
 */
export async function prepareVaultUnshield(
  input: Readonly<{
    conn: B2Connection;
    config: VaultConfig;
    sponsor: TransactionSigner;
    sender: ShieldedKeypair;
    assets: AssetRegistry;
    asset: AssetInfo;
    utxo: FoundVaultUtxo;
    secret: Uint8Array;
    payoutAmount: bigint;
    change: VaultOutputTerms;
    /** The public owner who receives the payout (their ATA for a mint). */
    to: Address;
    forbidden: readonly Address[];
    /** The treasury's viewing key (33 bytes): the B2 fee is encrypted to it instead of the sender's. */
    feeViewingPublicKey?: Uint8Array;
  }>,
): Promise<PreparedVaultUnshield> {
  const { conn, config, asset } = input;
  if (input.utxo.assetId !== asset.assetId) {
    throw new B2Error("ASSET_MISMATCH", "request", "the unshield's asset does not match the spent UTXO", {
      details: { utxo: input.utxo.assetId.toString(), asset: asset.assetId.toString() },
    });
  }
  const fee = unshieldFee(config, input.payoutAmount);
  if (input.payoutAmount === 0n || input.payoutAmount + fee > input.utxo.amount) {
    throw new B2Error("AMOUNT_INVALID", "request", "the payout must be positive and, with the B2 fee, at most the input", {
      details: { payout: input.payoutAmount.toString(), fee: fee.toString(), held: input.utxo.amount.toString() },
    });
  }
  const expectedChange = input.utxo.amount - input.payoutAmount - fee;
  if (input.change.amount !== expectedChange) {
    throw new B2Error("AMOUNT_INVALID", "request", "change must equal input minus payout and fee", {
      details: { change: input.change.amount.toString(), expected: expectedChange.toString() },
    });
  }
  const account = await settlementAccount(input.to, asset);
  const preInstructions: Instruction[] = [];
  if (asset.tokenProgram !== null) {
    const existing = (await conn.client.solanaRpc.getAccountInfo(account, { encoding: "base64" }).send()).value;
    if (!existing) {
      preInstructions.push(
        await getCreateAssociatedTokenAccountInstructionAsync({
          payer: input.sponsor,
          owner: input.to,
          mint: asset.mint,
          tokenProgram: asset.tokenProgram,
        }),
      );
    }
  }
  const vault = await vaultAuthority(config.programId);
  {
    const bound = await bindUnshield({ ...input, account, vault });
    const { transaction, onetimeKeys } = bound;
    const { proof, proveMs } = await proveProgram(config, "unshield", transaction);
    const [transact, sppProveMs] = await proveVaultSpend(conn, config, bound, input.sender, vault);
    const leg: PublicLeg = { asset, account };
    const instruction = await vaultUnshieldInstruction({
      programId: config.programId,
      conn,
      sponsor: input.sponsor,
      proof,
      transact,
      leg,
      stateAccount: config.stateAccount,
      universal: usesVaultUniversal(config),
    });
    const vaultTag = addressDecoder.decode(vault.ownerTag());
    const built = await inspect({
      kind: "vault-unshield",
      vaultCircuit: "unshield",
      config,
      conn,
      instruction,
      transact,
      feePayer: input.sponsor,
      expectedSigners: [input.sponsor.address],
      outputTags: [vaultTag, vaultTag],
      onetimeKeys,
      leg: { isDeposit: false, amount: input.payoutAmount, asset, account },
      forbidden: input.forbidden,
      programProveMs: proveMs,
      sppProveMs,
    });
    return {
      kind: "vault-unshield",
      preInstructions,
      instruction,
      transact,
      feePayer: input.sponsor,
      programProof: proof,
      built,
      outputHashes: transaction.transaction.outputHashes.map((hash) => new Uint8Array(hash)),
      onetimeKeys,
      amount: input.payoutAmount,
      fee,
      asset,
      recipient: input.to,
      created: [...transaction.transaction.outputs],
    };
  }
}

/** The send request itself failed (no answer, or an HTTP error), so the transaction may still have arrived. */
function transportFailure(error: unknown): boolean {
  for (let current: unknown = error; current instanceof Error; current = current.cause) {
    if (current instanceof TypeError || current.name === "AbortError") return true;
    if ((current as { context?: { __code?: unknown } }).context?.__code === 8100002) return true;
  }
  return false;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const jsonSafe = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (_, entry) => (typeof entry === "bigint" ? entry.toString() : entry)));

/**
 * Signs with the instruction's signers (fee payer first), submits without
 * preflight, and confirms by signature status on the RPC alone:
 * - landed (confirmed or finalized, no error): returns its slot;
 * - included and failed: `SEND_FAILED` with `included: true`, its error and logs;
 * - never seen once its blockhash expired, or refused by the RPC: `SEND_FAILED`
 *   with `included: false`;
 * - status unreadable (every read fails) or undecided in time:
 *   `CONFIRM_UNKNOWN` with the signature. A landed transaction is never
 *   reported as failed.
 */
export async function sendVaultInstruction(
  conn: B2Connection,
  feePayer: TransactionSigner,
  instruction: Instruction,
  preInstructions: readonly Instruction[] = [],
  /**
   * Submitter in place of the RPC: the fee relay of the mainnet build. The
   * fee payer is then the relay's (a no-op signer): the transaction goes out
   * with no signature, and the relay's signature must be over exactly it.
   */
  relay?: TransactionSubmitter,
): Promise<{ signature: Signature; slot: bigint }> {
  const rpc = conn.client.solanaRpc;
  const { value: lifetime } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (draft) => setTransactionMessageFeePayerSigner(feePayer, draft),
    (draft) => setTransactionMessageLifetimeUsingBlockhash(lifetime, draft),
    (draft) =>
      setTransactionMessageConfig(
        { computeUnitLimit: TRANSACT_COMPUTE_UNIT_LIMIT, loadedAccountsDataSizeLimit: LOADED_ACCOUNTS_DATA_SIZE_LIMIT },
        draft,
      ),
    (draft) => appendTransactionMessageInstructions([...preInstructions, instruction], draft),
  );
  let signature: Signature;
  let sendFailure: unknown;
  if (relay) {
    const unsigned = await partiallySignTransactionMessageWithSigners(message);
    if (Object.values(unsigned.signatures).some((entry) => entry !== null)) {
      throw new B2Error("SIGNER_POLICY_VIOLATION", "policy", "a transaction for the relay carries no signature");
    }
    signature = await relay.submit(getBase64EncodedWireTransaction(unsigned));
    const valid = await verifySignature(await getPublicKeyFromAddress(feePayer.address), getBase58Encoder().encode(signature) as SignatureBytes, unsigned.messageBytes).catch(() => false);
    if (!valid) {
      throw new B2Error("RELAY_BAD_SIGNATURE", "network", "the relay's signature is not its fee payer's over this transaction", { details: { signature, included: false } });
    }
  } else {
    const signed = await signTransactionMessageWithSigners(message);
    assertIsTransactionWithBlockhashLifetime(signed);
    signature = getSignatureFromTransaction(signed);
    // Submitted without preflight: a transaction the chain refuses is included
    // and fails, with its logs, and the expiry check can tell a stale root.
    try {
      await sendTransactionWithoutConfirmingFactory({ rpc })(signed, { commitment: "confirmed", skipPreflight: true });
    } catch (cause) {
      if (!transportFailure(cause)) {
        const logs = simulationLogs(cause);
        throw new B2Error("SEND_FAILED", "program", describeCause(cause), { cause, details: { signature, included: false, ...(logs ? { logs } : {}) } });
      }
      sendFailure = cause;
    }
  }
  const unknown = (reason: string, cause?: unknown) =>
    new B2Error("CONFIRM_UNKNOWN", "network", reason, { ...(cause === undefined ? {} : { cause }), details: { signature, lastValidBlockHeight: lifetime.lastValidBlockHeight.toString() } });
  let status: { slot: bigint; err: unknown } | undefined;
  let failedReads = 0;
  let lastFailure: unknown;
  for (let poll = 0; status === undefined; poll++) {
    if (poll >= SEND_STATUS_POLLS) throw unknown("the transaction's status was not decided in time", lastFailure);
    let entry: Awaited<ReturnType<ReturnType<typeof rpc.getSignatureStatuses>["send"]>>["value"][number] | undefined;
    try {
      entry = (await rpc.getSignatureStatuses([signature], { searchTransactionHistory: poll % 8 === 7 }).send()).value[0];
      failedReads = 0;
    } catch (cause) {
      lastFailure = cause;
      if (++failedReads >= STATUS_READ_FAILURES) throw unknown("the RPC did not answer status requests", cause);
      await pause(STATUS_POLL_MS);
      continue;
    }
    if (entry && (entry.confirmationStatus === "confirmed" || entry.confirmationStatus === "finalized")) {
      status = { slot: entry.slot, err: entry.err };
      break;
    }
    if (!entry && poll % 8 === 7) {
      const height = await rpc.getBlockHeight({ commitment: "confirmed" }).send().catch(() => undefined);
      if (height !== undefined && height > lifetime.lastValidBlockHeight) {
        throw new B2Error("SEND_FAILED", "program", sendFailure === undefined ? "the transaction was not included before its blockhash expired" : describeCause(sendFailure), {
          ...(sendFailure === undefined ? {} : { cause: sendFailure }),
          details: { signature, included: false, expired: true },
        });
      }
    }
    await pause(STATUS_POLL_MS);
  }
  if (status.err !== null) {
    const failed = await rpc.getTransaction(signature, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send().catch(() => null);
    const logs = [...(failed?.meta?.logMessages ?? [])];
    throw new B2Error("SEND_FAILED", "program", logs.find((line) => / failed: /.test(line)) ?? "the transaction failed on chain", {
      details: { signature, included: true, logs, err: jsonSafe(status.err), slot: status.slot.toString() },
    });
  }
  return { signature, slot: status.slot };
}

export async function sendPreparedVault(
  conn: B2Connection,
  prepared: PreparedVaultTransaction,
): Promise<{ signature: Signature; slot: bigint }> {
  try {
    const sent = await sendVaultInstruction(conn, prepared.feePayer, prepared.instruction, prepared.preInstructions ?? [], prepared.relay);
    prepared.built.signature = sent.signature;
    return sent;
  } catch (error) {
    if (error instanceof B2Error && error.code === "CONFIRM_UNKNOWN") {
      prepared.built.signature = error.details?.["signature"] as Signature;
      throw error;
    }
    // The roots it was built on left the history before it landed: sync,
    // prove again and resubmit once.
    const roots = proofRootsOf(prepared.transact);
    if (!(error instanceof B2Error) || error.code !== "SEND_FAILED" || error.details?.["included"] !== true || roots === undefined || (await rootsStillInHistory(conn, roots))) throw error;
    if (!prepared.rebuild) {
      throw new B2Error("ROOT_EXPIRED", "program", "the roots this transaction was built on left the history before it landed", { cause: error, details: { ...error.details } });
    }
    const again = await prepared.rebuild();
    const sent = await sendVaultInstruction(conn, again.feePayer, again.instruction, again.preInstructions ?? [], prepared.relay);
    again.built.signature = sent.signature;
    prepared.built.signature = sent.signature;
    return { ...sent, retriedAfter: error.details?.["signature"] } as { signature: Signature; slot: bigint };
  }
}
