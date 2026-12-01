import type { DecodedWebSnapshot } from "b2-core";
import { CONFIG } from "./config.js";
import { PinError, fetchPinned, sha256Hex, type FetchPinnedOptions } from "./pins.js";

/** The snapshot downloaded and decoded in its own worker (`snapshot-worker.ts`), with the engine's compiled vault helper. */
export function decodeInWorker(helper: WebAssembly.Module, onProgress: (loaded: number, total: number) => void, onDecode: () => void): Promise<DecodedWebSnapshot> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./snapshot-worker.ts", import.meta.url), { type: "module", name: "b2-snapshot" });
    const finish = () => worker.terminate();
    worker.addEventListener("message", (message: MessageEvent<{ type: string; loaded?: number; total?: number; decoded?: DecodedWebSnapshot; label?: string; reason?: "mismatch" | "unreachable"; message?: string }>) => {
      const data = message.data;
      if (data.type === "progress") onProgress(data.loaded!, data.total!);
      else if (data.type === "decoding") onDecode();
      else if (data.type === "done") {
        finish();
        resolve(data.decoded!);
      } else if (data.type === "failed") {
        finish();
        reject(data.label && data.reason ? new PinError(data.label, data.reason) : new Error(data.message ?? "the snapshot could not be decoded"));
      }
    });
    worker.addEventListener("error", () => {
      finish();
      reject(new Error("the snapshot worker stopped"));
    });
    worker.postMessage({ helper });
  });
}

/**
 * The release's tree snapshot (the compact web snapshot, gzip-compressed):
 * its parts fetched side by side, each checked against its pinned sha256,
 * the whole checked too, then decompressed. `onProgress` hears the
 * compressed bytes received so far and the total.
 */
export async function downloadSnapshot(onProgress: (loaded: number, total: number) => void, options: Omit<FetchPinnedOptions, "onProgress"> = {}): Promise<Uint8Array> {
  const snapshot = CONFIG.snapshot;
  if (!snapshot) throw new Error("this build has no snapshot");
  const loaded = snapshot.parts.map(() => 0);
  const parts = await Promise.all(
    snapshot.parts.map((part, index) =>
      fetchPinned(
        { label: part.label, url: part.path, sha256: part.sha256, bytes: part.bytes },
        {
          ...options,
          onProgress: (bytes) => {
            loaded[index] = bytes;
            onProgress(loaded.reduce((sum, value) => sum + value, 0), snapshot.bytes);
          },
        },
      ),
    ),
  );
  const whole = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    whole.set(part, at);
    at += part.length;
  }
  if ((await sha256Hex(whole)) !== snapshot.sha256) throw new PinError("tree snapshot", "mismatch");
  const stream = new Blob([whole as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
