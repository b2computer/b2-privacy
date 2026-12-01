/** A file whose bytes are not the ones this build pins, or that could not be loaded after every retry. */
export class PinError extends Error {
  constructor(
    readonly label: string,
    readonly reason: "mismatch" | "unreachable",
  ) {
    super(`${label}: ${reason === "mismatch" ? "its sha256 is not the one this version pins" : "it could not be loaded"}`);
  }
}

export interface Pin {
  readonly label: string;
  readonly url: string;
  readonly sha256: string;
  /** Its size, when the build knows it: the denominator of download progress. */
  readonly bytes?: number;
}

export interface FetchPinnedOptions {
  /** Hears the bytes received so far of the current attempt. */
  readonly onProgress?: (loaded: number) => void;
  readonly fetch?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
}

/** A failed download is retried this many times, after 1, 2, then 4 seconds. */
export const PIN_RETRIES = 3;
export const PIN_BACKOFF_MS = 1000;

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function fetchOnce(pin: Pin, url: URL, options: FetchPinnedOptions): Promise<Uint8Array> {
  const response = await (options.fetch ?? fetch)(url).catch(() => undefined);
  if (!response?.ok) throw new PinError(pin.label, "unreachable");
  let bytes: Uint8Array;
  try {
    if (!response.body || !options.onProgress) bytes = new Uint8Array(await response.arrayBuffer());
    else {
      const chunks: Uint8Array[] = [];
      let loaded = 0;
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        loaded += value.length;
        options.onProgress(loaded);
      }
      bytes = new Uint8Array(loaded);
      let at = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, at);
        at += chunk.length;
      }
    }
  } catch {
    throw new PinError(pin.label, "unreachable");
  }
  if ((await sha256Hex(bytes)) !== pin.sha256) throw new PinError(pin.label, "mismatch");
  return bytes;
}

/** `run`, tried again up to `PIN_RETRIES` times after 1, 2 and 4 seconds while it throws what `retryable` accepts. */
export async function retrying<T>(run: () => Promise<T>, retryable: (error: unknown) => boolean, sleep: (ms: number) => Promise<void> = wait): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (!retryable(error) || attempt >= PIN_RETRIES) throw error;
      await sleep(PIN_BACKOFF_MS * 2 ** attempt);
    }
  }
}

/**
 * The file's bytes, from the app's own origin, refused unless their sha256 is
 * the pinned one. A failed or mismatched download is tried again up to
 * `PIN_RETRIES` times with exponential backoff; then the last error is thrown.
 */
export async function fetchPinned(pin: Pin, options: FetchPinnedOptions = {}): Promise<Uint8Array> {
  const url = new URL(pin.url, self.location.href);
  if (url.origin !== self.location.origin) throw new PinError(pin.label, "unreachable");
  return retrying(() => fetchOnce(pin, url, options), (error) => error instanceof PinError, options.sleep);
}
