import { createSprClient, initializePoseidon } from "@heliuslabs/spr";
import { B2Error } from "./errors.js";
import type { VaultReads } from "./reads.js";

export type SprClient = Awaited<ReturnType<typeof createSprClient>>;

export interface B2Endpoints {
  readonly solanaRpcUrl: string;
  readonly indexerUrl: string;
  readonly proverUrl: string;
}

export const LOCALNET_ENDPOINTS: B2Endpoints = Object.freeze({
  solanaRpcUrl: "http://127.0.0.1:8899",
  indexerUrl: "http://127.0.0.1:8784",
  proverUrl: "http://127.0.0.1:3001",
});

/** `ZOLANA_ENDPOINT`, `ZOLANA_INDEXER_URL`, `ZOLANA_PROVER_URL`, defaulting to the local stack. */
export function endpointsFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): B2Endpoints {
  const pick = (name: string, fallback: string) => env[name]?.trim() || fallback;
  return Object.freeze({
    solanaRpcUrl: pick("ZOLANA_ENDPOINT", LOCALNET_ENDPOINTS.solanaRpcUrl),
    indexerUrl: pick("ZOLANA_INDEXER_URL", LOCALNET_ENDPOINTS.indexerUrl),
    proverUrl: pick("ZOLANA_PROVER_URL", LOCALNET_ENDPOINTS.proverUrl),
  });
}

