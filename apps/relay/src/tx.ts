import {
  getBase58Decoder,
  getBase64Decoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  getTransactionEncoder,
  signBytes,
  type CompiledTransactionMessage,
  type Transaction,
} from "@solana/kit";

export const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";
/** The largest transaction Solana accepts (version 1); unversioned and version 0 transactions stop at 1,232 bytes. */
export const MAX_TRANSACTION_BYTES = 4096;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

export interface Submission {
  readonly transaction: Transaction;
  readonly message: CompiledTransactionMessage;
  /** The program each instruction calls, in order; undefined when its index is not a static account. */
  readonly programs: readonly (string | undefined)[];
  readonly usesLookupTables: boolean;
}

function decodeBase64(text: string): Uint8Array | undefined {
  if (text.length % 4 !== 0 || !BASE64.test(text)) return undefined;
  const raw = atob(text);
  const bytes = new Uint8Array(raw.length);
  for (let index = 0; index < raw.length; index++) bytes[index] = raw.charCodeAt(index);
  return bytes;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

/**
 * The body of `/v1/submit`, or undefined (BAD_TX) unless it is
 * `{"transaction": "<base64>"}` holding exactly one canonical transaction
 * whose only signer is `feePayer`, as its fee payer, with no signature yet.
 */
export function parseSubmission(body: unknown, feePayer: string): Submission | undefined {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
  const encoded = (body as Record<string, unknown>)["transaction"];
  if (typeof encoded !== "string") return undefined;
  const bytes = decodeBase64(encoded);
  if (!bytes || bytes.length > MAX_TRANSACTION_BYTES) return undefined;
  let transaction: Transaction;
  let message: CompiledTransactionMessage;
  try {
    const [decoded, end] = getTransactionDecoder().read(bytes, 0);
    if (end !== bytes.length) return undefined;
    transaction = decoded;
    const [compiled, messageEnd] = getCompiledTransactionMessageDecoder().read(transaction.messageBytes, 0);
    if (messageEnd !== transaction.messageBytes.length) return undefined;
    message = compiled;
    if (!sameBytes(new Uint8Array(getTransactionEncoder().encode(transaction)), bytes)) return undefined;
  } catch {
    return undefined;
  }
  const signers = Object.entries(transaction.signatures);
  if (message.header.numSignerAccounts !== 1 || message.staticAccounts[0] !== feePayer) return undefined;
  if (signers.length !== 1 || signers[0]![0] !== feePayer || signers[0]![1] !== null) return undefined;
  const indices = message.version === 1 ? message.instructionHeaders.map((header) => header.programAccountIndex) : message.instructions.map((instruction) => instruction.programAddressIndex);
  return {
    transaction,
    message,
    programs: indices.map((index) => message.staticAccounts[index]),
    usesLookupTables: message.version === 0 && (message.addressTableLookups?.length ?? 0) > 0,
  };
}

/** Every instruction calls the vault program or the Compute Budget program, at least one the vault, and no lookup table. */
export function isAllowed(submission: Submission, vaultProgram: string): boolean {
  return (
    !submission.usesLookupTables &&
    submission.programs.some((program) => program === vaultProgram) &&
    submission.programs.every((program) => program === vaultProgram || program === COMPUTE_BUDGET_PROGRAM)
  );
}

/** The transaction signed by the fee payer, in base64 for `sendTransaction`, and its signature in base58. */
export async function signSubmission(submission: Submission, privateKey: CryptoKey, feePayer: string): Promise<{ wire: string; signature: string }> {
  const signature = await signBytes(privateKey, submission.transaction.messageBytes);
  const signed: Transaction = { ...submission.transaction, signatures: { ...submission.transaction.signatures, [feePayer]: signature } };
  return { wire: getBase64Decoder().decode(getTransactionEncoder().encode(signed)), signature: getBase58Decoder().decode(signature) };
}

/** The unsigned transaction in base64, as the simulation reads it. */
export function unsignedWire(submission: Submission): string {
  return getBase64Decoder().decode(getTransactionEncoder().encode(submission.transaction));
}
