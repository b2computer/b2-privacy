import type { DurableObjectState } from "./types.ts";

const HOUR_MS = 3_600_000;
/** Fees are summed in 15-minute buckets over the last 24 hours. */
const BUCKET_MS = 900_000;
const WINDOW_BUCKETS = 96;
/** What the ledger kept before the rolling windows: removed on first use. */
const LEGACY_KEYS = ["hour", "salt", "day", "spent"];

export interface RateRequest {
  /** The client's address, hashed with the per-deploy salt by the Worker: the ledger never sees an address. */
  readonly key: string;
  readonly limit: number;
}

export interface SpendRequest {
  readonly lamports: string;
  readonly cap?: string;
  readonly bucket?: number;
}

/**
 * The relay's only state, in one Durable Object:
 * - per salted SHA-256 of a client address, the times of its submissions in
 *   the last hour (`ip:<hash>`), deleted once they are older;
 * - the fees reserved in each 15-minute bucket of the last 24 hours
 *   (`spend:<bucket>`).
 * Operations run one at a time.
 */
export class Ledger {
  readonly #state: DurableObjectState;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(state: DurableObjectState) {
    this.#state = state;
  }

  #serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(run, run);
    this.#queue = next.catch(() => undefined);
    return next;
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    const body = (await request.json()) as RateRequest & SpendRequest;
    const now = Date.now();
    if (path === "/rate") return Response.json({ ok: await this.#serial(() => this.#rate(body, now)) });
    if (path === "/reserve") return Response.json(await this.#serial(() => this.#reserve(body, now)));
    if (path === "/refund") return Response.json({ ok: await this.#serial(() => this.#refund(body)) });
    return new Response(null, { status: 404 });
  }

  /** Deletes what has left its window: submission times older than an hour, fee buckets older than a day. */
  async alarm(): Promise<void> {
    await this.#serial(() => this.#sweep(Date.now()));
  }

  async #sweep(now: number): Promise<void> {
    const storage = this.#state.storage;
    const stale: string[] = [...LEGACY_KEYS, ...(await storage.list<number>({ prefix: "count:" })).keys()];
    for (const [key, times] of await storage.list<number[]>({ prefix: "ip:" })) if (times.every((time) => time <= now - HOUR_MS)) stale.push(key);
    const current = Math.floor(now / BUCKET_MS);
    for (const key of (await storage.list<string>({ prefix: "spend:" })).keys()) if (Number(key.slice(6)) <= current - WINDOW_BUCKETS) stale.push(key);
    for (let start = 0; start < stale.length; start += 128) await storage.delete(stale.slice(start, start + 128));
  }

  async #schedule(now: number): Promise<void> {
    const storage = this.#state.storage;
    if ((await storage.getAlarm()) === null) await storage.setAlarm(now + HOUR_MS);
  }

  async #rate(request: RateRequest, now: number): Promise<boolean> {
    if (!/^[0-9a-f]{64}$/.test(request.key)) return false;
    const key = `ip:${request.key}`;
    const recent = ((await this.#state.storage.get<number[]>(key)) ?? []).filter((time) => time > now - HOUR_MS);
    if (recent.length >= request.limit) return false;
    await this.#state.storage.put({ [key]: [...recent, now] });
    await this.#schedule(now);
    return true;
  }

  async #reserve(request: SpendRequest, now: number): Promise<{ ok: boolean; bucket?: number }> {
    const storage = this.#state.storage;
    const current = Math.floor(now / BUCKET_MS);
    let spent = 0n;
    for (const [key, lamports] of await storage.list<string>({ prefix: "spend:" })) if (Number(key.slice(6)) > current - WINDOW_BUCKETS) spent += BigInt(lamports);
    const charge = BigInt(request.lamports);
    if (spent + charge > BigInt(request.cap ?? "0")) return { ok: false };
    const key = `spend:${current}`;
    await storage.put({ [key]: (BigInt((await storage.get<string>(key)) ?? "0") + charge).toString() });
    await this.#schedule(now);
    return { ok: true, bucket: current };
  }

  async #refund(request: SpendRequest): Promise<boolean> {
    const key = `spend:${request.bucket}`;
    const left = BigInt((await this.#state.storage.get<string>(key)) ?? "0") - BigInt(request.lamports);
    await this.#state.storage.put({ [key]: (left > 0n ? left : 0n).toString() });
    return true;
  }
}
