// Read-only replay of mainnet's pool tree into the tree mirror. Uses no keys,
// signs nothing, sends no transaction, and does not use b2-core (which only
// talks to loopback); it calls the same `vault-prover` mirror directly. It
// lists every transaction of the tree account, fetches each once (cached in
// .cache/mainnet/, public data only, so a later run resumes where this one
// stopped), backs off when rate-limited, catches up with the tip, replays
// everything with `vault-prover`'s mirror and compares both roots with the
// tree account. Then it asks the mirror whether a nullifier that a batch
// update applied is spent.
//
// The endpoint is B2_MAINNET_RPC (default: the public mainnet RPC). It is
// never printed or written: errors are recorded with it replaced.
//
//   node scripts/mainnet-mirror.ts <output.json> [time cap in seconds, 0 = none]

import { spawn } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getTreeAddress } from "@heliuslabs/spr/addresses";
import { address, createSolanaRpc, getAddressEncoder, getBase58Encoder, type Signature } from "@solana/kit";

interface RawInstruction {
  programIdIndex: number;
  accounts: number[];
  data: string;
  stackHeight: number;
}
interface RawTransactionRecord {
  version: 2;
  signature: string;
  slot: string;
  err: null;
  accountKeys: string[];
  instructions: RawInstruction[];
  innerInstructions: { index: number; instructions: RawInstruction[] }[];
}
interface Listed {
  signature: Signature;
  ok: boolean;
  slot: bigint;
}
const cbor = (await import(new URL("../packages/core/node_modules/cborg/cborg.js", import.meta.url).href)) as { encode(value: unknown): Uint8Array; decode(bytes: Uint8Array): unknown };

const ENDPOINT = process.env["B2_MAINNET_RPC"] || "https://api.mainnet-beta.solana.com";
const ENDPOINT_KIND = process.env["B2_MAINNET_RPC"] ? "B2_MAINNET_RPC" : "default public endpoint";
const PROGRAM = address("ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW");
const ROOT = new URL("..", import.meta.url).pathname;
const CACHE = join(ROOT, ".cache", "mainnet");
const output = process.argv[2];
if (!output) throw new Error("usage: mainnet-mirror.ts <output.json> [time cap in seconds]");
const capMs = Number(process.argv[3] ?? 0) * 1000;
const CONCURRENCY = Number(process.env["B2_MAINNET_CONCURRENCY"] ?? 4);
const started = Date.now();
const overCap = () => capMs > 0 && Date.now() - started > capMs;
const rpc = createSolanaRpc(ENDPOINT);
const failures: { step: string; error: string }[] = [];
const addressBytes = (value: string) => new Uint8Array(getAddressEncoder().encode(value as never));
const base58Bytes = (text: string) => new Uint8Array(getBase58Encoder().encode(text));
const HELPER = join(ROOT, "programs", "vault", "target", "release", "vault-prover");
const ZK_DIR = join(ROOT, "programs", "vault", "target", "zk", "vault-program");
const hex = (value: unknown) => (value instanceof Uint8Array ? Buffer.from(value).toString("hex") : value);
const view = (value: unknown) => Object.fromEntries(Object.entries((value ?? {}) as Record<string, unknown>).map(([key, entry]) => [key, typeof entry === "bigint" ? entry.toString() : hex(entry)]));

/** Removes the endpoint (and any URL) from text that is printed or recorded. */
function sanitize(text: string): string {
  return text.split(ENDPOINT).join("<endpoint>").replace(/https?:\/\/\S+/g, "<url>");
}

/** Each instruction with its inner instructions, accounts resolved to addresses (as b2-core's mirror does). */
function instructionGroups(record: RawTransactionRecord) {
  const keys = record.accountKeys.map(addressBytes);
  const ix = (entry: RawInstruction) => ({ programId: keys[entry.programIdIndex]!, accounts: entry.accounts.map((index) => keys[index]!), data: base58Bytes(entry.data), stackHeight: entry.stackHeight });
  return record.instructions.map((outer, index) => ({ outer: ix(outer), inner: (record.innerInstructions.find((group) => group.index === index)?.instructions ?? []).map(ix) }));
}

