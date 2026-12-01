// The delta feed: every pool transaction after the web wallet's snapshot, in
// immutable chunks a browser checks by sha256, so a restore replays them
// instead of fetching each from the RPC.
//
// R2 holds, under feed/:
// - base.json: the deployed snapshot (sha256 of its file, slot and signature
//   of its last listed transaction), written by `pnpm snapshot:web`;
// - chunks/<firstSlot>-<lastSlot>.bin.gz: gzip of one line per listed
//   transaction in chain order, a successful one as the canonical record the
//   transaction cache and the snapshot hold (b2-core's `rawRecordFrom`), a
//   failed one as {"signature","ok":false,"slot"}; so a day's chunk is its
//   runs' chunks concatenated, byte for byte;
// - manifest.json: the base, the cursor (the last transaction covered) and
//   the chunks in order with slot range, transaction count, size and sha256.
//
// A run writes its chunk, then the manifest: the cursor, kept in the
// manifest, moves only when both writes succeeded. A run that fails between
// them leaves the cursor, and the next run fetches the same transactions
// again (the unreferenced chunk is overwritten or left aside).

import { rawRecordFrom, type RpcTransaction } from "../../../packages/core/src/rawtx.ts";

export interface FeedObject {
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface FeedBucket {
  get(key: string): Promise<FeedObject | null>;
  put(key: string, value: Uint8Array | string, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
}

export interface FeedEnv {
  readonly FEED: FeedBucket;
  /** Secret: the RPC the feed reads (getSignaturesForAddress, getTransaction), never logged. */
  readonly FEED_RPC_URL?: string;
  /** The pool's tree account. */
  readonly FEED_TREE?: string;
  /** At most this many transactions per run (each a subrequest), oldest first. */
  readonly FEED_MAX_TX_PER_RUN?: string;
}

export type Rpc = (method: string, params: unknown[]) => Promise<unknown>;

export interface Base {
  readonly sha256: string;
  readonly slot: number;
  readonly signature: string;
}

export interface Chunk {
  readonly name: string;
  readonly firstSlot: number;
  readonly lastSlot: number;
  readonly firstSignature: string;
  readonly lastSignature: string;
  /** Listed transactions, failed ones included. */
  readonly transactions: number;
  readonly bytes: number;
  readonly sha256: string;
  /** When the run that wrote it (or its day's first run) ran, in ms. */
  readonly createdAt: number;
  /** Set on a day's merged chunk: its UTC date. */
  readonly day?: string;
}

export interface Manifest {
  readonly version: 1;
  readonly base: Base;
  readonly cursor: { readonly signature: string; readonly slot: number };
  readonly chunks: readonly Chunk[];
}

const TREE = "777pvSGe5LaBd9nCczvE2FXEauiwtfGJ5XRpjKyniGor";
const MAX_PER_RUN = 40;
const MANIFEST = "feed/manifest.json";

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function transform(bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Blob([bytes as BlobPart]).stream().pipeThrough(stream)).arrayBuffer());
}
export const gzip = (bytes: Uint8Array) => transform(bytes, new CompressionStream("gzip"));
export const gunzip = (bytes: Uint8Array) => transform(bytes, new DecompressionStream("gzip"));

async function readJson<T>(bucket: FeedBucket, key: string): Promise<T | undefined> {
  const object = await bucket.get(key);
  return object ? (JSON.parse(new TextDecoder().decode(await object.arrayBuffer())) as T) : undefined;
}

/** A JSON-RPC caller over `url`; a failure carries no detail (an error could hold the URL). */
export function rpcOver(url: string): Rpc {
  return async (method, params) => {
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).catch(() => undefined);
      if (response?.status === 429 && attempt < 3) {
        await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt));
        continue;
      }
      if (!response?.ok) throw new Error("the feed's RPC failed");
      const body = (await response.json()) as { result?: unknown; error?: unknown };
      if (body.error !== undefined) throw new Error("the feed's RPC answered an error");
      return body.result;
    }
  };
}

/** The tree's transactions after `cursor`, at finalized commitment, oldest first. */
async function listAfter(rpc: Rpc, tree: string, cursor: string): Promise<{ signature: string; slot: number; ok: boolean }[]> {
  const newest: { signature: string; slot: number; err: unknown }[] = [];
  let before: string | undefined;
  for (;;) {
    const page = (await rpc("getSignaturesForAddress", [tree, { commitment: "finalized", limit: 1000, until: cursor, ...(before ? { before } : {}) }])) as { signature: string; slot: number; err: unknown }[];
    newest.push(...page);
    if (page.length < 1000) break;
    before = page.at(-1)!.signature;
  }
  return newest.reverse().map((entry) => ({ signature: entry.signature, slot: entry.slot, ok: entry.err === null || entry.err === undefined }));
}

