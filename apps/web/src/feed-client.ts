import type { WebFeed } from "b2-core";
import { sha256Hex } from "./pins.js";

/**
 * The delta feed (apps/feed), from the app's own origin: the manifest, then
 * each chunk not cached yet, each checked against the manifest's sha256. Every
 * request is the same for every user: a fixed path, no query, no header of
 * its own. Chunks are kept in their own IndexedDB database by sha256 (public
 * chain data, kept when a wallet is removed), so a later restore downloads
 * only new ones.
 */
export interface FeedCache {
  get(sha256: string): Promise<Uint8Array | undefined>;
  put(sha256: string, bytes: Uint8Array): Promise<void>;
  remove(sha256s: readonly string[]): Promise<void>;
}

export interface LoadedFeed {
  readonly feed: WebFeed;
  readonly chunks: number;
  readonly downloaded: number;
  readonly sha256s: readonly string[];
}

/** A chunk that is not the one the manifest names: the whole feed is set aside. */
export class FeedRejected extends Error {}

interface ManifestChunk {
  readonly name: string;
  readonly firstSlot: number;
  readonly lastSlot: number;
  readonly sha256: string;
}

const CHUNK = /^\d+-\d+\.bin\.gz$/;
const HEX = /^[0-9a-f]{64}$/;

async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
}

/**
 * The feed after the snapshot whose sha256 is `base`; undefined when there is
 * none for it (no manifest, another base, unreachable). Throws FeedRejected
 * when a chunk's bytes are not the manifest's.
 */
export async function loadFeed(base: string, cache: FeedCache, fetchImpl: typeof fetch = fetch): Promise<LoadedFeed | undefined> {
  const response = await fetchImpl("/feed/manifest.json").catch(() => undefined);
  if (!response?.ok) return undefined;
  const manifest = (await response.json().catch(() => undefined)) as { version?: unknown; base?: { sha256?: unknown }; chunks?: unknown } | undefined;
  if (manifest?.version !== 1 || manifest.base?.sha256 !== base || !Array.isArray(manifest.chunks)) return undefined;
  const chunks = manifest.chunks as ManifestChunk[];
  for (const [index, chunk] of chunks.entries()) {
    if (typeof chunk?.name !== "string" || !CHUNK.test(chunk.name) || typeof chunk.sha256 !== "string" || !HEX.test(chunk.sha256)) throw new FeedRejected("the feed's manifest is malformed");
    if (index > 0 && chunk.firstSlot < chunks[index - 1]!.lastSlot) throw new FeedRejected("the feed's chunks are out of order");
  }
  let downloaded = 0;
  const bodies = await Promise.all(
    chunks.map(async (chunk) => {
      let bytes = await cache.get(chunk.sha256).catch(() => undefined);
      if (!bytes || (await sha256Hex(bytes)) !== chunk.sha256) {
        const fetched = await fetchImpl(`/feed/chunks/${chunk.name}`).catch(() => undefined);
        if (!fetched?.ok) throw new FeedRejected(`chunk ${chunk.name} could not be downloaded`);
        bytes = new Uint8Array(await fetched.arrayBuffer());
        downloaded++;
        if ((await sha256Hex(bytes)) !== chunk.sha256) throw new FeedRejected(`chunk ${chunk.name}: its sha256 is not the manifest's`);
        await cache.put(chunk.sha256, bytes).catch(() => undefined);
      }
      return gunzip(bytes);
    }),
  );
  const listing: { signature: string; ok: boolean; slot: string }[] = [];
  const records: string[] = [];
  for (const body of bodies) {
    for (const line of new TextDecoder().decode(body).split("\n")) {
      if (line === "") continue;
      const entry = JSON.parse(line) as { version?: number; signature?: unknown; slot?: unknown; ok?: unknown };
      if (typeof entry.signature !== "string" || typeof entry.slot !== "string") throw new FeedRejected("a feed line is malformed");
      if (entry.version === 2) {
        listing.push({ signature: entry.signature, ok: true, slot: entry.slot });
        records.push(line);
      } else if (entry.ok === false) listing.push({ signature: entry.signature, ok: false, slot: entry.slot });
      else throw new FeedRejected("a feed line is malformed");
    }
  }
  return { feed: { listing, records }, chunks: chunks.length, downloaded, sha256s: chunks.map((chunk) => chunk.sha256) };
}

/** The feed's chunks in IndexedDB database `b2-feed`. */
export function indexedDbFeedCache(): FeedCache {
  let opened: Promise<IDBDatabase> | undefined;
  const db = () =>
    (opened ??= new Promise((resolve, reject) => {
      const request = indexedDB.open("b2-feed", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("chunks");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }));
  const run = async <T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> => {
    const tx = (await db()).transaction("chunks", mode);
    const request = work(tx.objectStore("chunks"));
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    return request ? request.result : undefined;
  };
  return {
    get: async (sha256) => {
      const value = await run<unknown>("readonly", (store) => store.get(sha256));
      return value instanceof Uint8Array ? value : undefined;
    },
    put: async (sha256, bytes) => void (await run("readwrite", (store) => void store.put(bytes, sha256))),
    remove: async (sha256s) => void (await run("readwrite", (store) => void sha256s.forEach((key) => store.delete(key)))),
  };
}
