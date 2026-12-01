/**
 * The wallet's one IndexedDB database:
 * - `meta`: the keystore (ciphertext, as the desktop's wallet file) and settings;
 * - `state`: the synced state, AES-256-GCM per entry (`state-store.ts`);
 * - `transactions`, `mirror`: public chain data, unencrypted.
 */
export const DB_NAME = "b2-wallet";
const STORES = ["meta", "state", "transactions", "mirror"] as const;
export type Store = (typeof STORES)[number];

let opened: Promise<IDBDatabase> | undefined;

function db(): Promise<IDBDatabase> {
  opened ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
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

function committed(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export async function get<T>(store: Store, key: string): Promise<T | undefined> {
  return (await done((await db()).transaction(store).objectStore(store).get(key))) as T | undefined;
}

export async function put(store: Store, key: string, value: unknown): Promise<void> {
  const tx = (await db()).transaction(store, "readwrite");
  tx.objectStore(store).put(value, key);
  await committed(tx);
}

export async function putAll(store: Store, entries: Iterable<readonly [string, unknown]>): Promise<void> {
  const tx = (await db()).transaction(store, "readwrite");
  const objects = tx.objectStore(store);
  for (const [key, value] of entries) objects.put(value, key);
  await committed(tx);
}

export async function remove(store: Store, keys: readonly string[]): Promise<void> {
  const tx = (await db()).transaction(store, "readwrite");
  for (const key of keys) tx.objectStore(store).delete(key);
  await committed(tx);
}

export async function clear(store: Store): Promise<void> {
  const tx = (await db()).transaction(store, "readwrite");
  tx.objectStore(store).clear();
  await committed(tx);
}

/** Deletes the whole database: the keystore, the encrypted state and the cached chain data. */
export async function destroy(): Promise<void> {
  const current = await opened?.catch(() => undefined);
  current?.close();
  opened = undefined;
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(DB_NAME);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => resolve();
  });
}
