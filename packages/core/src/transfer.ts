import { LocalKeys, SOL_MINT, type ShieldedKeypair, type WalletUtxo } from "@heliuslabs/spr";
import { SOL_INTERFACE, transactInstruction } from "@heliuslabs/spr/interface";
import { AssetRegistry, ConfidentialTransfer, ProofInputUtxo } from "@heliuslabs/spr/transaction";
import {
  appendTransactionMessageInstructions,
  assertIsTransactionWithBlockhashLifetime,
  compileTransaction,
  createTransactionMessage,
  getAddressDecoder,
  getSignatureFromTransaction,
  isSignerRole,
  isWritableRole,
  pipe,
  sendTransactionWithoutConfirmingFactory,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type Instruction,
  type Signature,
  type TransactionSigner,
} from "@solana/kit";
import type { B2Connection } from "./connection.js";
import { assertLocalProver, mirrorFor, proveWithMirror } from "./mirror.js";
import { DEFAULT_VAULT_ARTIFACTS } from "./vault/helper.js";
import { B2Error, describeCause, simulationLogs } from "./errors.js";
import type { PaymentRequest } from "./request.js";

/** Upstream `sendAndConfirmFactory` limits for a shielded transact. */
const COMPUTE_UNIT_LIMIT = 450_000;
const LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 64 * 1024 * 1024;

const addressDecoder = getAddressDecoder();

export interface BuiltTransfer {
  readonly kind: "pay" | "spend";
  readonly spenderIndex: number;
  readonly spender: Address;
  readonly feePayer: Address;
  readonly signers: readonly Address[];
  readonly ownerSigners: readonly Address[];
  readonly accounts: readonly Readonly<{ address: Address; signer: boolean; writable: boolean }>[];
  readonly circuit: Readonly<{ kind: string; inputs: number; outputs: number; publicAssetSlots: number }>;
  readonly interfaceTransfers: readonly unknown[];
  readonly withdrawal: boolean;
  readonly inputCount: number;
  readonly outputCount: number;
  readonly outputOwnerTags: readonly Address[];
  readonly recipients: readonly Readonly<{ solanaAddress: Address; amount: bigint }>[];
  readonly instructionDataLength: number;
  readonly messageSize: number;
  /** Set once the transaction has been sent. */
  signature: Signature | undefined;
}

export interface SentTransfer {
  readonly signature: Signature;
  readonly slot: bigint;
  readonly built: BuiltTransfer;
}

export interface TransferPlan {
  readonly kind: "pay" | "spend";
  readonly conn: B2Connection;
  readonly sponsor: TransactionSigner;
  readonly spenderIndex: number;
  readonly spender: ShieldedKeypair;
  readonly inputs: readonly WalletUtxo[];
  readonly recipients: readonly Readonly<{ request: PaymentRequest; amount: bigint }>[];
  /** Addresses that must not occur anywhere in the transaction. */
  readonly forbidden: readonly Address[];
}

