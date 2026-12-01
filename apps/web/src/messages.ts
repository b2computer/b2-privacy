import { B2Error } from "b2-core";
import { KeystoreError } from "./keystore.js";

/** An error the renderer can show: a stable code and a short message. */
export class AppError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly signature?: string,
  ) {
    super(message);
  }
}

/** The desktop's messages, worded for the browser. */
const MESSAGES: Record<string, string> = {
  LOCKED: "The wallet is locked. Unlock it first.",
  WRONG_PASSWORD: "That password is not right.",
  NO_WALLET: "There is no wallet in this browser yet.",
  WALLET_EXISTS: "A wallet already exists in this browser.",
  PASSWORD_TOO_SHORT: "Use a password of at least 8 characters.",
  MNEMONIC_INVALID: "That recovery phrase is not valid.",
  RPC_UNAVAILABLE: "Cannot reach the Solana RPC. The app keeps trying.",
  PROVE_FAILED: "A proof could not be made. Nothing was sent; your funds are unchanged.",
  VAULT_HELPER_FAILED: "A proof could not be made. Nothing was sent; your funds are unchanged.",
  INSUFFICIENT_FUNDS: "Not enough funds for that amount.",
  AMOUNT_INVALID: "Enter an amount greater than zero.",
  ADDRESS_INVALID: "That is not a Solana address.",
  CONFIRM_UNKNOWN: "Sent, but not confirmed yet. It shows as pending and resolves on the next sync.",
  SPEND_PENDING: "Some of these funds are in a transaction that is still pending. Sync first.",
  SEND_FAILED: "The transaction failed on chain. Your funds are unchanged.",
  REQUEST_MISSING_PREFIX: "That is not a b2: address.",
  REQUEST_BAD_CHECKSUM: "That address has a typo (bad checksum).",
  REQUEST_BAD_ENCODING: "That is not a valid address.",
  ASSET_UNSUPPORTED: "That asset is not supported.",
  TOKEN_PROGRAM_UNSUPPORTED: "That token program is not supported.",
  MIRROR_MISMATCH: "The RPC returned data that does not match the chain. Nothing was sent.",
  BUSY: "Another operation is running.",
  PUBLIC_READ_PAUSED: "Public balances are not read while a private send is in progress.",
  RPC_URL_INVALID: "Enter an RPC address that starts with https://.",
  WRONG_NETWORK: "That RPC is not Solana mainnet. Nothing was saved.",
  NETWORK_EGRESS_BLOCKED: "That address is not one this app talks to.",
  RELAY_BAD_TX: "The fee relay refused this transaction. Nothing was sent.",
  RELAY_NOT_ALLOWED: "The fee relay does not pay for this. Nothing was sent.",
  RELAY_TOO_EXPENSIVE: "Too expensive for the fee relay. Pay the fee from your public account.",
  RELAY_RATE_LIMITED: "The fee relay is busy. Try again in a minute.",
  RELAY_BUDGET_EXHAUSTED: "The fee relay's budget is used up. Pay the fee from your public account.",
  RELAY_SEND_FAILED: "The fee relay could not send it. Your funds are unchanged.",
  RELAY_UNAVAILABLE: "Cannot reach the fee relay. Try again, or pay the fee yourself.",
  RELAY_BAD_SIGNATURE: "The fee relay's answer did not match. Check History before trying again.",
  SNAPSHOT_REJECTED: "The chain snapshot did not match the chain. Try again, or sync from the chain's first transaction instead.",
  SNAPSHOT_UNAVAILABLE: "The chain snapshot could not be downloaded. Check your connection and try again.",
  SYNCING: "The wallet is still syncing. Try again when it is in sync.",
  KEYS_UNAVAILABLE: "The proving keys could not be downloaded. Check your connection and try again.",
  CAP_DEPOSIT: "This deposit is above the current per-deposit limit.",
  CAP_TOTAL: "The pool limit has been reached. Try a smaller amount later.",
  CAP_ASSET: "The beta takes only SOL.",
  OUTDATED_CLIENT: "This version of B2 is out of date. Reload the page or update the app.",
  MOVE_BUSY: "B2 is busy right now. Your transfer is safe and continues automatically.",
  MOVE_CODE: "Enter a transfer code.",
  DEPOSIT_BUSY: "B2 is busy right now. Your deposit is safe and continues automatically.",
};

/** The vault program's cap errors (`mainnet-beta`), by custom error code. */
const CAP_ERRORS: Record<number, string> = { 9011: "CAP_DEPOSIT", 9012: "CAP_TOTAL", 9013: "CAP_ASSET" };
/** The program's `OutdatedClient`: a transaction in the layout before its last upgrade. */
const OUTDATED_CLIENT = 9018;

export function messageFor(code: string): string {
  return MESSAGES[code] ?? "Something went wrong.";
}

/** Maps any failure to an AppError with a short message; no secret is ever in it. */
export function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (error instanceof KeystoreError) return new AppError(error.code, messageFor(error.code));
  if (error instanceof B2Error) {
    const signature = typeof error.details?.["signature"] === "string" ? (error.details["signature"] as string) : undefined;
    const custom = /"Custom":"?(\d+)/.exec(JSON.stringify(error.details?.["err"] ?? null))?.[1];
    if (custom && Number(custom) === OUTDATED_CLIENT) return new AppError("OUTDATED_CLIENT", messageFor("OUTDATED_CLIENT"), signature);
    const cap = error.code === "SEND_FAILED" && custom ? CAP_ERRORS[Number(custom)] : undefined;
    if (cap) return new AppError(cap, messageFor(cap), signature);
    if (/fetch failed|Failed to fetch|NetworkError|ECONNREFUSED/i.test(`${error.message} ${String((error as { cause?: unknown }).cause ?? "")}`)) return new AppError("RPC_UNAVAILABLE", messageFor("RPC_UNAVAILABLE"));
    return new AppError(error.code, messageFor(error.code), signature);
  }
  const text = String((error as { message?: unknown })?.message ?? error);
  if (/fetch failed|Failed to fetch|NetworkError/i.test(text)) return new AppError("RPC_UNAVAILABLE", messageFor("RPC_UNAVAILABLE"));
  return new AppError("UNKNOWN", messageFor("UNKNOWN"));
}
