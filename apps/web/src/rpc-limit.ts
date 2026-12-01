/**
 * One limiter per RPC origin, shared by every request the worker makes to it
 * (the wallet's, Send privately's entry or exit side, the engine's probes):
 * a new request starts at most every `intervalMs` (B2_WEB_RPC_RPS) and at
 * most two are in flight. A network error, a 429 or a 5xx is tried again
 * after an exponential backoff with jitter (Retry-After when the RPC names
 * one), six attempts in all; only the last attempt's outcome reaches the
 * caller.
 */

const MAX_IN_FLIGHT = 2;
const ATTEMPTS = 6;
const BASE_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 15_000;

const limiters = new Map<string, typeof fetch>();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function retryable(response: Response | undefined): boolean {
  return response === undefined || response.status === 429 || response.status >= 500;
}

function limiter(intervalMs: number, base: typeof fetch): typeof fetch {
  let inFlight = 0;
  const waiting: (() => void)[] = [];
  let nextStart = 0;
  let pausedUntil = 0;
  const acquire = async (): Promise<void> => {
    while (inFlight >= MAX_IN_FLIGHT) await new Promise<void>((resolve) => waiting.push(resolve));
    inFlight++;
    const now = Date.now();
    const at = Math.max(now, nextStart, pausedUntil);
    nextStart = at + intervalMs;
    if (at > now) await sleep(at - now);
  };
  const release = (): void => {
    inFlight--;
    waiting.shift()?.();
  };
  return async (input, init) => {
    for (let attempt = 1; ; attempt++) {
      await acquire();
      let response: Response | undefined;
      let failure: unknown;
      try {
        response = await base(input, init);
      } catch (error) {
        failure = error;
      } finally {
        release();
      }
      if (!retryable(response) || attempt >= ATTEMPTS) {
        if (response === undefined) throw failure;
        return response;
      }
      const after = Number(response?.headers.get("retry-after"));
      const delay = Number.isFinite(after) && after > 0 ? Math.min(after, 30) * 1000 : Math.min(BASE_BACKOFF_MS * 2 ** (attempt - 1), MAX_BACKOFF_MS) * (0.5 + Math.random());
      if (response?.status === 429) pausedUntil = Math.max(pausedUntil, Date.now() + delay);
      await sleep(delay);
    }
  };
}

/** The limiter of `url`'s origin (one per origin, created on first use). */
export function limitedFetch(url: string, intervalMs: number, base: typeof fetch = (input, init) => fetch(input, init)): typeof fetch {
  const origin = new URL(url).origin;
  let limited = limiters.get(origin);
  if (!limited) limiters.set(origin, (limited = limiter(intervalMs, base)));
  return limited;
}
