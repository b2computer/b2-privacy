// The delta feed's producer with a fake RPC and an in-memory bucket:
// T1 contiguous runs, and a run that fails between the chunk and the manifest
// leaving the cursor where it was; T2 the daily merge.

import { gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { runFeed, type FeedBucket, type Manifest } from "../../src/feed.ts";

const TREE = "777pvSGe5LaBd9nCczvE2FXEauiwtfGJ5XRpjKyniGor";
const BASE = { sha256: "ab".repeat(32), slot: 1000, signature: "Base1111111111111111111111111111111111111111111111111111111111111111111111111111111111" };
const DAY = 86_400_000;

/** A chain whose tree account gains transactions over time; every fifth fails. */
class Chain {
  readonly listed: { signature: string; slot: number; err: unknown }[] = [{ signature: BASE.signature, slot: BASE.slot, err: null }];
  grow(count: number): void {
    for (let index = 0; index < count; index++) {
      const n = this.listed.length;
      this.listed.push({ signature: `Sig${String(n).padStart(4, "0")}${"1".repeat(80)}`, slot: BASE.slot + n * 3, err: n % 5 === 0 ? { InstructionError: [0, "Custom"] } : null });
    }
  }
  rpc = async (method: string, params: unknown[]): Promise<unknown> => {
    if (method === "getSignaturesForAddress") {
      const [address, options] = params as [string, { until?: string; before?: string; limit: number; commitment: string }];
      expect(address).toBe(TREE);
      expect(options.commitment).toBe("finalized");
      let newest = [...this.listed].reverse();
      if (options.before) newest = newest.slice(newest.findIndex((entry) => entry.signature === options.before) + 1);
      const until = newest.findIndex((entry) => entry.signature === options.until);
      if (until >= 0) newest = newest.slice(0, until);
      return newest.slice(0, options.limit).map((entry) => ({ signature: entry.signature, slot: entry.slot, err: entry.err }));
    }
    if (method === "getTransaction") {
      const [signature] = params as [string];
      const entry = this.listed.find((candidate) => candidate.signature === signature)!;
      return {
        slot: entry.slot,
        transaction: { message: { accountKeys: [TREE, "11111111111111111111111111111111"], instructions: [{ programIdIndex: 1, accounts: [0], data: "3Bxs4h24hBtQy9rw", stackHeight: null }] } },
        meta: { err: null, loadedAddresses: { writable: [], readonly: [] }, innerInstructions: [{ index: 0, instructions: [{ programIdIndex: 1, accounts: [], data: "", stackHeight: 2 }] }] },
      };
    }
    throw new Error(`unexpected ${method}`);
  };
}

class Bucket implements FeedBucket {
  readonly objects = new Map<string, Uint8Array>();
  failOn: string | undefined;
  async get(key: string) {
    const bytes = this.objects.get(key);
    return bytes ? { arrayBuffer: async () => bytes.slice().buffer as ArrayBuffer } : null;
  }
  async put(key: string, value: Uint8Array | string) {
    if (this.failOn && key === this.failOn) {
      this.failOn = undefined;
      throw new Error("the bucket failed");
    }
    this.objects.set(key, typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value));
  }
  manifest(): Manifest {
    return JSON.parse(new TextDecoder().decode(this.objects.get("feed/manifest.json")!)) as Manifest;
  }
  lines(name: string): string[] {
    return gunzipSync(this.objects.get(`feed/chunks/${name}`)!).toString("utf8").split("\n").filter(Boolean);
  }
}

function setup() {
  const chain = new Chain();
  const bucket = new Bucket();
  bucket.objects.set("feed/base.json", new TextEncoder().encode(JSON.stringify(BASE)));
  const env = { FEED: bucket, FEED_RPC_URL: "https://rpc.invalid", FEED_TREE: TREE };
  return { chain, bucket, run: (now: number) => runFeed(env, now, chain.rpc) };
}

/** Every chunk's lines in manifest order: their signatures, checked against each chunk's sha256, size and count. */
function feedSignatures(bucket: Bucket): string[] {
  const manifest = bucket.manifest();
  const out: string[] = [];
  for (const chunk of manifest.chunks) {
    const bytes = bucket.objects.get(`feed/chunks/${chunk.name}`)!;
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(chunk.sha256);
    expect(bytes.length).toBe(chunk.bytes);
    const lines = bucket.lines(chunk.name).map((line) => JSON.parse(line) as { signature: string; slot: string; ok?: boolean; version?: number });
    expect(lines.length).toBe(chunk.transactions);
    expect([lines[0]!.signature, lines.at(-1)!.signature, Number(lines[0]!.slot), Number(lines.at(-1)!.slot)]).toEqual([chunk.firstSignature, chunk.lastSignature, chunk.firstSlot, chunk.lastSlot]);
    expect(chunk.name).toBe(`${chunk.firstSlot}-${chunk.lastSlot}.bin.gz`);
    out.push(...lines.map((line) => line.signature));
  }
  return out;
}

