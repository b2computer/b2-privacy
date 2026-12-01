import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { argon2idAsync } from "@noble/hashes/argon2.js";

/**
 * The wallet file in the app's user-data folder: the recovery phrase and a
 * random state key, encrypted together with AES-256-GCM under a key that
 * Argon2id derives from the user's password. Nothing in it is readable
 * without the password; the private address is kept beside it in the clear
 * so the unlock screen can name the wallet.
 */
export const KEYSTORE_FILE = "wallet.b2key";
export const ARGON2ID = Object.freeze({ library: "@noble/hashes 2.4.0 (argon2idAsync, pure JavaScript)", memoryKiB: 65_536, passes: 3, parallelism: 1, keyBytes: 32 });

interface KeystoreFile {
  readonly format: "b2-keystore";
  readonly version: 1;
  readonly kdf: { readonly name: "argon2id"; readonly memoryKiB: number; readonly passes: number; readonly parallelism: number; readonly salt: string };
  readonly cipher: { readonly name: "aes-256-gcm"; readonly nonce: string; readonly tag: string; readonly ciphertext: string };
  readonly address: string;
}

/** What the file protects. */
export interface Secrets {
  readonly mnemonic: string;
  /** Encrypts the wallet's synced state (notes and amounts). */
  readonly stateKey: Uint8Array;
}

export class KeystoreError extends Error {
  constructor(readonly code: "WRONG_PASSWORD" | "NO_WALLET" | "KEYSTORE_CORRUPT", message: string) {
    super(message);
  }
}

async function derive(password: string, salt: Uint8Array, params: { memoryKiB: number; passes: number; parallelism: number }): Promise<Uint8Array> {
  return argon2idAsync(new TextEncoder().encode(password), salt, { m: params.memoryKiB, t: params.passes, p: params.parallelism, dkLen: ARGON2ID.keyBytes, asyncTick: 10 });
}

export async function writeKeystore(dir: string, password: string, secrets: Secrets, address: string): Promise<void> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, ARGON2ID);
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const plaintext = Buffer.from(JSON.stringify({ mnemonic: secrets.mnemonic, stateKey: Buffer.from(secrets.stateKey).toString("base64") }), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  plaintext.fill(0);
  key.fill(0);
  const file: KeystoreFile = {
    format: "b2-keystore",
    version: 1,
    kdf: { name: "argon2id", memoryKiB: ARGON2ID.memoryKiB, passes: ARGON2ID.passes, parallelism: ARGON2ID.parallelism, salt: salt.toString("base64") },
    cipher: { name: "aes-256-gcm", nonce: nonce.toString("base64"), tag: cipher.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64") },
    address,
  };
  const path = join(dir, KEYSTORE_FILE);
  await writeFile(`${path}.tmp`, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
  await rename(`${path}.tmp`, path);
}

async function readFileJson(dir: string): Promise<KeystoreFile | undefined> {
  const text = await readFile(join(dir, KEYSTORE_FILE), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (text === undefined) return undefined;
  const file = JSON.parse(text) as KeystoreFile;
  if (file.format !== "b2-keystore" || file.version !== 1 || file.kdf?.name !== "argon2id" || file.cipher?.name !== "aes-256-gcm") throw new KeystoreError("KEYSTORE_CORRUPT", "the wallet file is not a version 1 keystore");
  return file;
}

/** The private address stored beside the ciphertext, or undefined when there is no wallet. */
export async function keystoreAddress(dir: string): Promise<string | undefined> {
  return (await readFileJson(dir))?.address;
}

export async function readKeystore(dir: string, password: string): Promise<Secrets> {
  const file = await readFileJson(dir);
  if (!file) throw new KeystoreError("NO_WALLET", "there is no wallet on this computer");
  const key = await derive(password, Buffer.from(file.kdf.salt, "base64"), file.kdf);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(file.cipher.nonce, "base64"));
    decipher.setAuthTag(Buffer.from(file.cipher.tag, "base64"));
    let plaintext: Buffer;
    try {
      plaintext = Buffer.concat([decipher.update(Buffer.from(file.cipher.ciphertext, "base64")), decipher.final()]);
    } catch {
      throw new KeystoreError("WRONG_PASSWORD", "wrong password");
    }
    const parsed = JSON.parse(plaintext.toString("utf8")) as { mnemonic: string; stateKey: string };
    plaintext.fill(0);
    return { mnemonic: parsed.mnemonic, stateKey: new Uint8Array(Buffer.from(parsed.stateKey, "base64")) };
  } finally {
    key.fill(0);
  }
}
