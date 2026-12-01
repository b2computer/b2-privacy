import type { StateStore, TransactionCache } from "b2-core";

/** One IndexedDB database per page origin: `transactions` (public chain data), `state` (synced notes, no keys), `files` (circuit artifacts). */
const DB = "b2-page";
const STORES = ["transactions", "state", "files"] as const;
type Store = (typeof STORES)[number];

let opened: Promise<IDBDatabase> | undefined;

function db(): Promise<IDBDatabase> {
  opened ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(DB, 1);
    request.onupgradeneeded = () => {
      for (const store of STORES) if (!request.result.objectStoreNames.contains(store)) request.result.createObjectStore(store);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return opened;
}

function done<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function idbGet<T>(store: Store, key: string): Promise<T | undefined> {
  return (await done((await db()).transaction(store).objectStore(store).get(key))) as T | undefined;
}

export async function idbPut(store: Store, key: string, value: unknown): Promise<void> {
  const tx = (await db()).transaction(store, "readwrite");
  tx.objectStore(store).put(value, key);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/** Puts many entries in one IndexedDB transaction. */
export async function idbPutAll(store: Store, entries: Iterable<readonly [string, unknown]>): Promise<void> {
  const tx = (await db()).transaction(store, "readwrite");
  const objects = tx.objectStore(store);
  for (const [key, value] of entries) objects.put(value, key);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function idbCount(store: Store): Promise<number> {
  return done((await db()).transaction(store).objectStore(store).count());
}

export async function idbClear(store: Store): Promise<void> {
  const tx = (await db()).transaction(store, "readwrite");
  tx.objectStore(store).clear();
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/** The mirror's and history's raw transactions, keyed by signature. */
export class IndexedDbTransactionCache implements TransactionCache {
  async get(signature: string): Promise<string | undefined> {
    return idbGet<string>("transactions", signature);
  }

  async put(signature: string, record: string): Promise<void> {
    await idbPut("transactions", signature, record);
  }
}

/** A wallet's synced state under `prefix` (one prefix per seed). */
export class IndexedDbStateStore implements StateStore {
  readonly #prefix: string;

  constructor(prefix: string) {
    this.#prefix = prefix;
  }

  async load(index: number): Promise<string | undefined> {
    return idbGet<string>("state", `${this.#prefix}/account-${index}`);
  }

  async save(index: number, state: string): Promise<void> {
    await idbPut("state", `${this.#prefix}/account-${index}`, state);
  }

  async loadWallet(): Promise<string | undefined> {
    return idbGet<string>("state", `${this.#prefix}/wallet`);
  }

  async saveWallet(state: string): Promise<void> {
    await idbPut("state", `${this.#prefix}/wallet`, state);
  }

  async clear(): Promise<void> {
    const tx = (await db()).transaction("state", "readwrite");
    const range = IDBKeyRange.bound(`${this.#prefix}/`, `${this.#prefix}/\uffff`);
    tx.objectStore("state").delete(range);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
}
