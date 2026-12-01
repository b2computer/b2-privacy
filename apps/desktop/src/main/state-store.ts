import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { StateStore } from "b2-core";

/**
 * b2-core's synced state (notes, amounts, pending transactions; no keys),
 * one AES-256-GCM file per entry under a random key kept in the keystore.
 */
export class EncryptedStateStore implements StateStore {
  readonly #dir: string;
  #key: Uint8Array | undefined;

  constructor(dir: string, key: Uint8Array) {
    this.#dir = dir;
    this.#key = new Uint8Array(key);
  }

  /** Forgets the key; every later call fails. */
  close(): void {
    this.#key?.fill(0);
    this.#key = undefined;
  }

  #need(): Uint8Array {
    if (!this.#key) throw new Error("the state store is closed");
    return this.#key;
  }

  async #read(name: string): Promise<string | undefined> {
    const key = this.#need();
    const bytes = await readFile(join(this.#dir, name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!bytes) return undefined;
    const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
  }

  async #write(name: string, text: string): Promise<void> {
    const key = this.#need();
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    const body = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    const path = join(this.#dir, name);
    await writeFile(`${path}.tmp`, Buffer.concat([nonce, cipher.getAuthTag(), body]), { mode: 0o600 });
    await rename(`${path}.tmp`, path);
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

  async clear(): Promise<void> {
    await rm(this.#dir, { recursive: true, force: true });
  }
}