export function isLoopbackUrl(url: string | URL): boolean {
  let parsed: URL;
  try {
    parsed = typeof url === "string" ? new URL(url) : url;
  } catch {
    return false;
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/** One outgoing HTTP request made by the SDK on behalf of b2-core. */
export interface NetworkRequest {
  readonly url: string;
  readonly method: string;
  readonly body: string;
  readonly loopback: boolean;
  readonly at: number;
}

export interface B2Connection {
  readonly client: SprClient;
  readonly endpoints: B2Endpoints;
  /** Test only: prove with indexer proof data (the path before milestone 7). */
  readonly indexerProofs?: boolean;
  /** Test only: where vault scans, history and recovery read transactions (default: the tree mirror). */
  readonly vaultReads?: VaultReads;
  /** The connection whose tree mirror this one uses (`ConnectOptions.mirrorOf`). */
  readonly mirrorOf?: B2Connection;
}

/** `getGenesisHash` of Solana mainnet. */
export const MAINNET_GENESIS_HASH = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";

/** An exact origin (`https://host[:port]`) that `connect` lets through besides loopback. */
function originOf(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

/**
 * One `getGenesisHash` to `url`; the hash when it is `expected`, else
 * `WRONG_NETWORK`. The request carries nothing but the method.
 */
export async function checkGenesisHash(url: string, expected: string, fetchImpl: typeof fetch = globalThis.fetch): Promise<string> {
  let hash: unknown;
  try {
    const response = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getGenesisHash" }) });
    hash = ((await response.json()) as { result?: unknown }).result;
  } catch (cause) {
    throw new B2Error("WRONG_NETWORK", "network", "the RPC did not answer getGenesisHash", { cause });
  }
  if (hash !== expected) throw new B2Error("WRONG_NETWORK", "network", "the RPC serves another network", { details: { genesisHash: typeof hash === "string" ? hash : null } });
  return hash;
}

export interface ConnectOptions {
  /**
   * Exact origins allowed besides loopback (the mainnet build's own RPC);
   * none by default, so every request stays on this machine.
   */
  readonly allowOrigins?: readonly string[];
  readonly endpoints?: B2Endpoints;
  /** Observes every request before it is sent (or refused). */
  readonly onRequest?: (request: NetworkRequest) => void;
  /**
   * Answers every request under `endpoints.proverUrl` instead of the network
   * (a prover in this process, such as a browser's WebAssembly prover). The
   * prover URL must still be loopback.
   */
  readonly proverFetch?: typeof fetch;
  /** The least time between two requests to a non-loopback RPC; 95 ms (about 10 per second) by default. */
  readonly rpcIntervalMs?: number;
  /** Test only: prove with indexer proof data (the path before milestone 7) instead of the tree mirror. */
  readonly indexerProofs?: boolean;
  /** Test only: another source for vault scans, history and recovery than the tree mirror. */
  readonly vaultReads?: VaultReads;
  /**
   * Sends every permitted request except the prover's, loopback or not, in
   * place of this function's own pacing and 429 backoff: the caller's limiter.
   */
  readonly fetch?: typeof fetch;
  /**
   * Another connection to the same tree whose mirror this one uses, so one
   * copy of the tree serves both; that mirror reads the chain through the
   * other connection's RPC (the tree's public transactions only).
   */
  readonly mirrorOf?: B2Connection;
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

/**
 * Connects to the RPC, Photon indexer and prover. Every endpoint must be a
 * loopback address, and the SDK gets a `fetch` that refuses anything else, so
 * no request made through b2-core can leave the machine.
 */
export async function connect(options: ConnectOptions = {}): Promise<B2Connection> {
  const endpoints = options.endpoints ?? LOCALNET_ENDPOINTS;
  const allowed = new Set(options.allowOrigins ?? []);
  const permitted = (url: string) => isLoopbackUrl(url) || (allowed.size > 0 && allowed.has(originOf(url) ?? ""));
  for (const [name, url] of Object.entries(endpoints)) {
    if (!permitted(url)) {
      throw new B2Error("NETWORK_EGRESS_BLOCKED", "network", `${name} must be a loopback URL`, { details: { name } });
    }
  }
  const onRequest = options.onRequest;
  // Bounded ~10 RPS pacing + shared 429 backoff for a user's non-loopback RPC.
  const BASE_INTERVAL_MS = options.rpcIntervalMs ?? 95;
  let intervalMs = BASE_INTERVAL_MS;
  let nextSlotAt = 0;
  let pausedUntil = 0;
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const loopbackFetch: typeof fetch = async (input, init) => {
    const url = requestUrl(input);
    const loopback = permitted(url);
    onRequest?.({
      url,
      method: init?.method ?? (input instanceof Request ? input.method : "GET"),
      body: typeof init?.body === "string" ? init.body : "",
      loopback,
      at: Date.now(),
    });
    if (!loopback) {
      throw new B2Error("NETWORK_EGRESS_BLOCKED", "network", "refusing a non-loopback request", {
        details: { host: new URL(url).host },
      });
    }
    if (options.proverFetch && url.startsWith(endpoints.proverUrl)) return options.proverFetch(input, init);
    if (options.fetch) return options.fetch(input, init);
    if (isLoopbackUrl(url)) return globalThis.fetch(input, init);
    for (let attempt = 0; ; attempt++) {
      const now = Date.now();
      const target = Math.max(now, nextSlotAt, pausedUntil);
      nextSlotAt = target + intervalMs;
      if (target > now) await pause(target - now);
      const response = await globalThis.fetch(input, init);
      if (response.status !== 429 || attempt >= 8) {
        if (response.ok && intervalMs > BASE_INTERVAL_MS) intervalMs = Math.max(BASE_INTERVAL_MS, intervalMs * 0.98);
        return response;
      }
      const afterRetry = Date.now();
      // Slower after a 429, never faster than the base interval (the desktop's 95 ms grows to at most 250 ms, as before).
      if (afterRetry >= pausedUntil) intervalMs = Math.max(BASE_INTERVAL_MS, Math.min(Math.max(250, BASE_INTERVAL_MS * 2), Math.round(intervalMs * 1.25)));
      const after = Number(response.headers.get("retry-after"));
      const backoff = Number.isFinite(after) && after > 0 ? Math.min(after, 30) * 1000 : Math.min(1_000 * 2 ** attempt, 30_000);
      pausedUntil = Math.max(pausedUntil, afterRetry + backoff);
    }
  };
  await initializePoseidon();
  const client = await createSprClient({
    solanaRpcUrl: endpoints.solanaRpcUrl,
    indexerUrl: endpoints.indexerUrl,
    proverUrl: endpoints.proverUrl,
    proofDataSource: "prover",
    fetch: loopbackFetch,
  });
  return Object.freeze({
    client,
    endpoints,
    ...(options.indexerProofs === true ? { indexerProofs: true } : {}),
    ...(options.vaultReads ? { vaultReads: options.vaultReads } : {}),
    ...(options.mirrorOf ? { mirrorOf: options.mirrorOf.mirrorOf ?? options.mirrorOf } : {}),
  });
}