describe("b2-feed", () => {
  it("T1 · three runs give contiguous chunks, no gap and no duplicate; a run that fails before the manifest leaves the cursor, and the next run repairs it", async () => {
    const { chain, bucket, run } = setup();
    const start = Date.UTC(2026, 11, 1, 10);
    for (const [index, count] of [7, 4, 9].entries()) {
      chain.grow(count);
      await run(start + index * 600_000);
    }
    const manifest = bucket.manifest();
    expect(manifest.base).toEqual(BASE);
    expect(manifest.chunks).toHaveLength(3);
    const expected = chain.listed.slice(1).map((entry) => entry.signature);
    expect(feedSignatures(bucket)).toEqual(expected);
    expect(manifest.cursor).toEqual({ signature: expected.at(-1), slot: chain.listed.at(-1)!.slot });
    for (let index = 1; index < manifest.chunks.length; index++) expect(manifest.chunks[index]!.firstSlot).toBeGreaterThanOrEqual(manifest.chunks[index - 1]!.lastSlot);
    // Successful records are the canonical records; failed ones are listing entries only.
    const first = bucket.lines(manifest.chunks[0]!.name).map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(Object.keys(first[0]!)).toEqual(["version", "signature", "slot", "err", "accountKeys", "instructions", "innerInstructions"]);
    expect(first.some((line) => line["ok"] === false && Object.keys(line).join() === "signature,ok,slot")).toBe(true);

    // The fourth run writes its chunk, then fails to write the manifest: the cursor stays.
    chain.grow(5);
    bucket.failOn = "feed/manifest.json";
    await expect(run(start + 3 * 600_000)).rejects.toThrow("the bucket failed");
    expect(bucket.manifest()).toEqual(manifest);
    // The fifth run covers what the fourth fetched and what came since, once.
    chain.grow(2);
    await run(start + 4 * 600_000);
    expect(bucket.manifest().chunks).toHaveLength(4);
    expect(feedSignatures(bucket)).toEqual(chain.listed.slice(1).map((entry) => entry.signature));
    // A run with nothing new changes nothing.
    const before = JSON.stringify(bucket.manifest());
    await run(start + 5 * 600_000);
    expect(JSON.stringify(bucket.manifest())).toBe(before);
  });

  it("at most FEED_MAX_TX_PER_RUN transactions per run, oldest first; the rest come in the next run", async () => {
    const chain = new Chain();
    const bucket = new Bucket();
    bucket.objects.set("feed/base.json", new TextEncoder().encode(JSON.stringify(BASE)));
    const env = { FEED: bucket, FEED_RPC_URL: "https://rpc.invalid", FEED_TREE: TREE, FEED_MAX_TX_PER_RUN: "6" };
    chain.grow(15);
    for (let index = 0; index < 3; index++) await runFeed(env, Date.UTC(2026, 11, 1, 10) + index * 600_000, chain.rpc);
    expect(bucket.manifest().chunks.map((chunk) => chunk.transactions)).toEqual([6, 6, 3]);
    expect(feedSignatures(bucket)).toEqual(chain.listed.slice(1).map((entry) => entry.signature));
  });

  it("T2 · after its day, a day's chunks merge into one chunk byte-identical to their records in order; the manifest stays consistent", async () => {
    const { chain, bucket, run } = setup();
    const day1 = Date.UTC(2026, 11, 1, 22);
    for (let index = 0; index < 4; index++) {
      chain.grow(3 + index);
      await run(day1 + index * 600_000);
    }
    const parts = bucket.manifest().chunks;
    expect(parts).toHaveLength(4);
    const concatenated = Buffer.concat(parts.map((chunk) => gunzipSync(bucket.objects.get(`feed/chunks/${chunk.name}`)!)));
    // Within the same day nothing merges.
    await run(day1 + 4 * 600_000);
    expect(bucket.manifest().chunks).toHaveLength(4);
    // The next day: one more run's chunk, and the first day's four become one.
    chain.grow(2);
    await run(day1 + DAY);
    const merged = bucket.manifest();
    expect(merged.chunks).toHaveLength(2);
    const day = merged.chunks[0]!;
    expect(day.day).toBe("2026-12-01");
    expect(gunzipSync(bucket.objects.get(`feed/chunks/${day.name}`)!).equals(concatenated)).toBe(true);
    expect([day.firstSlot, day.lastSlot, day.firstSignature, day.lastSignature]).toEqual([parts[0]!.firstSlot, parts[3]!.lastSlot, parts[0]!.firstSignature, parts[3]!.lastSignature]);
    expect(day.transactions).toBe(parts.reduce((sum, chunk) => sum + chunk.transactions, 0));
    expect(feedSignatures(bucket)).toEqual(chain.listed.slice(1).map((entry) => entry.signature));
    expect(merged.cursor.signature).toBe(chain.listed.at(-1)!.signature);
    // Merging again changes nothing.
    await run(day1 + DAY + 600_000);
    expect(bucket.manifest()).toEqual(merged);
  });

  it("a new base snapshot starts a new manifest from its last transaction", async () => {
    const { chain, bucket, run } = setup();
    chain.grow(6);
    await run(Date.UTC(2026, 11, 1, 10));
    const rebased = { sha256: "cd".repeat(32), slot: chain.listed[4]!.slot, signature: chain.listed[4]!.signature };
    bucket.objects.set("feed/base.json", new TextEncoder().encode(JSON.stringify(rebased)));
    await run(Date.UTC(2026, 11, 1, 10, 10));
    expect(bucket.manifest().base).toEqual(rebased);
    expect(feedSignatures(bucket)).toEqual(chain.listed.slice(5).map((entry) => entry.signature));
  });
});
