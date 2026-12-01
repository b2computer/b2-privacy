import { argon2id } from "hash-wasm";
import { get, put, remove } from "./db.js";

/**
 * The desktop keystore's scheme in the browser: the recovery phrase and a
 * random state key, encrypted together with AES-256-GCM (WebCrypto) under a
 * key that Argon2id (hash-wasm, WebAssembly) derives from the password, with
 * the desktop's parameters and file layout. The record lives in IndexedDB;
 * the private address beside the ciphertext names the wallet on the unlock screen.
 */
const KEY = "keystore";
export const ARGON2ID = Object.freeze({ library: "hash-wasm 4.13.0 (argon2id, WebAssembly)", memoryKiB: 65_536, passes: 3, parallelism: 1, keyBytes: 32 });

interface KeystoreRecord {
  readonly format: "b2-keystore";
  readonly version: 1;
  readonly kdf: { readonly name: "argon2id"; readonly memoryKiB: number; readonly passes: number; readonly parallelism: number; readonly salt: string };
  readonly cipher: { readonly name: "aes-256-gcm"; readonly nonce: string; readonly tag: string; readonly ciphertext: string };
  readonly address: string;
}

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

const b64 = (bytes: Uint8Array) => btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
const unb64 = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

async function derive(password: string, salt: Uint8Array, params: { memoryKiB: number; passes: number; parallelism: number }): Promise<Uint8Array> {
  return argon2id({ password, salt, parallelism: params.parallelism, iterations: params.passes, memorySize: params.memoryKiB, hashLength: ARGON2ID.keyBytes, outputType: "binary" });
}

async function aesKey(raw: Uint8Array, usage: KeyUsage): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", raw as BufferSource, "AES-GCM", false, [usage]);
}

export async function writeKeystore(password: string, secrets: Secrets, address: string): Promise<void> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const raw = await derive(password, salt, ARGON2ID);
  const key = await aesKey(raw, "encrypt");
  raw.fill(0);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify({ mnemonic: secrets.mnemonic, stateKey: b64(secrets.stateKey) }));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, plaintext));
  plaintext.fill(0);
  const record: KeystoreRecord = {
    format: "b2-keystore",
    version: 1,
    kdf: { name: "argon2id", memoryKiB: ARGON2ID.memoryKiB, passes: ARGON2ID.passes, parallelism: ARGON2ID.parallelism, salt: b64(salt) },
    cipher: { name: "aes-256-gcm", nonce: b64(nonce), tag: b64(sealed.subarray(sealed.length - 16)), ciphertext: b64(sealed.subarray(0, sealed.length - 16)) },
    address,
  };
  await put("meta", KEY, JSON.stringify(record));
}

async function readRecord(): Promise<KeystoreRecord | undefined> {
  const text = await get<string>("meta", KEY);
  if (text === undefined) return undefined;
  const record = JSON.parse(text) as KeystoreRecord;
  if (record.format !== "b2-keystore" || record.version !== 1 || record.kdf?.name !== "argon2id" || record.cipher?.name !== "aes-256-gcm") throw new KeystoreError("KEYSTORE_CORRUPT", "the wallet record is not a version 1 keystore");
  return record;
}

export async function keystoreAddress(): Promise<string | undefined> {
  return (await readRecord())?.address;
}

/**
 * A device wallet: the same secrets, encrypted with AES-256-GCM under a key
 * WebCrypto generated non-extractable and IndexedDB keeps as a CryptoKey.
 * No password: anyone who can run this site's code in this browser profile
 * can open it, nobody can copy the key out of it.
 */
const DEVICE = "device";
const DEVICE_KEY = "device-key";
const BACKED_UP = "backed-up";
const CREATED_SLOT = "created-slot";
const DERIVED = "derived";

interface DeviceRecord {
  readonly format: "b2-device";
  readonly version: 1;
  readonly nonce: string;
  readonly ciphertext: string;
  readonly address: string;
}

export type WalletKind = "device" | "password";

async function deviceKey(): Promise<CryptoKey> {
  const stored = await get<CryptoKey>("meta", DEVICE_KEY);
  if (stored) return stored;
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  await put("meta", DEVICE_KEY, key);
  return key;
}

