import { SprWebProver, TRANSFER_SHAPES, WasmProverError, automaticProvingThreads } from "@heliuslabs/spr-web-prover";
import singleRuntimeUrl from "@spr-runtime/single/zopro_spr_bg.wasm?url";
import threadsRuntimeUrl from "@spr-runtime/threads/zopro_spr_bg.wasm?url";
import { CONFIG, PROVER_URL } from "./config.js";
import { PinError, fetchPinned, retrying, type Pin } from "./pins.js";

/**
 * The pool's proof, made in this page by @heliuslabs/spr-web-prover
 * (zopro-spr as WebAssembly in its own worker): the threaded runtime when the
 * page is cross-origin isolated, the single-threaded one otherwise. Its keys
 * and runtime come from this app's origin only, and are loaded after unlock
 * (`prepare`): the runtime checked against its pinned sha256, the keys by the
 * prover against the digests its package pins.
 */
export function poolPins(): Pin[] {
  return [
    { label: "pool prover runtime (threads)", url: threadsRuntimeUrl, sha256: CONFIG.poolRuntime.threads, bytes: CONFIG.poolRuntimeBytes.threads },
    { label: "pool prover runtime (single thread)", url: singleRuntimeUrl, sha256: CONFIG.poolRuntime.single, bytes: CONFIG.poolRuntimeBytes.single },
    ...CONFIG.poolKeys.map((file) => ({ label: file.label, url: file.path, sha256: file.sha256, bytes: file.bytes })),
  ];
}

/** The prover may fetch only from this app's origin: its runtime and keys. Anything else, the prover URL's other paths included, is refused. */
const ownOrigin: typeof fetch = (input, init) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, self.location.href);
  if (url.origin !== self.location.origin) return Promise.reject(new TypeError("the pool prover fetches from this app's origin only"));
  return fetch(input, init);
};

export class PoolProver {
  readonly threads: number;
  readonly #prover: SprWebProver;
  readonly #runtime: Pin;
  #ready: Promise<void> | undefined;
  readonly #shapes = new Map<string, Promise<void>>();

  constructor() {
    this.threads = (self as { crossOriginIsolated?: boolean }).crossOriginIsolated === true ? automaticProvingThreads() : 0;
    this.#prover = new SprWebProver({ proverUrl: PROVER_URL, threads: this.threads, keyBaseUrl: new URL(CONFIG.poolKeyBase, self.location.href).href, fetch: ownOrigin });
    this.#runtime = poolPins()[this.threads > 0 ? 0 : 1]!;
  }

  /** The bytes `prepare` downloads: the runtime in use and both keys. */
  get bytes(): number {
    return (this.#runtime.bytes ?? 0) + CONFIG.poolKeys.reduce((sum, file) => sum + file.bytes, 0);
  }

  /**
   * Checks the runtime, starts it and loads the keys whose file names start
   * with one of `only` (every key by default), each once; `onProgress` hears
   * each file's bytes received so far. A failure can be retried.
   */
  async prepare(onProgress: (label: string, loaded: number) => void, only?: readonly string[]): Promise<void> {
    this.#ready ??= (async () => {
      await fetchPinned(this.#runtime, { onProgress: (loaded) => onProgress(this.#runtime.label, loaded) });
      await retrying(() => this.#prover.start(), () => true);
    })().catch((error: unknown) => {
      this.#ready = undefined;
      throw error;
    });
    await this.#ready;
    const files = new Set(CONFIG.poolKeys.map((file) => file.label.replace(/^pool key /, "")));
    const shapes = TRANSFER_SHAPES.filter((shape) => (files.has(shape.keyFile.replace(/\.key$/, ".zopro")) || files.has(shape.keyFile)) && (!only || only.some((prefix) => shape.keyFile.startsWith(prefix))));
    const mismatch = (error: unknown) => error instanceof WasmProverError && error.code === "wasm_key_digest_mismatch";
    await Promise.all(
      shapes.map((shape) => {
        let loading = this.#shapes.get(shape.keyFile);
        if (!loading) {
          loading = retrying(
            () =>
              this.#prover.prefetch({
                shapes: [shape],
                onProgress: (progress) => {
                  if (progress.stage === "download") onProgress(progress.keyFile, progress.loaded);
                },
              }),
            (error) => !mismatch(error),
          ).catch((error: unknown) => {
            throw mismatch(error) ? new PinError(`pool key ${shape.keyFile.replace(/\.key$/, ".zopro")}`, "mismatch") : error;
          });
          loading.catch(() => this.#shapes.delete(shape.keyFile));
          this.#shapes.set(shape.keyFile, loading);
        }
        return loading;
      }),
    );
  }

  /** For `connect({ proverFetch })`: `/prove/<key>` answered by the runtime, everything else refused. */
  fetch(): typeof fetch {
    return this.#prover.createFetch();
  }

  terminate(): void {
    this.#prover.terminate();
  }
}
