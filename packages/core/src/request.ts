import { ShieldedAddress } from "@heliuslabs/spr";
import { X25519PublicKey } from "@heliuslabs/spr/keypair";
import { sha256 } from "@noble/hashes/sha2.js";
import { getBase58Decoder, getBase58Encoder, type Address } from "@solana/kit";
import { B2Error, type B2ErrorCode } from "./errors.js";

export const REQUEST_PREFIX = "b2:";
/** A one-time address: pay it with `pay`. */
export const REQUEST_VERSION = 1;
/** A vault request: pay it with `vaultDeposit`. */
export const VAULT_REQUEST_VERSION = 2;
/** A reusable vault address: pay it any number of times with `vaultDeposit` or `vaultTransfer`. */
export const VAULT_ADDRESS_VERSION = 3;

/** `ShieldedAddress.toBytes()`: signing (34) || nullifier (32) || viewing (33) public keys. */
const ADDRESS_LENGTH = 99;
const CLAIM_LENGTH = 32;
const VIEWING_KEY_LENGTH = 33;
const CHECKSUM_LENGTH = 4;
const BODY_LENGTH: Readonly<Record<number, number>> = {
  [REQUEST_VERSION]: ADDRESS_LENGTH,
  [VAULT_REQUEST_VERSION]: CLAIM_LENGTH + VIEWING_KEY_LENGTH,
  [VAULT_ADDRESS_VERSION]: VIEWING_KEY_LENGTH + CLAIM_LENGTH,
};
const BN254_SCALAR_ORDER = BigInt("21888242871839275222246405745257275088548364400416034343698204186575808495617");
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]+$/;

const toBase58 = getBase58Decoder();
const fromBase58 = getBase58Encoder();

/** A decoded one-time-address request: the one-time key's full shielded address. */
export interface PaymentRequest {
  readonly version: number;
  readonly address: ShieldedAddress;
  /** The one-time key's Solana address, which is also its public owner tag. */
  readonly solanaAddress: Address;
}

/**
 * A decoded vault request (version 2) or address (version 3): what the vault
 * UTXO commits to, and the viewing key its one-time key is derived from.
 */
export interface VaultRequest {
  readonly version: number;
  /** `Poseidon(TAG_CLAIM, secret)` as a 32-byte big-endian field element. */
  readonly claim: Uint8Array;
  readonly viewingPublicKey: X25519PublicKey;
}

function checksum(body: Uint8Array): Uint8Array {
  return sha256(sha256(body)).slice(0, CHECKSUM_LENGTH);
}

function invalid(code: B2ErrorCode, message: string, cause?: unknown): B2Error {
  return new B2Error(code, "request", message, cause === undefined ? {} : { cause });
}

function encodePayload(version: number, body: Uint8Array): string {
  const head = new Uint8Array(1 + body.length);
  head[0] = version;
  head.set(body, 1);
  const payload = new Uint8Array(head.length + CHECKSUM_LENGTH);
  payload.set(head);
  payload.set(checksum(head), head.length);
  return REQUEST_PREFIX + toBase58.decode(payload);
}

/**
 * `b2:` + base58(version || body || checksum), the checksum being the first
 * 4 bytes of sha256(sha256(version || body)). Parsed without any I/O.
 */
function decodePayload(request: unknown): { version: number; body: Uint8Array } {
  if (typeof request !== "string") {
    throw invalid("REQUEST_NOT_STRING", "a payment request is a string");
  }
  if (!request.startsWith(REQUEST_PREFIX)) {
    throw invalid("REQUEST_MISSING_PREFIX", `a payment request starts with "${REQUEST_PREFIX}"; plain addresses are refused`);
  }
  const encoded = request.slice(REQUEST_PREFIX.length);
  if (!BASE58.test(encoded)) {
    throw invalid("REQUEST_BAD_ENCODING", "the request body is not base58");
  }
  let payload: Uint8Array;
  try {
    payload = new Uint8Array(fromBase58.encode(encoded));
  } catch (cause) {
    throw invalid("REQUEST_BAD_ENCODING", "the request body is not base58", cause);
  }
  if (toBase58.decode(payload) !== encoded) {
    throw invalid("REQUEST_BAD_ENCODING", "the request body is not canonical base58");
  }
  const lengths = Object.values(BODY_LENGTH).map((length) => 1 + length + CHECKSUM_LENGTH);
  if (!lengths.includes(payload.length)) {
    throw invalid("REQUEST_BAD_LENGTH", `unexpected request length ${payload.length}`);
  }
  const head = payload.subarray(0, payload.length - CHECKSUM_LENGTH);
  const expected = checksum(head);
  const actual = payload.subarray(payload.length - CHECKSUM_LENGTH);
  if (!expected.every((byte, index) => byte === actual[index])) {
    throw invalid("REQUEST_BAD_CHECKSUM", "checksum mismatch");
  }
  const version = head[0] ?? 0;
  const bodyLength = BODY_LENGTH[version];
  if (bodyLength === undefined) {
    throw invalid("REQUEST_UNSUPPORTED_VERSION", `unsupported request version ${version}`);
  }
  if (head.length !== 1 + bodyLength) {
    throw invalid("REQUEST_BAD_LENGTH", `version ${version} requests carry ${bodyLength} bytes`);
  }
  return { version, body: head.slice(1) };
}

