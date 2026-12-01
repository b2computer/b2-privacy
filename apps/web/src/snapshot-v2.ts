import { decodeScanPart, decodeWebSnapshotCore, type WebSnapshotCore } from "b2-core";
import { CONFIG } from "./config.js";
import { fetchPinned } from "./pins.js";

/**
 * The version 2 snapshot (b2-core websnapshot2.ts): the tree state, and the
 * scan data in parts. Each file is pinned; the tree state is then checked
 * against the tree account by TreeMirror.importStateSnapshot.
 */

async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
}

/** The tree state: the listing and the built trees. `onProgress` hears the compressed bytes received. */
export async function loadSnapshotCore(onProgress?: (loaded: number, total: number) => void): Promise<WebSnapshotCore> {
  const v2 = CONFIG.snapshotV2;
  if (!v2) throw new Error("this build has no version 2 snapshot");
  const bytes = await fetchPinned({ label: v2.core.label, url: v2.core.path, sha256: v2.core.sha256, bytes: v2.core.bytes }, onProgress ? { onProgress: (loaded) => onProgress(loaded, v2.core.bytes) } : {});
  return decodeWebSnapshotCore(await gunzip(bytes));
}

const parts = new Map<number, Promise<Map<string, readonly unknown[]>>>();

function part(index: number): Promise<Map<string, readonly unknown[]>> {
  let loading = parts.get(index);
  if (!loading) {
    const file = CONFIG.snapshotV2!.parts[index]!;
    loading = (async () => {
      const bytes = await fetchPinned({ label: file.label, url: file.path, sha256: file.sha256, bytes: file.bytes });
      return new Map(decodeScanPart(await gunzip(bytes)).map((entry) => [entry.signature, entry.events] as const));
    })();
    loading.catch(() => parts.delete(index));
    parts.set(index, loading);
  }
  return loading;
}

/** Starts every scan part's download: a wallet without a creation slot (a restore) reads them all. */
export function prefetchScanParts(): void {
  for (let index = 0; index < (CONFIG.snapshotV2?.parts.length ?? 0); index++) part(index).catch(() => undefined);
}

/**
 * The mirror's event source: the events of the listed transactions it asks
 * for, from the scan parts that cover their positions (each part downloaded
 * once per session); an entry is taken only for the transaction with its
 * signature. Positions past the snapshot are left to the raw records.
 */
export function scanEventSource(): ((wanted: readonly { readonly position: number; readonly signature: string }[]) => Promise<ReadonlyMap<string, readonly unknown[]>>) | undefined {
  const v2 = CONFIG.snapshotV2;
  if (!v2) return undefined;
  return async (wanted) => {
    const needed = new Set<number>();
    for (const entry of wanted) {
      const index = v2.parts.findIndex((file) => entry.position >= file.from && entry.position < file.to);
      if (index >= 0) needed.add(index);
    }
    const loaded = await Promise.all([...needed].map(part));
    const out = new Map<string, readonly unknown[]>();
    for (const entry of wanted) {
      for (const events of loaded) {
        const found = events.get(entry.signature);
        if (found) {
          out.set(entry.signature, found);
          break;
        }
      }
    }
    return out;
  };
}
