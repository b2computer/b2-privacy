import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Where a wallet keeps each key's synced state (`serializeWallet` output).
 * The state holds notes and amounts but no key material; everything in it can
 * be rebuilt from the mnemonic by syncing again.
 */
export interface StateStore {
  load(index: number): Promise<string | undefined>;
  save(index: number, state: string): Promise<void>;
  /** The wallet's own record: which indices it has handed out. No key material. */
  loadWallet?(): Promise<string | undefined>;
  saveWallet?(state: string): Promise<void>;
  /** Incremental scan state (found outputs, cursor; no key material). */
  loadSync?(): Promise<string | undefined>;
  saveSync?(state: string): Promise<void>;
  clear(): Promise<void>;
}

export class MemoryStateStore implements StateStore {
  readonly #states = new Map<number, string>();
  #wallet: string | undefined;
  #sync: string | undefined;

  async loadWallet(): Promise<string | undefined> {
    return this.#wallet;
  }

  async saveWallet(state: string): Promise<void> {
    this.#wallet = state;
  }

  async loadSync(): Promise<string | undefined> {
    return this.#sync;
  }

  async saveSync(state: string): Promise<void> {
    this.#sync = state;
  }

  async load(index: number): Promise<string | undefined> {
    return this.#states.get(index);
  }

  async save(index: number, state: string): Promise<void> {
    this.#states.set(index, state);
  }

  async clear(): Promise<void> {
    this.#states.clear();
    this.#wallet = undefined;
    this.#sync = undefined;
  }
}

export class FileStateStore implements StateStore {
  readonly #dir: string;

  constructor(dir: string) {
    this.#dir = dir;
  }

  #path(index: number): string {
    return join(this.#dir, `account-${index}.json`);
  }

  async load(index: number): Promise<string | undefined> {
    return this.#read(this.#path(index));
  }

  async save(index: number, state: string): Promise<void> {
    await this.#write(this.#path(index), state);
  }

  async loadWallet(): Promise<string | undefined> {
    return this.#read(join(this.#dir, "wallet.json"));
  }

  async saveWallet(state: string): Promise<void> {
    await this.#write(join(this.#dir, "wallet.json"), state);
  }

  async loadSync(): Promise<string | undefined> {
    return this.#read(join(this.#dir, "sync.json"));
  }

  async saveSync(state: string): Promise<void> {
    await this.#write(join(this.#dir, "sync.json"), state);
  }

  async #read(path: string): Promise<string | undefined> {
    try {
      return await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async #write(path: string, state: string): Promise<void> {
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    await writeFile(path, state, { mode: 0o600 });
  }

  async clear(): Promise<void> {
    await rm(this.#dir, { recursive: true, force: true });
  }
}