/** One CBOR request to vault-prover on stdin, one response on stdout. */
function helper(op: string, body: unknown): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const child = spawn(HELPER, [ZK_DIR], { stdio: ["pipe", "pipe", "inherit"] });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", reject);
    child.on("close", () => {
      const response = cbor.decode(new Uint8Array(Buffer.concat(chunks))) as Record<string, unknown>;
      if (response["error"]) reject(new Error(JSON.stringify(response["error"])));
      else resolve(response);
    });
    child.stdin.end(cbor.encode({ op, body }));
  });
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// B2_MAINNET_RPS spaces requests evenly below a provider's per-second limit (0 = no limit).
const RPS = Number(process.env["B2_MAINNET_RPS"] ?? 0);
let nextRequestAt = 0;
async function throttle(): Promise<void> {
  if (!(RPS > 0)) return;
  const now = Date.now();
  const at = Math.max(now, nextRequestAt);
  nextRequestAt = at + 1000 / RPS;
  if (at > now) await pause(at - now);
}
let stoppedBecause = "complete";
let pausedUntil = 0;
let backoffMs = 2000;
let rateLimited = 0;
let retried = 0;

const transient = (message: string) =>
  /429|rate|too many|fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket|50[234]|timeout|long-term storage|please try again/i.test(message);

