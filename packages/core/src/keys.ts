import { ShieldedKeypair, SigningKey, initializePoseidon, type Bytes32 } from "@heliuslabs/spr";
import { hmac } from "@noble/hashes/hmac.js";
import { sha512 } from "@noble/hashes/sha2.js";
import { generateMnemonic as bip39Mnemonic, mnemonicToSeedSync, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import type { Address } from "@solana/kit";
import { B2Error } from "./errors.js";

/** `m/44'/501'/0'/0'` is the user's main wallet; every higher index is a one-time receive key. */
export const MAIN_WALLET_INDEX = 0;

const HARDENED = 0x8000_0000;
const SLIP10_ED25519_KEY = new TextEncoder().encode("ed25519 seed");
/** The HMAC key of every vault secret: `vault/secret/v1`, brand-neutral. */
export const VAULT_SECRET_LABEL = "vault/secret/v1";
const VAULT_SECRET_KEY = new TextEncoder().encode(VAULT_SECRET_LABEL);
/** The HMAC key of the reusable address's spend secret, over the wallet seed. */
export const VAULT_ADDRESS_SECRET_LABEL = "vault/address/secret/v1";
/** The HMAC key of the reusable address's viewing key material, over the wallet seed. */
export const VAULT_ADDRESS_VIEW_LABEL = "vault/address/view/v1";
const VAULT_ADDRESS_SECRET_KEY = new TextEncoder().encode(VAULT_ADDRESS_SECRET_LABEL);
const VAULT_ADDRESS_VIEW_KEY = new TextEncoder().encode(VAULT_ADDRESS_VIEW_LABEL);

export function derivationPath(index: number): string {
  checkIndex(index);
  return `m/44'/501'/${index}'/0'`;
}

/** A fresh 24-word BIP39 mnemonic. */
export function generateMnemonic(): string {
  return bip39Mnemonic(wordlist, 256);
}

/**
 * SLIP-0010 ed25519 private key for a fully hardened path. Ed25519 has no
 * public derivation, so a non-hardened index is refused rather than hardened
 * silently.
 */
export function slip10Ed25519(seed: Uint8Array, path: readonly number[]): Uint8Array {
  let node = hmac(sha512, SLIP10_ED25519_KEY, seed);
  for (const index of path) {
    if (!Number.isInteger(index) || index < HARDENED || index > 0xffff_ffff) {
      node.fill(0);
      throw new B2Error("SLIP10_PATH_INVALID", "keys", "SLIP-0010 ed25519 derivation needs hardened indices");
    }
    const data = new Uint8Array(37);
    data.set(node.subarray(0, 32), 1);
    new DataView(data.buffer).setUint32(33, index, false);
    const next = hmac(sha512, node.subarray(32), data);
    data.fill(0);
    node.fill(0);
    node = next;
  }
  const key = node.slice(0, 32);
  node.fill(0);
  return key;
}

function checkIndex(index: number): void {
  if (!Number.isSafeInteger(index) || index < 0 || index >= HARDENED) {
    throw new B2Error("KEY_INDEX_INVALID", "keys", "key index must be an integer in [0, 2^31)", {
      details: { index },
    });
  }
}

/**
 * Every key a user holds, derived from one BIP39 mnemonic: Solana signing keys
 * by SLIP-0010 at `m/44'/501'/i'/0'`, shielded keys by
 * `ShieldedKeypair.fromKeypair` over the same signing key.
 */
export class B2Keys {
  #seed: Uint8Array | undefined;
  readonly #keypairs = new Map<number, ShieldedKeypair>();

  private constructor(seed: Uint8Array) {
    this.#seed = seed;
  }

  /** Loads the SDK's Poseidon hasher, which shielded key derivation needs. */
  static async fromMnemonic(mnemonic: string): Promise<B2Keys> {
    if (typeof mnemonic !== "string" || !validateMnemonic(mnemonic, wordlist)) {
      throw new B2Error("MNEMONIC_INVALID", "keys", "not a valid English BIP39 mnemonic");
    }
    await initializePoseidon();
    return new B2Keys(mnemonicToSeedSync(mnemonic));
  }

  #signingSecret(index: number): Uint8Array {
    if (this.#seed === undefined) {
      throw new B2Error("KEYS_DESTROYED", "keys", "these keys were destroyed");
    }
    return slip10Ed25519(this.#seed, [44 + HARDENED, 501 + HARDENED, index + HARDENED, HARDENED]);
  }

  #keypair(index: number): ShieldedKeypair {
    checkIndex(index);
    const cached = this.#keypairs.get(index);
    if (cached) return cached;
    const secret = this.#signingSecret(index);
    try {
      const keypair = ShieldedKeypair.fromKeypair(SigningKey.fromEd25519Bytes(secret as Bytes32));
      this.#keypairs.set(index, keypair);
      return keypair;
    } finally {
      secret.fill(0);
    }
  }

  /** The main wallet's keypair (i = 0). */
  mainKeypair(): ShieldedKeypair {
    return this.#keypair(MAIN_WALLET_INDEX);
  }

  /** A one-time receive key (i >= 1). */
  receiveKeypair(index: number): ShieldedKeypair {
    checkIndex(index);
    if (index === MAIN_WALLET_INDEX) {
      throw new B2Error("KEY_INDEX_INVALID", "keys", "index 0 is the main wallet, not a receive key", {
        details: { index },
      });
    }
    return this.#keypair(index);
  }

  /**
   * The vault secret of one-time key `index` (>= 1), as a 32-byte big-endian
   * field element: 31 bytes of HMAC-SHA512 over the key's SLIP-0010 secret,
   * so it always fits the field and the mnemonic alone recovers it. The
   * caller zeroes the returned buffer.
   */
  vaultSecret(index: number): Uint8Array {
    this.receiveKeypair(index);
    const signing = this.#signingSecret(index);
    const mac = hmac(sha512, VAULT_SECRET_KEY, signing);
    try {
      const secret = new Uint8Array(32);
      secret.set(mac.subarray(0, 31), 1);
      return secret;
    } finally {
      mac.fill(0);
      signing.fill(0);
    }
  }

  #seedMac(key: Uint8Array): Uint8Array {
    if (this.#seed === undefined) {
      throw new B2Error("KEYS_DESTROYED", "keys", "these keys were destroyed");
    }
    return hmac(sha512, key, this.#seed);
  }

  /**
   * The reusable address's spend secret: 31 bytes of HMAC-SHA512 over the
   * wallet seed, as a 32-byte big-endian field element. One per seed. The
   * caller zeroes the returned buffer.
   */
  addressSecret(): Uint8Array {
    const mac = this.#seedMac(VAULT_ADDRESS_SECRET_KEY);
    try {
      const secret = new Uint8Array(32);
      secret.set(mac.subarray(0, 31), 1);
      return secret;
    } finally {
      mac.fill(0);
    }
  }

  /**
   * The reusable address's viewing key material: HMAC-SHA512 over the wallet
   * seed, which the helper reduces to the Curve25519 scalar v. The caller
   * zeroes the returned buffer.
   */
  addressViewMaterial(): Uint8Array {
    return this.#seedMac(VAULT_ADDRESS_VIEW_KEY);
  }

  /** The Solana address of key `index`; public information. */
  solanaAddress(index: number): Address {
    return this.#keypair(index).shieldedAddress().solanaAddress();
  }

  mainAddress(): Address {
    return this.solanaAddress(MAIN_WALLET_INDEX);
  }

  destroy(): void {
    for (const keypair of this.#keypairs.values()) keypair.destroy();
    this.#keypairs.clear();
    this.#seed?.fill(0);
    this.#seed = undefined;
  }
}
