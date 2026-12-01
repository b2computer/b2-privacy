/**
 * Where a failure was raised: before any I/O, by a b2-core policy check, or
 * by a component. `circuit` is the vault program's own proof (witness and
 * Xark), `prover` the privacy pool's proof, `program` the chain.
 */
export type B2ErrorStage =
  | "keys"
  | "request"
  | "policy"
  | "state"
  | "network"
  | "sdk"
  | "circuit"
  | "prover"
  | "program";

export type B2ErrorCode =
  | "MNEMONIC_INVALID"
  | "KEY_INDEX_INVALID"
  | "SLIP10_PATH_INVALID"
  | "KEYS_DESTROYED"
  | "REQUEST_NOT_STRING"
  | "REQUEST_MISSING_PREFIX"
  | "REQUEST_BAD_ENCODING"
  | "REQUEST_BAD_LENGTH"
  | "REQUEST_BAD_CHECKSUM"
  | "REQUEST_UNSUPPORTED_VERSION"
  | "REQUEST_BAD_ADDRESS"
  | "REQUEST_NOT_ED25519"
  | "REQUEST_WRONG_KIND"
  | "REQUEST_BAD_CLAIM"
  | "VAULT_HELPER_FAILED"
  | "PROGRAM_REQUIREMENT_FAILED"
  | "VAULT_UTXO_NOT_FOUND"
  | "VAULT_UTXO_SPENT"
  | "VAULT_INPUTS_INVALID"
  | "INPUTS_NOT_DISTINCT"
  | "REQUEST_INDEX_USED"
  | "REQUEST_ALREADY_PAID"
  | "AMOUNT_INVALID"
  | "PAYMENTS_EMPTY"
  | "SPONSOR_REQUIRED"
  | "SPONSOR_IS_PARTICIPANT"
  | "OWN_REQUEST_FROM_MAIN"
  | "INSUFFICIENT_FUNDS"
  | "OUTPUT_REQUIRED"
  | "OUTPUT_NOT_FOUND"
  | "PUBLIC_LEG_FORBIDDEN"
  | "SIGNER_POLICY_VIOLATION"
  | "MAIN_WALLET_FORBIDDEN"
  | "OWNER_TAG_MISMATCH"
  | "ONETIME_KEY_MISMATCH"
  | "TOKEN_PROGRAM_UNSUPPORTED"
  | "ASSET_UNSUPPORTED"
  | "ASSET_MISMATCH"
  | "USE_UNSHIELD"
  | "TRANSACTION_NOT_FOUND"
  | "MIRROR_MISMATCH"
  | "ALREADY_SPENT"
  | "PROVER_NOT_LOCAL"
  | "ROOT_EXPIRED"
  | "LOOKUP_TABLE_FORBIDDEN"
  | "STATE_IDENTITY_MISMATCH"
  | "NETWORK_EGRESS_BLOCKED"
  | "BUILD_FAILED"
  | "PROVE_FAILED"
  | "SEND_FAILED"
  | "CONFIRM_FAILED"
  | "CONFIRM_UNKNOWN"
  | "SPEND_PENDING"
  | "SNAPSHOT_REJECTED"
  | "SNAPSHOT_HASH_MISMATCH"
  | "WRONG_NETWORK"
  | "RELAY_BAD_TX"
  | "RELAY_NOT_ALLOWED"
  | "RELAY_TOO_EXPENSIVE"
  | "RELAY_RATE_LIMITED"
  | "RELAY_BUDGET_EXHAUSTED"
  | "RELAY_SEND_FAILED"
  | "RELAY_UNAVAILABLE"
  | "RELAY_BAD_SIGNATURE";

export class B2Error extends Error {
  readonly code: B2ErrorCode;
  readonly stage: B2ErrorStage;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(
    code: B2ErrorCode,
    stage: B2ErrorStage,
    message: string,
    options: { cause?: unknown; details?: Record<string, unknown> } = {},
  ) {
    super(`${code}: ${message}`, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "B2Error";
    this.code = code;
    this.stage = stage;
    this.details = options.details === undefined ? undefined : Object.freeze({ ...options.details });
  }
}

/** A short description of an underlying failure, without stack traces or key material. */
export function describeCause(cause: unknown): string {
  if (cause instanceof Error) {
    const code = (cause as { code?: unknown }).code;
    const details = (cause as { details?: { status?: unknown; reason?: unknown } }).details;
    const http =
      details && (details.status !== undefined || details.reason !== undefined)
        ? ` (status ${String(details.status ?? "?")}${details.reason === undefined ? "" : `: ${String(details.reason)}`})`
        : "";
    return `${cause.name}${typeof code === "string" || typeof code === "number" ? ` [${code}]` : ""}: ${cause.message}${http}`;
  }
  return String(cause);
}

/** The program logs a failed preflight simulation carries, if any. */
export function simulationLogs(error: unknown): readonly string[] | undefined {
  for (let current: unknown = error; current instanceof Error; current = current.cause) {
    const context = (current as { context?: { logs?: unknown } }).context;
    if (Array.isArray(context?.logs)) return context.logs as string[];
  }
  return undefined;
}