function policy(code: ConstructorParameters<typeof B2Error>[0], message: string, details?: Record<string, unknown>): B2Error {
  return new B2Error(code, "policy", message, details === undefined ? {} : { details });
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

/**
 * The fail-closed checks every transfer passes before anyone signs it: a
 * private-to-private transfer with no public leg, paid by the sponsor, signed
 * by exactly the sponsor and the one spending key, whose outputs name only the
 * spender and the requested one-time keys.
 */
function inspect(
  plan: TransferPlan,
  instruction: Instruction,
  data: Awaited<ReturnType<B2Connection["client"]["proveTransact"]>>,
  feePayer: Address,
  messageSize: number,
): BuiltTransfer {
  const spenderAddress = plan.spender.shieldedAddress();
  const spender = spenderAddress.solanaAddress();
  const sponsor = plan.sponsor.address;

  if (data.interfaceTransfers.length !== 0) {
    throw policy("PUBLIC_LEG_FORBIDDEN", "the proof carries a public deposit or withdrawal", { count: data.interfaceTransfers.length });
  }
  if (data.circuit.kind !== "confidentialSigner") {
    throw policy("PUBLIC_LEG_FORBIDDEN", "only the default-ring confidential transfer circuit is allowed", { circuit: data.circuit.kind });
  }
  const metas = instruction.accounts ?? [];
  if (metas.some((meta) => "lookupTableAddress" in meta)) {
    throw policy("LOOKUP_TABLE_FORBIDDEN", "address lookup tables are not used");
  }
  const accounts = metas.map((meta) => ({ address: meta.address, signer: isSignerRole(meta.role), writable: isWritableRole(meta.role) }));
  if (accounts.some((account) => account.address === SOL_INTERFACE)) {
    throw policy("PUBLIC_LEG_FORBIDDEN", "the instruction references the SOL interface vault");
  }
  if (feePayer !== sponsor) {
    throw policy("SIGNER_POLICY_VIOLATION", "the sponsor must pay the fee");
  }
  const signers = [...new Set([feePayer, ...accounts.filter((account) => account.signer).map((account) => account.address)])];
  const expectedSigners = new Set([sponsor, spender]);
  if (signers.length !== expectedSigners.size || !signers.every((signer) => expectedSigners.has(signer))) {
    throw policy("SIGNER_POLICY_VIOLATION", "signers must be exactly the sponsor and the spending key", { signers });
  }
  const ownerSigners = accounts.filter((account) => account.signer && account.address !== sponsor).map((account) => account.address);
  if (ownerSigners.length !== 1 || ownerSigners[0] !== spender) {
    throw policy("SIGNER_POLICY_VIOLATION", "the spending key must be the only owner signer", { ownerSigners });
  }
  const spenderEntry = accounts.find((account) => account.address === spender);
  if (spenderEntry?.writable) {
    throw policy("SIGNER_POLICY_VIOLATION", "the spending key must be a read-only signer");
  }

  const allowedTags = [spenderAddress.confidentialViewTag(), ...plan.recipients.map((recipient) => recipient.request.address.confidentialViewTag())];
  const outputOwnerTags: Address[] = [];
  for (const output of data.outputs) {
    if (output.ownerTag.kind !== "inline") {
      throw policy("OWNER_TAG_MISMATCH", "an output tag points at a transaction account", { index: output.ownerTag.index });
    }
    const tag = output.ownerTag.value;
    if (!allowedTags.some((allowed) => sameBytes(allowed, tag))) {
      throw policy("OWNER_TAG_MISMATCH", "an output names an address that is neither the spender nor a recipient");
    }
    outputOwnerTags.push(addressDecoder.decode(tag));
  }
  for (const recipient of plan.recipients) {
    if (!outputOwnerTags.includes(recipient.request.solanaAddress)) {
      throw policy("OWNER_TAG_MISMATCH", "a requested recipient has no output");
    }
  }
  for (const forbidden of plan.forbidden) {
    if (signers.includes(forbidden) || accounts.some((account) => account.address === forbidden) || outputOwnerTags.includes(forbidden)) {
      throw policy("MAIN_WALLET_FORBIDDEN", "the main wallet must not appear in a transaction that spends a one-time key");
    }
  }

  return {
    kind: plan.kind,
    spenderIndex: plan.spenderIndex,
    spender,
    feePayer,
    signers,
    ownerSigners,
    accounts,
    circuit: {
      kind: data.circuit.kind,
      inputs: data.circuit.inputs,
      outputs: data.circuit.outputs,
      publicAssetSlots: data.circuit.publicAssetSlots,
    },
    interfaceTransfers: [...data.interfaceTransfers],
    withdrawal: false,
    inputCount: plan.inputs.length,
    outputCount: data.outputs.length,
    outputOwnerTags,
    recipients: plan.recipients.map((recipient) => ({ solanaAddress: recipient.request.solanaAddress, amount: recipient.amount })),
    instructionDataLength: instruction.data?.length ?? 0,
    messageSize,
    signature: undefined,
  };
}

/**
 * Builds, proves, checks, signs and sends one private-to-private transfer.
 * `onBuilt` sees the checked transaction before it is signed.
 */
export async function executeTransfer(plan: TransferPlan, onBuilt: (built: BuiltTransfer) => void): Promise<SentTransfer> {
  const { conn, spender, sponsor } = plan;
  const client = conn.client;
  const spenderAddress = spender.shieldedAddress();

  let proofInputs: ReturnType<ConfidentialTransfer["sign"]>;
  try {
    const assets = new AssetRegistry();
    const inputs = plan.inputs.map((entry) =>
      ProofInputUtxo.fromKeypair(
        entry.utxo,
        spender,
        {
          ...(entry.dataHash === undefined ? {} : { dataHash: entry.dataHash }),
          ...(entry.ringDataHash === undefined ? {} : { ringDataHash: entry.ringDataHash }),
        },
        client.treeId,
      ),
    );
    const transfer = new ConfidentialTransfer(spenderAddress, inputs, sponsor.address);
    for (const recipient of plan.recipients) {
      transfer.send(recipient.request.address, SOL_MINT, recipient.amount);
    }
    proofInputs = transfer.sign(spender, assets);
  } catch (cause) {
    throw new B2Error("BUILD_FAILED", "sdk", describeCause(cause), { cause });
  }
  if (proofInputs.externalData.interfaceTransfers.length !== 0) {
    throw policy("PUBLIC_LEG_FORBIDDEN", "the transfer plan carries a public leg");
  }

  let data: Awaited<ReturnType<typeof client.proveTransact>>;
  const keys = LocalKeys.fromKeypair(spender, client.proofService);
  try {
    if (conn.indexerProofs === true) {
      await assertLocalProver(conn);
      data = await client.proveTransact(proofInputs, keys);
    } else {
      data = (await proveWithMirror(conn, mirrorFor(conn, DEFAULT_VAULT_ARTIFACTS), proofInputs, keys)).transact;
    }
  } catch (cause) {
    if (cause instanceof B2Error) throw cause;
    throw new B2Error("PROVE_FAILED", "prover", describeCause(cause), { cause });
  } finally {
    (keys as { destroy?: () => void }).destroy?.();
  }

  const ownerSigner = spender.toSolanaSigner();
  let instruction: Instruction;
  try {
    instruction = await transactInstruction({
      payer: sponsor,
      ownerSigners: [ownerSigner],
      inputTree: client.tree,
      outputTree: client.tree,
      data,
    });
  } catch (cause) {
    throw new B2Error("BUILD_FAILED", "sdk", describeCause(cause), { cause });
  }

  const { value: lifetime } = await client.solanaRpc.getLatestBlockhash({ commitment: client.commitment }).send();
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (draft) => setTransactionMessageFeePayerSigner(sponsor, draft),
    (draft) => setTransactionMessageLifetimeUsingBlockhash(lifetime, draft),
    (draft) =>
      setTransactionMessageConfig(
        { computeUnitLimit: COMPUTE_UNIT_LIMIT, loadedAccountsDataSizeLimit: LOADED_ACCOUNTS_DATA_SIZE_LIMIT },
        draft,
      ),
    (draft) => appendTransactionMessageInstructions([instruction], draft),
  );
  const compiled = compileTransaction(message);
  const built = inspect(plan, instruction, data, message.feePayer.address, compiled.messageBytes.length);
  const required = Object.keys(compiled.signatures);
  if (required.length !== built.signers.length || !required.every((signer) => built.signers.includes(signer as Address))) {
    throw policy("SIGNER_POLICY_VIOLATION", "the compiled message requires unexpected signers", { required });
  }
  onBuilt(built);

  const signed = await signTransactionMessageWithSigners(message);
  assertIsTransactionWithBlockhashLifetime(signed);
  const signature = getSignatureFromTransaction(signed);
  try {
    await sendTransactionWithoutConfirmingFactory({ rpc: client.solanaRpc })(signed, { commitment: client.commitment });
  } catch (cause) {
    const logs = simulationLogs(cause);
    throw new B2Error("SEND_FAILED", "program", describeCause(cause), { cause, ...(logs ? { details: { logs } } : {}) });
  }
  built.signature = signature;
  let slot: bigint;
  try {
    slot = await client.confirmTransaction(signature);
    await client.confirmPrivateTransaction(signature);
  } catch (cause) {
    throw new B2Error("CONFIRM_FAILED", "program", describeCause(cause), { cause });
  }
  return { signature, slot, built };
}