/** A read with shared backoff: every worker waits out a rate limit or a failed connection, then retries. */
async function call<T>(step: string, run: () => Promise<T>, attempts = 30): Promise<T | undefined> {
  for (let tries = 0; ; tries++) {
    const wait = pausedUntil - Date.now();
    if (wait > 0) await pause(wait);
    if (overCap()) return undefined;
    await throttle();
    try {
      const value = await run();
      backoffMs = Math.max(2000, backoffMs * 0.9);
      return value;
    } catch (error) {
      const message = sanitize(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
      if (/429|rate|too many/i.test(message)) rateLimited++;
      if (!transient(message) || tries + 1 >= attempts) {
        failures.push({ step, error: message.slice(0, 300) });
        return undefined;
      }
      retried++;
      backoffMs = Math.min(120_000, backoffMs * 2);
      pausedUntil = Math.max(pausedUntil, Date.now() + backoffMs);
    }
  }
}

const tree = await getTreeAddress(0);
const listed: Listed[] = [];
const known = new Set<string>();
let listingComplete = false;

/** Lists the tree's signatures newer than the newest already listed (all of them on the first call); oldest first. */
async function listNew(): Promise<number> {
  const newest = listed.at(-1)?.signature;
  const page: Listed[] = [];
  let before: Signature | undefined;
  for (;;) {
    const entries = await call("getSignaturesForAddress", () =>
      rpc.getSignaturesForAddress(tree, { limit: 1000, ...(before ? { before } : {}), ...(newest ? { until: newest } : {}) }).send(),
    );
    if (entries === undefined) {
      if (stoppedBecause === "complete") stoppedBecause = overCap() ? "time cap" : "listing failed";
      return -1;
    }
    for (const entry of entries) page.push({ signature: entry.signature, ok: entry.err === null, slot: entry.slot });
    if (entries.length < 1000) break;
    before = entries.at(-1)!.signature;
  }
  page.reverse();
  let added = 0;
  for (const entry of page) {
    if (known.has(entry.signature)) continue;
    known.add(entry.signature);
    listed.push(entry);
    added++;
  }
  listingComplete = true;
  return added;
}

await mkdir(CACHE, { recursive: true });
const records = new Map<string, RawTransactionRecord>();
let fetched = 0;
let fromCache = 0;

async function load(entry: Listed): Promise<boolean> {
  const file = join(CACHE, `${entry.signature}.json`);
  const cached = await readFile(file, "utf8").then((text) => JSON.parse(text) as RawTransactionRecord, () => undefined);
  if (cached) {
    records.set(entry.signature, cached);
    fromCache++;
    return true;
  }
  for (let tries = 0; tries < 5; tries++) {
    const tx = await call(`getTransaction ${entry.signature}`, () =>
      rpc.getTransaction(entry.signature, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send(),
    );
    if (tx === undefined) return false;
    if (tx === null) {
      await pause(2000);
      continue;
    }
    const message = tx.transaction.message as unknown as { accountKeys: string[]; instructions: { programIdIndex: number; accounts: number[]; data: string; stackHeight?: number | null }[] };
    const meta = tx.meta as unknown as { loadedAddresses?: { writable: string[]; readonly: string[] }; innerInstructions?: { index: number; instructions: { programIdIndex: number; accounts: number[]; data: string; stackHeight?: number | null }[] }[] } | null;
    const ix = (item: { programIdIndex: number; accounts: number[]; data: string; stackHeight?: number | null }, height: number) => ({ programIdIndex: Number(item.programIdIndex), accounts: item.accounts.map(Number), data: item.data, stackHeight: item.stackHeight == null ? height : Number(item.stackHeight) });
    const record: RawTransactionRecord = {
      version: 2,
      signature: entry.signature,
      slot: tx.slot.toString(),
      err: null,
      accountKeys: [...message.accountKeys, ...(meta?.loadedAddresses?.writable ?? []), ...(meta?.loadedAddresses?.readonly ?? [])],
      instructions: message.instructions.map((item) => ix(item, 1)),
      innerInstructions: (meta?.innerInstructions ?? []).map((group) => ({ index: Number(group.index), instructions: group.instructions.map((item) => ix(item, 2)) })),
    };
    const temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    await writeFile(temporary, JSON.stringify(record));
    await rename(temporary, file);
    records.set(entry.signature, record);
    fetched++;
    return true;
  }
  failures.push({ step: `getTransaction ${entry.signature}`, error: "not found after 5 tries" });
  return false;
}

/** Loads every listed successful transaction not yet loaded, `CONCURRENCY` at a time. */
async function loadAll(): Promise<boolean> {
  const pending = listed.filter((entry) => entry.ok && !records.has(entry.signature));
  let next = 0;
  let ok = true;
  const worker = async () => {
    while (ok && next < pending.length) {
      const entry = pending[next++]!;
      if (!(await load(entry))) ok = false;
      if ((fetched + 1) % 500 === 0) await writeResult("in progress");
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  if (!ok && stoppedBecause === "complete") stoppedBecause = overCap() ? "time cap" : "request failed";
  return ok;
}

let mirror: Record<string, unknown> | null = null;
let spentCheck: Record<string, unknown> | null = null;
let catchUps = 0;
let lastMatch: Record<string, unknown> | null = null;

function ordered(): RawTransactionRecord[] {
  return listed.filter((entry) => entry.ok && records.has(entry.signature)).map((entry) => records.get(entry.signature)!);
}

async function writeResult(state: string): Promise<void> {
  const successful = listed.filter((entry) => entry.ok).length;
  const result = {
    endpoint: ENDPOINT_KIND,
    tree,
    queriedAt: new Date(started).toISOString(),
    state,
    readOnly: "getSignaturesForAddress, getTransaction and getAccountInfo only; no keys, no transaction sent",
    elapsedSeconds: Math.round((Date.now() - started) / 1000),
    stoppedBecause: state === "in progress" ? null : stoppedBecause,
    concurrency: CONCURRENCY,
    requestsPerSecond: RPS > 0 ? RPS : null,
    rateLimited,
    retried,
    listing: { signatures: listed.length, successful, complete: listingComplete, oldestSlot: listed[0]?.slot.toString() ?? null, newestSlot: listed.at(-1)?.slot.toString() ?? null },
    replayed: { transactions: records.size, of: successful, fetchedThisRun: fetched, fromCache, lastSlot: ordered().at(-1)?.slot ?? null },
    catchUps,
    mirror: mirror ? { status: mirror["status"], detail: mirror["detail"], utxo: view(mirror["utxo"]), nullifier: view(mirror["nullifier"]), counts: view(mirror["counts"]) } : null,
    lastMatch,
    spentCheck,
    failures,
  };
  const temporary = `${output}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  await writeFile(temporary, `${JSON.stringify(result, null, 2)}\n`);
  await rename(temporary, output!);
}

async function replay(): Promise<Record<string, unknown> | null> {
  const account = await call("getAccountInfo tree", () => rpc.getAccountInfo(tree, { encoding: "base64" }).send());
  if (!account?.value) return null;
  try {
    return (await helper("mirror", {
      treeAccount: new Uint8Array(Buffer.from(account.value.data[0], "base64")),
      tree: addressBytes(tree),
      poolProgram: addressBytes(PROGRAM),
      transactions: ordered().map((record) => ({ slot: BigInt(record.slot), groups: instructionGroups(record) })),
      leaves: [],
      values: [],
    })) as Record<string, unknown>;
  } catch (error) {
    failures.push({ step: "mirror", error: sanitize(error instanceof Error ? error.message : String(error)).slice(0, 300) });
    return null;
  }
}

/** The first nullifier queued on this tree: applied by a batch update once the tree's next index passed it. */
async function firstQueuedNullifier(): Promise<{ value: Uint8Array; signature: string; queueSeq: bigint } | undefined> {
  const all = ordered();
  for (let start = 0; start < all.length; start += 200) {
    const chunk = all.slice(start, start + 200);
    const response = (await helper("events", { poolProgram: addressBytes(PROGRAM), transactions: chunk.map((record) => ({ slot: BigInt(record.slot), groups: instructionGroups(record) })) })) as {
      transactions: { events: { inputs: { tree: Uint8Array; queueSeq: bigint; nullifier: Uint8Array }[] }[] }[];
    };
    for (const [position, tx] of response.transactions.entries()) {
      for (const event of tx.events) {
        const input = event.inputs.find((entry) => Buffer.from(entry.tree).equals(Buffer.from(addressBytes(tree))) && BigInt(entry.queueSeq) === 1n);
        if (input) return { value: new Uint8Array(input.nullifier), signature: chunk[position]!.signature, queueSeq: BigInt(input.queueSeq) };
      }
    }
  }
  return undefined;
}

process.on("SIGTERM", () => {
  stoppedBecause = "terminated";
  void writeResult("stopped").finally(() => process.exit(1));
});

if ((await listNew()) >= 0 && (await loadAll())) {
  for (; catchUps < 20 && !overCap(); catchUps++) {
    mirror = await replay();
    if (!mirror) {
      if (stoppedBecause === "complete") stoppedBecause = "account read failed";
      break;
    }
    if (mirror["status"] === "match") {
      lastMatch = { utxoRoot: hex((mirror["utxo"] as Record<string, unknown>)["chainRoot"]), nullifierRoot: hex((mirror["nullifier"] as Record<string, unknown>)["chainRoot"]), slot: ordered().at(-1)?.slot ?? null };
      break;
    }
    if (mirror["status"] === "mismatch") {
      stoppedBecause = "mismatch";
      break;
    }
    // Behind: transactions landed after the listing; list and load them, then compare again.
    if ((await listNew()) < 0 || !(await loadAll())) break;
  }
  if (mirror?.["status"] === "behind" && stoppedBecause === "complete") stoppedBecause = overCap() ? "time cap" : "did not catch up with the tip";
  if (mirror?.["status"] === "match") {
    const first = await firstQueuedNullifier();
    const unseen = new Uint8Array(32);
    unseen[31] = 7;
    if (first) {
      const account = await call("getAccountInfo tree", () => rpc.getAccountInfo(tree, { encoding: "base64" }).send());
      const checked = account?.value
        ? ((await helper("mirror", {
            treeAccount: new Uint8Array(Buffer.from(account.value.data[0], "base64")),
            tree: addressBytes(tree),
            poolProgram: addressBytes(PROGRAM),
            transactions: ordered().map((record) => ({ slot: BigInt(record.slot), groups: instructionGroups(record) })),
            leaves: [],
            values: [first.value, unseen],
          })) as { status: string; nullifier: { mirrorNextIndex: bigint }; nonInclusion: { spent: boolean; inTree: boolean; queued: boolean }[] })
        : undefined;
      spentCheck = checked
        ? {
            mirrorStatus: checked.status,
            nullifier: hex(first.value),
            queueSeq: first.queueSeq.toString(),
            spentIn: first.signature,
            appliedThroughIndex: checked.nullifier.mirrorNextIndex.toString(),
            reportedSpent: checked.nonInclusion[0]!.spent,
            inTree: checked.nonInclusion[0]!.inTree,
            queued: checked.nonInclusion[0]!.queued,
            control: { value: hex(unseen), reportedSpent: checked.nonInclusion[1]!.spent },
          }
        : null;
    }
  }
}
if (overCap() && stoppedBecause === "complete") stoppedBecause = "time cap";
await writeResult("finished");
