import { entropyToMnemonic, mnemonicToEntropy, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { getBase58Decoder, getBase58Encoder } from "@solana/kit";

/**
 * A wallet's seed is its BIP39 entropy (32 bytes for a new wallet). It is
 * shown two ways that import to the same wallet: the private key, the seed
 * in base58, and the recovery phrase, the same seed as words.
 */
const SEED_BYTES = [16, 20, 24, 28, 32];
const PHRASE_WORDS = [12, 15, 18, 21, 24];
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]+$/;

/** A new wallet's recovery phrase: 24 words from 32 random bytes. */
export function newMnemonic(): string {
  const entropy = crypto.getRandomValues(new Uint8Array(32));
  try {
    return entropyToMnemonic(entropy, wordlist);
  } finally {
    entropy.fill(0);
  }
}

/** The private key string of a wallet: its seed in base58. */
export function privateKeyOf(mnemonic: string): string {
  const entropy = mnemonicToEntropy(mnemonic, wordlist);
  try {
    return getBase58Decoder().decode(entropy);
  } finally {
    entropy.fill(0);
  }
}

/** The recovery phrase of a 16- to 32-byte seed. */
export function mnemonicOfSeed(seed: Uint8Array): string {
  if (!SEED_BYTES.includes(seed.length)) throw new Error("a seed is 16 to 32 bytes");
  return entropyToMnemonic(seed, wordlist);
}

export type ParsedSecret = { kind: "phrase" | "key"; mnemonic: string } | { kind: "phrase" | "key" | null; message: string | null };

/** Either a private key string or a recovery phrase, told apart by its shape; `message` says what is wrong. */
export function parseSecret(text: string): ParsedSecret {
  const typed = text.trim();
  if (typed === "") return { kind: null, message: null };
  const words = typed.toLowerCase().split(/\s+/);
  if (words.length > 1) {
    const known = words.filter((word) => wordlist.includes(word)).length;
    if (known * 2 < words.length) return { kind: null, message: "That is not a private key or a recovery phrase." };
    if (!PHRASE_WORDS.includes(words.length)) return { kind: "phrase", message: `A recovery phrase has 12 or 24 words, not ${words.length}.` };
    const phrase = words.join(" ");
    if (!validateMnemonic(phrase, wordlist)) return { kind: "phrase", message: "That recovery phrase is not valid. Check each word." };
    return { kind: "phrase", mnemonic: phrase };
  }
  if (!BASE58.test(typed)) return { kind: "key", message: "That is not a private key or a recovery phrase." };
  const bytes = new Uint8Array(getBase58Encoder().encode(typed));
  try {
    if (bytes.length === 64) return { kind: "key", message: "That is a Solana account key, not a B2 private key." };
    if (!SEED_BYTES.includes(bytes.length)) return { kind: "key", message: "That private key is not valid." };
    return { kind: "key", mnemonic: entropyToMnemonic(bytes, wordlist) };
  } finally {
    bytes.fill(0);
  }
}