export async function writeDevice(secrets: Secrets, address: string): Promise<void> {
  const key = await deviceKey();
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify({ mnemonic: secrets.mnemonic, stateKey: b64(secrets.stateKey) }));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, plaintext));
  plaintext.fill(0);
  const record: DeviceRecord = { format: "b2-device", version: 1, nonce: b64(nonce), ciphertext: b64(sealed), address };
  await put("meta", DEVICE, JSON.stringify(record));
}

async function readDeviceRecord(): Promise<DeviceRecord | undefined> {
  const text = await get<string>("meta", DEVICE);
  if (text === undefined) return undefined;
  const record = JSON.parse(text) as DeviceRecord;
  if (record.format !== "b2-device" || record.version !== 1) throw new KeystoreError("KEYSTORE_CORRUPT", "the wallet record is not a version 1 device record");
  return record;
}

export async function readDevice(): Promise<Secrets> {
  const record = await readDeviceRecord();
  const key = await get<CryptoKey>("meta", DEVICE_KEY);
  if (!record || !key) throw new KeystoreError("NO_WALLET", "there is no wallet in this browser");
  let plaintext: Uint8Array;
  try {
    plaintext = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(record.nonce) as BufferSource }, key, unb64(record.ciphertext) as BufferSource));
  } catch {
    throw new KeystoreError("KEYSTORE_CORRUPT", "the wallet record does not open with this device's key");
  }
  const parsed = JSON.parse(new TextDecoder().decode(plaintext)) as { mnemonic: string; stateKey: string };
  plaintext.fill(0);
  return { mnemonic: parsed.mnemonic, stateKey: unb64(parsed.stateKey) };
}

/** The wallet on this device, if any: a device wallet, or a password wallet from before. */
export async function storedWallet(): Promise<{ kind: WalletKind; address: string; backedUp: boolean; derived: boolean } | undefined> {
  const device = await readDeviceRecord();
  if (device) return { kind: "device", address: device.address, backedUp: (await get<boolean>("meta", BACKED_UP)) === true, derived: (await get<boolean>("meta", DERIVED)) === true };
  const address = await keystoreAddress();
  return address === undefined ? undefined : { kind: "password", address, backedUp: true, derived: false };
}

export async function setBackedUp(): Promise<void> {
  await put("meta", BACKED_UP, true);
}

export async function setDerived(derived: boolean): Promise<void> {
  if (derived) await put("meta", DERIVED, true);
  else await remove("meta", [DERIVED]);
}

/** After a password wallet became a device wallet: its password record goes. */
export async function removePasswordRecord(): Promise<void> {
  await remove("meta", [KEY]);
}

/** Every record of the wallet on this device, and nothing else in `meta`. */
export async function forgetWalletRecords(): Promise<void> {
  await remove("meta", [KEY, DEVICE, DEVICE_KEY, BACKED_UP, CREATED_SLOT, DERIVED]);
}

/** The slot a wallet created on this device was created at (public: a slot number); none for an imported one. */
export async function createdSlot(): Promise<bigint | undefined> {
  const value = await get<string>("meta", CREATED_SLOT);
  return value !== undefined && /^\d+$/.test(value) ? BigInt(value) : undefined;
}

export async function setCreatedSlot(slot: bigint | undefined): Promise<void> {
  if (slot === undefined) await remove("meta", [CREATED_SLOT]);
  else await put("meta", CREATED_SLOT, slot.toString());
}

export async function readKeystore(password: string): Promise<Secrets> {
  const record = await readRecord();
  if (!record) throw new KeystoreError("NO_WALLET", "there is no wallet in this browser");
  const raw = await derive(password, unb64(record.kdf.salt), record.kdf);
  const key = await aesKey(raw, "decrypt");
  raw.fill(0);
  const sealed = new Uint8Array([...unb64(record.cipher.ciphertext), ...unb64(record.cipher.tag)]);
  let plaintext: Uint8Array;
  try {
    plaintext = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(record.cipher.nonce) as BufferSource }, key, sealed));
  } catch {
    throw new KeystoreError("WRONG_PASSWORD", "wrong password");
  }
  const parsed = JSON.parse(new TextDecoder().decode(plaintext)) as { mnemonic: string; stateKey: string };
  plaintext.fill(0);
  return { mnemonic: parsed.mnemonic, stateKey: unb64(parsed.stateKey) };
}