/** A one-time-address request; the address bytes come from the SDK's own serializer. */
export function encodeRequest(address: ShieldedAddress): string {
  if (address.signingPublicKey.signatureType() !== "ed25519") {
    throw invalid("REQUEST_NOT_ED25519", "a request must name an Ed25519 one-time key");
  }
  const bytes = address.toBytes();
  if (bytes.length !== ADDRESS_LENGTH) {
    throw invalid("REQUEST_BAD_ADDRESS", `expected a ${ADDRESS_LENGTH}-byte shielded address`);
  }
  return encodePayload(REQUEST_VERSION, bytes);
}

export function decodeRequest(request: unknown): PaymentRequest {
  const { version, body } = decodePayload(request);
  if (version !== REQUEST_VERSION) {
    throw invalid("REQUEST_WRONG_KIND", "this is a vault request; pay it with vaultDeposit");
  }
  let address: ShieldedAddress;
  try {
    address = ShieldedAddress.fromBytes(body);
  } catch (cause) {
    throw invalid("REQUEST_BAD_ADDRESS", "the request does not hold a valid shielded address", cause);
  }
  if (address.signingPublicKey.signatureType() !== "ed25519") {
    throw invalid("REQUEST_NOT_ED25519", "a request must name an Ed25519 one-time key");
  }
  return Object.freeze({ version, address, solanaAddress: address.solanaAddress() });
}

function checkClaim(claim: Uint8Array): void {
  if (claim.length !== CLAIM_LENGTH) throw invalid("REQUEST_BAD_CLAIM", "a claim is 32 bytes");
  const value = claim.reduce((sum, byte) => (sum << 8n) | BigInt(byte), 0n);
  if (value >= BN254_SCALAR_ORDER) throw invalid("REQUEST_BAD_CLAIM", "a claim is a BN254 field element");
}

/** A vault request: the recipient's claim and the viewing key the vault UTXO is encrypted to. */
export function encodeVaultRequest(request: Readonly<{ claim: Uint8Array; viewingPublicKey: X25519PublicKey }>): string {
  checkClaim(request.claim);
  const viewing = request.viewingPublicKey.toBytes();
  const body = new Uint8Array(CLAIM_LENGTH + VIEWING_KEY_LENGTH);
  body.set(request.claim);
  body.set(viewing, CLAIM_LENGTH);
  return encodePayload(VAULT_REQUEST_VERSION, body);
}

function viewingKey(bytes: Uint8Array): X25519PublicKey {
  try {
    return X25519PublicKey.fromBytes(bytes);
  } catch (cause) {
    throw invalid("REQUEST_BAD_ADDRESS", "the request does not hold a valid viewing public key", cause);
  }
}

function decodeVault(version: number, body: Uint8Array): VaultRequest {
  const [claim, viewing] =
    version === VAULT_ADDRESS_VERSION
      ? [body.slice(VIEWING_KEY_LENGTH), body.slice(0, VIEWING_KEY_LENGTH)]
      : [body.slice(0, CLAIM_LENGTH), body.slice(CLAIM_LENGTH)];
  checkClaim(claim);
  return Object.freeze({ version, claim, viewingPublicKey: viewingKey(viewing) });
}

export function decodeVaultRequest(request: unknown): VaultRequest {
  const { version, body } = decodePayload(request);
  if (version === REQUEST_VERSION) {
    throw invalid("REQUEST_WRONG_KIND", "this is a one-time-address request; pay it with pay");
  }
  if (version !== VAULT_REQUEST_VERSION) {
    throw invalid("REQUEST_WRONG_KIND", "this is a reusable address, not a one-time vault request");
  }
  return decodeVault(version, body);
}

/** A reusable address: the viewing key V, then the claim C. One per seed. */
export function encodeVaultAddress(address: Readonly<{ viewingPublicKey: X25519PublicKey; claim: Uint8Array }>): string {
  checkClaim(address.claim);
  const body = new Uint8Array(VIEWING_KEY_LENGTH + CLAIM_LENGTH);
  body.set(address.viewingPublicKey.toBytes());
  body.set(address.claim, VIEWING_KEY_LENGTH);
  return encodePayload(VAULT_ADDRESS_VERSION, body);
}

export function decodeVaultAddress(address: unknown): VaultRequest {
  const { version, body } = decodePayload(address);
  if (version !== VAULT_ADDRESS_VERSION) {
    throw invalid("REQUEST_WRONG_KIND", "this is a request, not a reusable address");
  }
  return decodeVault(version, body);
}

/** Anything a vault payment can be made to: a version 2 request or a version 3 address. */
export function decodeVaultPayee(payee: unknown): VaultRequest {
  const { version, body } = decodePayload(payee);
  if (version !== VAULT_REQUEST_VERSION && version !== VAULT_ADDRESS_VERSION) {
    throw invalid("REQUEST_WRONG_KIND", "this is a one-time-address request; pay it with pay");
  }
  return decodeVault(version, body);
}