async function writeChunk(bucket: FeedBucket, lines: readonly string[], listed: { signature: string; slot: number }[], createdAt: number, day?: string): Promise<Chunk> {
  const plain = new TextEncoder().encode(lines.map((line) => `${line}\n`).join(""));
  return writeBody(bucket, plain, listed, lines.length, createdAt, day);
}

async function writeBody(bucket: FeedBucket, plain: Uint8Array, listed: { signature: string; slot: number }[], transactions: number, createdAt: number, day?: string): Promise<Chunk> {
  const packed = await gzip(plain);
  const first = listed[0]!;
  const last = listed.at(-1)!;
  const name = `${first.slot}-${last.slot}.bin.gz`;
  await bucket.put(`feed/chunks/${name}`, packed, { httpMetadata: { contentType: "application/octet-stream" } });
  return { name, firstSlot: first.slot, lastSlot: last.slot, firstSignature: first.signature, lastSignature: last.signature, transactions, bytes: packed.length, sha256: await sha256Hex(packed), createdAt, ...(day ? { day } : {}) };
}

/** Each finished UTC day's chunks, two or more, as one chunk of their records in order. */
async function mergeDays(bucket: FeedBucket, manifest: Manifest, now: number): Promise<Manifest> {
  const today = utcDay(now);
  const chunks = [...manifest.chunks];
  let changed = false;
  for (let start = 0; start < chunks.length; ) {
    const day = utcDay(chunks[start]!.createdAt);
    let end = start;
    while (end < chunks.length && !chunks[end]!.day && utcDay(chunks[end]!.createdAt) === day) end++;
    if (chunks[start]!.day || day >= today || end - start < 2) {
      start = Math.max(end, start + 1);
      continue;
    }
    const group = chunks.slice(start, end);
    const bodies: Uint8Array[] = [];
    for (const chunk of group) {
      const object = await bucket.get(`feed/chunks/${chunk.name}`);
      const packed = object ? new Uint8Array(await object.arrayBuffer()) : undefined;
      if (!packed || (await sha256Hex(packed)) !== chunk.sha256) throw new Error(`chunk ${chunk.name} is missing or altered`);
      bodies.push(await gunzip(packed));
    }
    const plain = new Uint8Array(bodies.reduce((sum, body) => sum + body.length, 0));
    let at = 0;
    for (const body of bodies) {
      plain.set(body, at);
      at += body.length;
    }
    const listed = [
      { signature: group[0]!.firstSignature, slot: group[0]!.firstSlot },
      { signature: group.at(-1)!.lastSignature, slot: group.at(-1)!.lastSlot },
    ];
    const merged = await writeBody(bucket, plain, listed, group.reduce((sum, chunk) => sum + chunk.transactions, 0), group[0]!.createdAt, day);
    chunks.splice(start, group.length, merged);
    changed = true;
    start++;
  }
  if (!changed) return manifest;
  const next: Manifest = { ...manifest, chunks };
  await bucket.put(MANIFEST, JSON.stringify(next), { httpMetadata: { contentType: "application/json" } });
  return next;
}

/** One run: the transactions after the cursor as one chunk, the manifest, then any finished day merged. */
export async function runFeed(env: FeedEnv, now: number, rpc: Rpc = rpcOver(env.FEED_RPC_URL ?? "")): Promise<Manifest | undefined> {
  const bucket = env.FEED;
  const base = await readJson<Base>(bucket, "feed/base.json");
  if (!base) return undefined;
  let manifest = await readJson<Manifest>(bucket, MANIFEST);
  if (!manifest || manifest.base.sha256 !== base.sha256) manifest = { version: 1, base, cursor: { signature: base.signature, slot: base.slot }, chunks: [] };
  const max = Math.max(1, Number(env.FEED_MAX_TX_PER_RUN ?? MAX_PER_RUN) || MAX_PER_RUN);
  const listed = (await listAfter(rpc, env.FEED_TREE ?? TREE, manifest.cursor.signature)).slice(0, max);
  const lines: string[] = [];
  const covered: { signature: string; slot: number }[] = [];
  for (const entry of listed) {
    if (entry.ok) {
      const fetched = (await rpc("getTransaction", [entry.signature, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "finalized" }])) as RpcTransaction | null;
      // Not readable yet: stop here, so the chunk never skips a transaction.
      if (!fetched) break;
      lines.push(JSON.stringify(rawRecordFrom(entry.signature, fetched)));
    } else {
      lines.push(JSON.stringify({ signature: entry.signature, ok: false, slot: String(entry.slot) }));
    }
    covered.push(entry);
  }
  if (covered.length > 0) {
    const chunk = await writeChunk(bucket, lines, covered, now);
    const last = covered.at(-1)!;
    manifest = { ...manifest, cursor: { signature: last.signature, slot: last.slot }, chunks: [...manifest.chunks, chunk] };
    await bucket.put(MANIFEST, JSON.stringify(manifest), { httpMetadata: { contentType: "application/json" } });
  }
  return mergeDays(bucket, manifest, now);
}
