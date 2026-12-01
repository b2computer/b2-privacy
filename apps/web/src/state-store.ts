import type { StateStore } from "b2-core";
import { clear, get, put } from "./db.js";

/**
 * The desktop's EncryptedStateStore over IndexedDB: b2-core's synced state
 * (notes, amounts, pending transactions; no keys), one AES-256-GCM record per
 * entry under the random state key kept in the keystore, laid out as the
 * desktop's files are: nonce (12) | tag (16) | ciphertext.
 */
export class EncryptedStateStore implements StateStore {
  #raw: Uint8Array | undefined;
  #key: Promise<CryptoKey> | undefined;

  constructor(key: Uint8Array) {
    this.#raw = new Uint8Array(key);
    this.#key = crypto.subtle.importKey("raw", this.#raw as BufferSource, "AES-GCM", false, ["encrypt", "decrypt"]);
  }

  /** Forgets the key; every later call fails. */
  close(): void {
    this.#raw?.fill(0);
    this.#raw = undefined;
    this.#key = undefined;
  }

  #need(): Promise<CryptoKey> {
    if (!this.#key) throw new Error("the state store is closed");
    return this.#key;
  }

  async #read(name: string): Promise<string | undefined> {
    const key = await this.#need();
    const bytes = await get<Uint8Array>("state", name);
    if (!bytes) return undefined;
    const sealed = new Uint8Array([...bytes.subarray(28), ...bytes.subarray(12, 28)]);
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.subarray(0, 12) as BufferSource }, key, sealed));
  }

  async #write(name: string, text: string): Promise<void> {
    const key = await this.#need();
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, new TextEncoder().encode(text)));
    const record = new Uint8Array(sealed.length + 12);
    record.set(nonce, 0);
    record.set(sealed.subarray(sealed.length - 16), 12);
    record.set(sealed.subarray(0, sealed.length - 16), 28);
    await put("state", name, record);
  }

  load(index: number): Promise<string | undefined> {
    return this.#read(`account-${index}.enc`);
  }

  save(index: number, state: string): Promise<void> {
    return this.#write(`account-${index}.enc`, state);
  }

  loadWallet(): Promise<string | undefined> {
    return this.#read("wallet.enc");
  }

  saveWallet(state: string): Promise<void> {
    return this.#write("wallet.enc", state);
  }

  loadSync(): Promise<string | undefined> {
    return this.#read("sync.enc");
  }

  saveSync(state: string): Promise<void> {
    return this.#write("sync.enc", state);
  }

  loadDeposits(): Promise<string | undefined> {
    return this.#read("deposits.enc");
  }

  saveDeposits(state: string): Promise<void> {
    return this.#write("deposits.enc", state);
  }

  async clear(): Promise<void> {
    await clear("state");
  }
}
