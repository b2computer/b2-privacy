import { execFile } from "node:child_process";
import { createHmac, pbkdf2Sync } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  appendTransactionMessageInstructions,
  assertIsTransactionWithBlockhashLifetime,
  createTransactionMessage,
  getAddressEncoder,
  getBase58Decoder,
  getBase58Encoder,
  getSignatureFromTransaction,
  pipe,
  sendTransactionWithoutConfirmingFactory,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type Instruction,
  type Signature,
} from "@solana/kit";
import { createSprClient, initializePoseidon } from "@heliuslabs/spr";
import { bytes32, poseidon } from "@heliuslabs/spr/keypair";
import { decodeOutputData } from "@heliuslabs/spr/transaction";
import type { TransactInstructionData } from "@heliuslabs/spr/interface";
import {
  B2Keys,
  B2Wallet,
  VAULT_PROGRAM_ID,
  VAULT_SECRET_LABEL,
  callVaultHelper,
  connect,
  endpointsFromEnv,
  isLoopbackUrl,
  sendPreparedVault,
  slip10Ed25519,
  vaultAuthority,
  vaultPda,
  vaultReleaseInstruction,
  vaultTransferInstruction,
  DEFAULT_VAULT_ARTIFACTS,
  type B2Connection,
  type FoundVaultUtxo,
  type NetworkRequest,
  type PreparedVaultTransaction,
  type VaultBuilt,
} from "b2-core";
import { countingSigner, freshMnemonics, type CountingSigner, type RunMnemonics } from "../helpers/actors.js";
import { airdrop, depositToMain } from "../helpers/chain.js";
import { isRegistryRead } from "../helpers/registry-read.js";
import { EvidenceRecorder, rawBytes, type Evidence } from "../helpers/evidence.js";
import { branded, collectLabels } from "../helpers/labels.js";
import { programFailure, sanitize } from "../helpers/refusal.js";
import { Blocked, Report, type SignatureRef } from "../helpers/report.js";

const execFileAsync = promisify(execFile);
const ROOT = new URL("../..", import.meta.url).pathname;
const VAULT_DIR = join(ROOT, "programs", "vault");
const EVIDENCE_DIR = join(ROOT, "evidence", "m4");
const SECTION_PATH = join(EVIDENCE_DIR, "report-section.md");
const SHIELDED_POOL = "ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW";
const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;

const SOL = 1_000_000_000n;
const MILLI = 1_000_000n;
const WINDOW = 16;
const RARE = 0.1;
const DECOYS = 15;
/** Gate 1: a shared rare window links only with at least this many varying bytes. */
const MIN_VARYING = 4;
/** Gate 2: fail when the binomial tail probability is below this. */
const ALPHA = 0.001;
/** Test 3's traffic: enough (spend, creator) pairs for gate 2's control to be decisive. */
const TRAFFIC_ROUNDS = 40;
/** The claim tag the circuits must use: ASCII "vltclaim". */
const TAG_CLAIM = 0x766c_7463_6c61_696dn;

const addressEncoder = getAddressEncoder();
const base58 = { encode: (bytes: Uint8Array) => getBase58Decoder().decode(bytes), decode: (text: string) => new Uint8Array(getBase58Encoder().encode(text)) };
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

type Actor = "alice" | "bob" | "carol" | "dave" | "erin" | "frank";
type OpKind = "deposit" | "transfer" | "release";

interface Op {
  readonly test: string;
  readonly kind: OpKind;
  readonly evidence: Evidence;
  readonly built: VaultBuilt | undefined;
  /** For transfers and releases: the vault UTXOs spent (ground truth for test 3). */
  readonly inputs: readonly FoundVaultUtxo[];
  /** Whose wallet spent them. */
  readonly actor: Actor | undefined;
}

interface Logged {
  readonly conn: B2Connection;
  readonly log: NetworkRequest[];
}

interface Run {
  conn: B2Connection;
  requests: NetworkRequest[];
  sponsor: CountingSigner;
  m: RunMnemonics;
  recorder: EvidenceRecorder;
  report: Report;
  wallets: B2Wallet[];
  live: Partial<Record<Actor, B2Wallet>>;
  ops: Op[];
  vaultTag: Address;
  vaultBump: number;
  tamperedTransfer?: boolean;
}

let run: Run;

async function logged(): Promise<Logged> {
  const log: NetworkRequest[] = [];
  const conn = await connect({
    endpoints: endpointsFromEnv(),
    onRequest: (entry) => {
      log.push(entry);
      run.requests.push(entry);
    },
  });
  return { conn, log };
}

async function open(actor: Actor, connection: B2Connection = run.conn): Promise<B2Wallet> {
  const wallet = await B2Wallet.open({ mnemonic: run.m[actor], connection, sponsor: run.sponsor.signer });
  run.wallets.push(wallet);
  run.recorder.annotate(wallet.mainAddress, `${actor} main (i=0)`);
  return wallet;
}

async function live(actor: Actor): Promise<B2Wallet> {
  return (run.live[actor] ??= await open(actor));
}

async function fund(actor: Actor, shielded: bigint): Promise<void> {
  const wallet = await live(actor);
  await capture((await airdrop(run.conn, wallet.mainAddress, shielded + 2n * SOL)).signature, "0", `airdrop-${actor}-main`);
  await capture((await depositToMain(run.conn, run.m[actor], shielded)).signature, "0", `${actor}-deposit-to-pool`);
  await wallet.sync([0]);
}

async function capture(signature: Signature | string, test: string, label: string): Promise<Evidence> {
  return run.recorder.capture(signature as Signature, test, label);
}

async function record(
  test: string,
  kind: OpKind,
  label: string,
  sent: { signature: Signature; built: VaultBuilt },
  inputs: readonly FoundVaultUtxo[] = [],
  actor?: Actor,
): Promise<Evidence> {
  const evidence = await capture(sent.signature, test, label);
  expect(evidence.err, label).toBeNull();
  run.ops.push({ test, kind, evidence, built: sent.built, inputs, actor });
  return evidence;
}

function ref(entry: Evidence): SignatureRef {
  return { label: entry.label, signature: entry.signature, file: entry.file };
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

/** Sends without preflight, so a refused transaction lands on chain as failed. */
async function sendUnchecked(instruction: Instruction): Promise<{ signature: Signature; landed: boolean; included: boolean }> {
  const rpc = run.conn.client.solanaRpc;
  const { value: lifetime } = await rpc.getLatestBlockhash().send();
  const signed = await signTransactionMessageWithSigners(
    pipe(
      createTransactionMessage({ version: 1 }),
      (draft) => setTransactionMessageFeePayerSigner(run.sponsor.signer, draft),
      (draft) => setTransactionMessageLifetimeUsingBlockhash(lifetime, draft),
      (draft) => setTransactionMessageConfig({ computeUnitLimit: 1_400_000, loadedAccountsDataSizeLimit: 64 * 1024 * 1024 }, draft),
      (draft) => appendTransactionMessageInstructions([instruction], draft),
    ),
  );
  assertIsTransactionWithBlockhashLifetime(signed);
  const signature = getSignatureFromTransaction(signed);
  await sendTransactionWithoutConfirmingFactory({ rpc })(signed, { commitment: "confirmed", skipPreflight: true });
  for (let attempt = 0; attempt < 80; attempt++) {
    const { value } = await rpc.getSignatureStatuses([signature]).send();
    const status = value[0];
    if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") {
      return { signature, landed: status.err === null, included: true };
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return { signature, landed: false, included: false };
}

interface Mutation {
  readonly field: string;
  readonly method: "structured" | "raw";
  readonly build: () => Promise<Instruction>;
}

/**
 * Every field of a prepared transfer's or release's instruction data outside
 * the two proofs, changed one at a time.
 */
function mutations(prepared: PreparedVaultTransaction, kind: "transfer" | "release", strangerViewingKey: Uint8Array, stranger: Address): Mutation[] {
  const original = prepared.transact;
  const instruction = prepared.instruction;
  const rebuild = (transact: TransactInstructionData) =>
    (kind === "transfer" ? vaultTransferInstruction : vaultReleaseInstruction)({
      programId: VAULT_PROGRAM_ID,
      conn: run.conn,
      sponsor: run.sponsor.signer,
      proof: prepared.programProof,
      transact,
    });
  const raw = (edit: (data: Uint8Array) => Uint8Array) => async (): Promise<Instruction> => ({ ...instruction, data: edit(new Uint8Array(instruction.data ?? [])) });
  const structured = (field: string, change: (transact: TransactInstructionData) => TransactInstructionData): Mutation => ({
    field,
    method: "structured",
    build: () => rebuild(change(original)),
  });
  const flip = <T extends Uint8Array>(bytes: T, at = bytes.length - 1): T => {
    const copy = new Uint8Array(bytes) as T;
    copy[at] = (copy[at] ?? 0) ^ 0x01;
    return copy;
  };
  const random = (length: number) => crypto.getRandomValues(new Uint8Array(length));
  const transactStart = 1 + 128 + 1;
  const list: Mutation[] = [
    { field: "instruction tag", method: "raw", build: raw((data) => ((data[0] = kind === "transfer" ? 1 : 2), data)) },
    { field: "vault bump", method: "raw", build: raw((data) => ((data[transactStart - 1] = (run.vaultBump + 255) % 256), data)) },
    { field: "expiry", method: "raw", build: raw((data) => (new DataView(data.buffer).setBigUint64(transactStart, 4_102_444_800n, true), data)) },
    structured("transaction viewing key", (tx) => ({ ...tx, txViewingPk: flip(tx.txViewingPk) })),
    structured("salt", (tx) => ({ ...tx, salt: flip(tx.salt) })),
    {
      field: "interface transfers (a 1-lamport SOL withdrawal added)",
      method: "raw",
      build: raw((data) => {
        const at = transactStart + 8 + 33 + 16;
        const out = new Uint8Array(data.length + 9);
        out.set(data.subarray(0, at));
        out[at] = 1;
        out[at + 1] = 1;
        new DataView(out.buffer).setBigUint64(at + 2, 1n, true);
        out.set(data.subarray(at + 1), at + 10);
        return out;
      }),
    },
    structured("data hash", (tx) => ({ ...tx, dataHash: bytes32(random(32)) })),
    structured("ring data hash", (tx) => ({ ...tx, ringDataHash: bytes32(random(32)) })),
  ];
  original.outputs.forEach((output, slot) => {
    const data = output.data;
    list.push(structured(`output ${slot} commitment`, (tx) => ({ ...tx, outputs: tx.outputs.map((entry, index) => (index === slot ? { ...entry, utxoHash: flip(entry.utxoHash) } : entry)) })));
    list.push(
      structured(`output ${slot} owner tag`, (tx) => ({
        ...tx,
        outputs: tx.outputs.map((entry, index) => (index === slot ? { ...entry, ownerTag: { kind: "inline" as const, value: bytes32(new Uint8Array(addressEncoder.encode(stranger))) } } : entry)),
      })),
    );
    if (data) {
      const frame = decodeOutputData(data);
      const prefixAt = data.length - frame.body.length;
      list.push(structured(`output ${slot} encrypted payload (last byte)`, (tx) => ({ ...tx, outputs: tx.outputs.map((entry, index) => (index === slot ? { ...entry, data: flip(data) } : entry)) })));
      list.push(
        structured(`output ${slot} viewing-key prefix`, (tx) => ({
          ...tx,
          outputs: tx.outputs.map((entry, index) => {
            if (index !== slot) return entry;
            const changed = new Uint8Array(data);
            changed.set(strangerViewingKey, prefixAt);
            return { ...entry, data: changed };
          }),
        })),
      );
    }
  });
  list.push(
    structured("messages (one added)", (tx) => ({ ...tx, messages: [{ viewTag: bytes32(random(32)), data: random(80) }] })),
    structured("private transaction hash", (tx) => ({ ...tx, privateTxHash: flip(tx.privateTxHash) })),
    structured("circuit id", (tx) => ({ ...tx, circuit: { ...tx.circuit, outputs: tx.circuit.outputs === 2 ? 4 : 2 } as TransactInstructionData["circuit"] })),
    structured("input nullifier", (tx) => ({ ...tx, inputs: tx.inputs.map((input, index) => (index === 0 ? { ...input, nullifierHash: flip(input.nullifierHash) } : input)) })),
    { field: "input tree index", method: "raw", build: raw((data) => ((data[data.length - 6] = 1), data)) },
    {
      field: "UTXO root index",
      method: "raw",
      build: raw((data) => {
        const view = new DataView(data.buffer);
        view.setUint16(data.length - 4, (view.getUint16(data.length - 4, true) + 99) % 100, true);
        return data;
      }),
    },
    {
      field: "nullifier root index",
      method: "raw",
      build: raw((data) => {
        const view = new DataView(data.buffer);
        view.setUint16(data.length - 2, (view.getUint16(data.length - 2, true) + 99) % 100, true);
        return data;
      }),
    },
  );
  return list;
}

interface TamperRow {
  readonly kind: string;
  readonly field: string;
  readonly method: string;
  readonly landed: boolean;
  readonly included: boolean;
  readonly refusal: string;
  readonly signature: string;
  readonly file: string | undefined;
}

async function tamper(prepared: PreparedVaultTransaction, kind: "transfer" | "release"): Promise<TamperRow[]> {
  const strangerKeys = await B2Keys.fromMnemonic(run.m.frank);
  const strangerViewingKey = strangerKeys.receiveKeypair(1).viewingPublicKey().toBytes();
  const stranger = strangerKeys.mainAddress();
  strangerKeys.destroy();
  const rows: TamperRow[] = [];
  for (const mutation of mutations(prepared, kind, strangerViewingKey, stranger)) {
    let instruction: Instruction;
    let method: string = mutation.method;
    try {
      instruction = await mutation.build();
    } catch (error) {
      rows.push({ kind, field: mutation.field, method, landed: false, included: false, refusal: `the client cannot encode it: ${sanitize(String(error)).slice(0, 120)}`, signature: "—", file: undefined });
      continue;
    }
    const sent = await sendUnchecked(instruction);
    let refusal = sent.included ? "" : "not included (rejected before execution)";
    let file: string | undefined;
    if (sent.included) {
      const evidence = await capture(sent.signature, "2", `tampered-${kind}-${mutation.field.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`);
      file = evidence.file;
      const failed = evidence.logs.find((line) => / failed: /.test(line));
      refusal = sent.landed ? "**LANDED**" : sanitize(failed ? programFailure(failed, run.recorder.roles) : JSON.stringify(evidence.err)).slice(0, 200);
    }
    if (method === "structured" && !sent.included) method = "structured";
    rows.push({ kind, field: mutation.field, method, landed: sent.landed, included: sent.included, refusal, signature: sent.signature, file });
  }
  return rows;
}

/** A connection like b2-core's, but with the SDK fetching proof data in the client. Loopback only. */
async function clientFetchedConnection(log: NetworkRequest[]): Promise<B2Connection> {
  const endpoints = endpointsFromEnv();
  const loopbackFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const entry = { url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : "", loopback: isLoopbackUrl(url), at: Date.now() };
    log.push(entry);
    run.requests.push(entry);
    if (!entry.loopback) throw new Error(`refusing a non-loopback request to ${new URL(url).host}`);
    return globalThis.fetch(input, init);
  };
  await initializePoseidon();
  const client = await createSprClient({ ...endpoints, proofDataSource: "client", fetch: loopbackFetch });
  return Object.freeze({ client, endpoints });
}

/** The proof in a Merkle-proof response whose `leaf` is `leaf`. */
function proofFor(proofs: readonly unknown[], leaf: Uint8Array): unknown {
  const target = hex(leaf);
  const found = proofs.find((proof) => {
    const value = (proof as { leaf?: unknown }).leaf;
    return value instanceof Uint8Array && hex(value) === target;
  });
  if (found === undefined) throw new Error("the Merkle-proof response has no proof for the real leaf");
  return found;
}

/** Every encoding a byte value could take in a request body. */
function encodings(bytes: Uint8Array): string[] {
  const out = [hex(bytes), base58.encode(bytes), Buffer.from(bytes).toString("base64"), `[${[...bytes].join(",")}]`];
  if (bytes.length === 32) out.push(BigInt(`0x${hex(bytes)}`).toString());
  return out;
}

interface ParsedRequest {
  readonly endpoint: "rpc" | "indexer" | "prover" | "other";
  readonly method: string;
  readonly params: unknown;
  readonly bodyBytes: number;
}

function parse(request: NetworkRequest, endpoints: { solanaRpcUrl: string; indexerUrl: string; proverUrl: string }): ParsedRequest {
  const endpoint = request.url.startsWith(endpoints.solanaRpcUrl)
    ? "rpc"
    : request.url.startsWith(endpoints.indexerUrl)
      ? "indexer"
      : request.url.startsWith(endpoints.proverUrl)
        ? "prover"
        : "other";
  let method = new URL(request.url).pathname;
  let params: unknown;
  try {
    const body = JSON.parse(request.body) as { method?: string; params?: unknown };
    if (body.method) method = body.method;
    params = body.params;
  } catch {
    params = undefined;
  }
  return { endpoint, method, params, bodyBytes: request.body.length };
}

/** The first value under `key`, anywhere in a JSON value. */
function findKey(value: unknown, key: string): unknown {
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = findKey(entry, key);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (value !== null && typeof value === "object") {
    if (key in value) return (value as Record<string, unknown>)[key];
    for (const entry of Object.values(value)) {
      const found = findKey(entry, key);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value !== null && typeof value === "object") return Object.values(value).flatMap(strings);
  return [];
}

/** All 16-byte windows of a transaction's raw bytes, without the blockhash and signatures. */
function windows(entry: Evidence, bytes: Uint8Array = rawBytes(entry)): Set<string> {
  const masked = new Uint8Array(bytes.length);
  const mask = (needle: Uint8Array) => {
    for (let start = 0; start + needle.length <= bytes.length; start++) {
      let match = true;
      for (let offset = 0; offset < needle.length && match; offset++) match = bytes[start + offset] === needle[offset];
      if (match) masked.fill(1, start, start + needle.length);
    }
  };
  mask(base58.decode((entry.message as { recentBlockhash: string }).recentBlockhash));
  for (const signature of entry.signatures) mask(base58.decode(signature));
  const out = new Set<string>();
  for (let start = 0; start + WINDOW <= bytes.length; start++) {
    if (masked.subarray(start, start + WINDOW).some((flag) => flag === 1)) continue;
    out.add(hex(bytes.subarray(start, start + WINDOW)));
  }
  return out;
}

/** Bytes of the blockhash and every signature, found by value: a v1 transaction puts them where its format says. */
function maskOf(entry: Evidence, bytes: Uint8Array): Uint8Array {
  const masked = new Uint8Array(bytes.length);
  const buffer = Buffer.from(bytes);
  for (const needle of [base58.decode((entry.message as { recentBlockhash: string }).recentBlockhash), ...entry.signatures.map((signature) => base58.decode(signature))]) {
    for (let at = buffer.indexOf(needle); at >= 0; at = buffer.indexOf(needle, at + 1)) masked.fill(1, at, at + needle.length);
  }
  return masked;
}

interface CorrelationTx {
  readonly signature: string;
  readonly label: string;
  readonly kind: OpKind;
  readonly bytes: Uint8Array;
  readonly masked: Uint8Array;
  /** For a spend: the transactions that created its inputs. */
  readonly creators: readonly string[];
}

interface Correlation {
  readonly threshold: number;
  readonly original: { links: number; pairs: { label: string; creator: string; windows: { window: string; varying: number }[] }[] };
  readonly gate1: { hits: { spend: string; label: string; creator: string; window: string; offset: number; varying: number }[] };
  readonly gate2: { n: number; k: number; p0: number; probability: number; perSpend: { label: string; candidates: number; sharing: number }[] };
}

/** P(X >= k) for X ~ Binomial(n, p). */
function binomialTail(k: number, n: number, p: number): number {
  if (k <= 0) return 1;
  if (p <= 0) return 0;
  if (p >= 1) return 1;
  const logChoose = (m: number, x: number) => {
    let total = 0;
    for (let i = 1; i <= x; i++) total += Math.log(m - x + i) - Math.log(i);
    return total;
  };
  let sum = 0;
  for (let x = k; x <= n; x++) sum += Math.exp(logChoose(n, x) + x * Math.log(p) + (n - x) * Math.log(1 - p));
  return Math.min(1, sum);
}

/** Test 3's two gates over one set of transaction bytes. */
function correlate(txs: readonly CorrelationTx[]): Correlation {
  const starts = new Map<string, Map<string, number[]>>();
  for (const tx of txs) {
    const map = new Map<string, number[]>();
    for (let start = 0; start + WINDOW <= tx.bytes.length; start++) {
      if (tx.masked.subarray(start, start + WINDOW).some((flag) => flag === 1)) continue;
      const key = hex(tx.bytes.subarray(start, start + WINDOW));
      map.set(key, [...(map.get(key) ?? []), start]);
    }
    starts.set(tx.signature, map);
  }
  const counts = new Map<string, number>();
  for (const map of starts.values()) for (const key of map.keys()) counts.set(key, (counts.get(key) ?? 0) + 1);
  const threshold = RARE * txs.length;
  const varying = new Map<string, Uint8Array>();
  for (const tx of txs) {
    const flags = new Uint8Array(tx.bytes.length).fill(1);
    for (const [key, offsets] of starts.get(tx.signature)!) if ((counts.get(key) ?? 0) >= threshold) for (const offset of offsets) flags.fill(0, offset, offset + WINDOW);
    varying.set(tx.signature, flags);
  }
  const rareShared = (a: string, b: string) => [...starts.get(a)!.keys()].filter((key) => (counts.get(key) ?? 0) < threshold && starts.get(b)!.has(key));
  const varyingAt = (signature: string, offset: number) => varying.get(signature)!.subarray(offset, offset + WINDOW).reduce((sum, flag) => sum + flag, 0);
  const byId = new Map(txs.map((tx) => [tx.signature, tx]));
  const spends = txs.filter((tx) => tx.kind !== "deposit");

  const original: Correlation["original"] = { links: 0, pairs: [] };
  const gate1: Correlation["gate1"] = { hits: [] };
  let n = 0;
  let k = 0;
  for (const spend of spends) {
    for (const creator of spend.creators) {
      n++;
      const shared = rareShared(spend.signature, creator);
      if (shared.length === 0) continue;
      k++;
      original.links += shared.length;
      const windows = shared.map((window) => ({ window, varying: Math.max(...starts.get(spend.signature)!.get(window)!.map((offset) => varyingAt(spend.signature, offset))) }));
      original.pairs.push({ label: spend.label, creator, windows });
      for (const window of shared) {
        for (const offset of starts.get(spend.signature)!.get(window)!) {
          const count = varyingAt(spend.signature, offset);
          if (count >= MIN_VARYING) gate1.hits.push({ spend: spend.signature, label: spend.label, creator, window, offset, varying: count });
        }
      }
    }
  }
  const perSpend: Correlation["gate2"]["perSpend"] = [];
  for (const spend of spends) {
    const types = new Set(spend.creators.map((creator) => byId.get(creator)!.kind));
    const candidates = txs.filter((tx) => tx !== spend && types.has(tx.kind) && !spend.creators.includes(tx.signature) && !tx.creators.includes(spend.signature));
    if (candidates.length === 0) continue;
    const sharing = candidates.filter((tx) => rareShared(spend.signature, tx.signature).length > 0).length;
    perSpend.push({ label: spend.label, candidates: candidates.length, sharing });
  }
  const p0 = perSpend.length === 0 ? 0 : perSpend.reduce((sum, entry) => sum + entry.sharing / entry.candidates, 0) / perSpend.length;
  return { threshold, original, gate1, gate2: { n, k, p0, probability: binomialTail(k, n, p0), perSpend } };
}

describe("b2-core milestone 4 on localnet: review hardening", () => {
  beforeAll(async () => {
    const requests: NetworkRequest[] = [];
    const conn = await connect({ endpoints: endpointsFromEnv(), onRequest: (entry) => requests.push(entry) });
    const recorder = new EvidenceRecorder(conn, EVIDENCE_DIR);
    await recorder.reset();
    const report = new Report({ evidenceLink: "evidence/m4", heading: "###" });
    const vault = await vaultAuthority(VAULT_PROGRAM_ID);
    const { bump } = await vaultPda(VAULT_PROGRAM_ID);
    run = { conn, requests, sponsor: await countingSigner(), m: freshMnemonics(), recorder, report, wallets: [], live: {}, ops: [], vaultTag: vault.pda, vaultBump: bump };

    report.plan("1", "Regression", "Every milestone 1, 2 and 3 test passes in the same run with the brand-neutral labels (claim tag `vltclaim`, secret key `vault/secret/v1`).");
    report.plan("2", "Tampering by the relayer", "For one transfer and one release, after both proofs are made, one change at a time is sent: one byte of an output's encrypted payload, an output's viewing-key prefix, then every other field of the instruction data outside the proofs. Each is refused on chain. STOP if any lands.");
    report.plan("3", "Byte correlation", "For every vault spend, no 16-byte window of its raw bytes (blockhash and signatures excluded) also occurs in the transaction that created the spent UTXO and in fewer than 10% of all vault transactions. Control: the input's one-time viewing key (which its creator shows in the clear) planted into a copy of a spend is reported.");
    report.plan("4", "Sync privacy", "Every request made by vault sync, balance and recovery is a vault-tag query or a chain-wide read, and none carries a nullifier, UTXO hash, leaf index, viewing key or address of the wallet.");
    report.plan("5", "Labels", "No circuit constant or derivation label contains `b2`, `who` or `50x`; the circuits and the wallet use exactly `vltclaim` and `vault/secret/v1`.");
    report.plan("6", "Spend-time visibility (evidence)", "For one transfer and one release, every indexer and prover request made while building it and what in each identifies the coin spent; Merkle proofs for 16 leaves at once (1 real, 15 decoys): allowed, and does the spend still work.");
    report.plan("7", "Mainnet facts (evidence)", "Read-only, against api.mainnet-beta.solana.com: whether the privacy pool program exists and is executable; time span and transactions per hour of its last 1,000 signatures; version, size, fee, signers and fee-payer lamport change of 20 sampled transactions.");

    await capture((await airdrop(conn, run.sponsor.address, 200n * SOL)).signature, "0", "airdrop-sponsor");
    recorder.annotate(run.sponsor.address, "sponsor");
    recorder.annotate(vault.pda, "vault PDA");
    recorder.annotate(VAULT_PROGRAM_ID, "vault program");
    recorder.annotate(SHIELDED_POOL, "shielded pool");
    recorder.annotate(SYSTEM_PROGRAM, "System Program");
    recorder.annotate(conn.client.tree, "pool tree account");
  });

  afterAll(async () => {
    for (const wallet of run.wallets) wallet.destroy();
    await run.recorder.writeLegend();
    const rows = run.report.rows;
    const statusOf = (ids: readonly string[]) => ids.map((id) => `${id}: ${rows.find((row) => row.id === id)?.status ?? "?"}`).join(", ");
    const stop = rows.find((row) => row.status === "blocked" && /STOP/.test(row.actual));
    const header = [
      "## Milestone 4 · review hardening",
      "",
      `Summary: acceptance tests ${statusOf(["1", "2", "3", "4", "5"])}; evidence tests ${statusOf(["6", "7"])}. ` +
        (stop ? `STOP condition hit in test ${stop.id}.` : "No STOP condition was hit."),
      "",
      `Generated on ${new Date().toISOString()}. Localnet only (the mainnet facts script in test 7 is read-only and outside b2-core); ${run.requests.length} requests from the TypeScript clients, ` +
        `${run.requests.filter((entry) => !entry.loopback).length} non-loopback. Evidence: ${run.recorder.entries.length} transaction files in [\`evidence/m4/\`](evidence/m4/), with ` +
        "[`tampering.json`](evidence/m4/tampering.json), [`byte-correlation.json`](evidence/m4/byte-correlation.json), [`sync-privacy.json`](evidence/m4/sync-privacy.json), " +
        "[`spend-visibility.json`](evidence/m4/spend-visibility.json), [`mainnet-facts.json`](evidence/m4/mainnet-facts.json) and the legend [`legend.json`](evidence/m4/legend.json).",
    ].join("\n");
    run.report.environment("Labels", "claim tag ASCII `vltclaim` (0x766c74636c61696d); vault secret key `vault/secret/v1`; request prefix `b2:`");
    run.report.environment("Vault program", `${VAULT_PROGRAM_ID}; vault PDA ${run.vaultTag}, bump ${run.vaultBump}`);
    run.report.environment("Crates", "spr-* 0.10.0, spr-hasher 0.8.0, xark 0.3.1; Rust 1.98.1; platform tools v1.54; `--features test-keys`");
    for (const note of NOTES) run.report.note(note);
    await run.report.write(SECTION_PATH, header);
  });

  it("1 · regression: milestones 1 to 3 pass in this run", { timeout: 120_000 }, async () => {
    await run.report.run("1", async () => {
      const started = Number(process.env["B2_RUN_STARTED"] ?? Number.NaN);
      if (!Number.isFinite(started)) throw new Error("B2_RUN_STARTED is unset: run the suite through vitest's global setup");
      const results: string[] = [];
      for (const milestone of ["1", "2", "3"]) {
        const file = join(ROOT, "evidence", `m${milestone}`, "report-section.md");
        if ((await stat(file)).mtimeMs < started) throw new Error(`milestone ${milestone} did not run before milestone 4 in this process; run \`pnpm test:local\``);
        const statuses = [...(await readFile(file, "utf8")).matchAll(/^\| (\d+) \| [^|]+ \|.*\| \*\*(pass|fail|blocked)\*\* \|/gm)].map((match) => ({ id: match[1]!, status: match[2]! }));
        expect(statuses.length, `milestone ${milestone} rows`).toBeGreaterThan(0);
        for (const entry of statuses) expect(entry.status, `milestone ${milestone} test ${entry.id}`).toBe("pass");
        results.push(`milestone ${milestone}: ${statuses.length}/${statuses.length} pass`);
      }
      const rust = join(VAULT_DIR, "target", "results", "vault-rust.json");
      if ((await stat(rust).then((entry) => entry.mtimeMs, () => 0)) < started) throw new Error("milestone 2's Rust end-to-end test did not pass in this run");
      results.push("milestone 2 Rust end-to-end: pass");
      return {
        actual: `${results.join("; ")}. The circuits, verifying keys and vault secrets in this run use \`vltclaim\` and \`vault/secret/v1\`.`,
        signatures: [],
        leakage: "As recorded in the milestone 1 to 3 sections.",
      };
    });
  });

  it("5 · no brand name in any circuit constant or derivation label", { timeout: 120_000 }, async () => {
    await run.report.run("5", async () => {
      const labels = await collectLabels(ROOT);
      const flagged = branded(labels);
      expect(flagged).toEqual([]);
      const tag = labels.find((label) => label.file.endsWith("lib.rs") && label.kind === "u64 constant");
      expect(tag?.text).toBe("vltclaim");
      expect(VAULT_SECRET_LABEL).toBe("vault/secret/v1");

      // The compiled circuits use the tag: the helper's claim equals Poseidon(0x766c74636c61696d, secret).
      await initializePoseidon();
      const secret = new Uint8Array(32).fill(7, 1);
      const helper = (await callVaultHelper(DEFAULT_VAULT_ARTIFACTS, "claim", { secret })) as { claim: Uint8Array };
      const field = (value: bigint) => Uint8Array.from(Buffer.from(value.toString(16).padStart(64, "0"), "hex"));
      expect(hex(new Uint8Array(helper.claim))).toBe(hex(poseidon([field(TAG_CLAIM), secret])));
      const claimCheck = "the circuit's claim equals Poseidon(0x766c74636c61696d, secret)";

      // The wallet's vault secret is HMAC-SHA512(`vault/secret/v1`, key i's SLIP-0010 secret), first 31 bytes behind a zero byte.
      const keys = await B2Keys.fromMnemonic(run.m.alice);
      try {
        const seed = pbkdf2Sync(run.m.alice.normalize("NFKD"), "mnemonic", 2048, 64, "sha512");
        const hardened = 0x8000_0000;
        const slip = slip10Ed25519(new Uint8Array(seed), [44 + hardened, 501 + hardened, 3 + hardened, hardened]);
        const expected = new Uint8Array(32);
        expected.set(createHmac("sha512", "vault/secret/v1").update(slip).digest().subarray(0, 31), 1);
        expect(hex(keys.vaultSecret(3))).toBe(hex(expected));
        slip.fill(0);
      } finally {
        keys.destroy();
      }
      await writeFile(join(EVIDENCE_DIR, "labels.json"), `${JSON.stringify({ labels, flagged }, null, 2)}\n`);
      return {
        actual:
          `${labels.length} circuit constants and derivation labels found (${[...new Set(labels.map((label) => `\`${label.text}\``))].join(", ")}); none contains b2, who or 50x. ` +
          `${claimCheck}; the wallet's vault secret equals HMAC-SHA512 keyed with \`vault/secret/v1\`.`,
        signatures: [],
        leakage: "None (source and local checks).",
      };
    });
  });

  it("2 · tampering by the relayer", { timeout: 2_400_000 }, async () => {
    await run.report.run("2", async () => {
      const alice = await live("alice");
      const bob = await live("bob");
      await fund("alice", 8n * SOL);
      const self = await alice.issueVaultRequest();
      await record("2", "deposit", "alice-deposits-3-sol-to-own-vault-request", await alice.vaultDeposit(self.request, 3n * SOL));
      const bobRequest = await bob.issueVaultRequest();

      const transfer = await alice.prepareVaultTransfer(bobRequest.request, 300n * MILLI);
      const transferRows = await tamper(transfer, "transfer");
      const transferLanded = transferRows.filter((row) => row.landed);
      const transferControl = await sendPreparedVault(run.conn, transfer);
      const transferEvidence = await record("2", "transfer", "control-alice-pays-bob-0.3", { signature: transferControl.signature, built: transfer.built }, transfer.inputs, "alice");

      const change = (await alice.vaultUtxos()).find((utxo) => utxo.index === transfer.change.index && !utxo.spent)!;
      const release = await alice.prepareVaultRelease(change, { amount: 200n * MILLI });
      const releaseRows = await tamper(release, "release");
      const releaseControl = await sendPreparedVault(run.conn, release);
      const releaseEvidence = await record("2", "release", "control-alice-releases-0.2", { signature: releaseControl.signature, built: release.built }, [change], "alice");

      const rows = [...transferRows, ...releaseRows];
      await writeFile(join(EVIDENCE_DIR, "tampering.json"), `${JSON.stringify(rows, null, 2)}\n`);
      run.report.section(
        "Test 2: tampering by the relayer",
        [
          "Each row is the proven transaction with one field changed, sent with preflight off so a refusal is a failed transaction on chain. The proofs (the vault program's and the privacy pool's) are never changed.",
          "",
          "| Spend | Field changed | Edit | Landed | Refused by |",
          "|-------|---------------|------|--------|------------|",
          ...rows.map((row) => `| ${row.kind} | ${row.field} | ${row.method} | ${row.landed ? "**yes**" : row.included ? "no (failed on chain)" : "no"} | ${row.file ? `[${row.refusal.replaceAll("|", "\\|")}](evidence/m4/${row.file})` : row.refusal.replaceAll("|", "\\|")} |`),
          "",
          `Controls: the untampered transfer \`${transferControl.signature}\` and release \`${releaseControl.signature}\` landed.`,
        ].join("\n"),
      );
      const landed = rows.filter((row) => row.landed);
      if (landed.length > 0) {
        throw new Blocked(`STOP: tampered transactions landed, so these bytes are unbound: ${landed.map((row) => `${row.kind} ${row.field} (${row.signature})`).join("; ")}`);
      }
      for (const row of rows) expect(row.included || row.refusal.startsWith("the client cannot encode"), `${row.kind} ${row.field}`).toBe(true);
      expect(transferLanded).toEqual([]);
      return {
        actual:
          `${rows.length} tampered transactions (${transferRows.length} on the transfer, ${releaseRows.length} on the release), each refused on chain: ` +
          `${[...new Set(rows.map((row) => row.refusal.replace(/^.*refused: /, "").replace(/custom program error: 0x[0-9a-f]+ /, "")))].slice(0, 6).join("; ")}. Both untampered controls landed.`,
        signatures: [ref(transferEvidence), ref(releaseEvidence)],
        leakage: "A failed transaction is public: the sponsor pays its fee, and its bytes show a proven spend that was altered. Nothing is spent.",
      };
    });
  });

  it("6 · spend-time visibility (evidence)", { timeout: 1_200_000 }, async () => {
    await run.report.run("6", async () => {
      const carol = await live("carol");
      type Seen = { endpoint: string; method: string; identifies: string[]; bytes: number; proverInputs?: unknown };
      const spends: { label: string; coin: { utxoHash: string; nullifier: string; leafIndex: string }; requests: Seen[]; signature: string }[] = [];
      const identify = (body: string, utxo: FoundVaultUtxo) => {
        const found: string[] = [];
        if (encodings(utxo.utxoHash).some((form) => body.includes(form))) found.push("UTXO hash");
        if (encodings(utxo.nullifier).some((form) => body.includes(form))) found.push("nullifier");
        const leafHex = `0x${utxo.leafIndex.toString(16)}`;
        if (new RegExp(`"(leaf_?[iI]ndex|leafIndices|leaves)"\\s*:\\s*\\[?\\s*"?${utxo.leafIndex}"?\\b`).test(body) || body.includes(`"statePathIndex":"${leafHex}"`)) {
          found.push(`leaf index ${utxo.leafIndex}`);
        }
        return found;
      };
      const watch = async (label: string, wallet: B2Wallet, log: NetworkRequest[], conn: B2Connection, build: () => Promise<PreparedVaultTransaction>, spent: FoundVaultUtxo) => {
        const from = log.length;
        const prepared = await build();
        const requests = log.slice(from).map((request): Seen => {
          const parsed = parse(request, conn.endpoints);
          const seen: Seen = { endpoint: parsed.endpoint, method: parsed.method, identifies: identify(request.body, spent), bytes: parsed.bodyBytes };
          if (parsed.endpoint === "prover") {
            // The coin's identifiers only (commitment, nullifier, leaf position), never the rest of the witness.
            const inputs = (JSON.parse(request.body) as { inputs?: Record<string, unknown>[] }).inputs;
            if (Array.isArray(inputs)) {
              seen.proverInputs = inputs.map((input) => ({ commitment: input["commitment"] ?? null, nullifier: input["nullifier"] ?? null, statePathIndex: input["statePathIndex"] ?? null }));
            }
          }
          return seen;
        });
        const sent = await sendPreparedVault(run.conn, prepared);
        spends.push({ label, coin: { utxoHash: base58.encode(spent.utxoHash), nullifier: base58.encode(spent.nullifier), leafIndex: String(spent.leafIndex) }, requests, signature: sent.signature });
        void wallet;
        return { prepared, sent };
      };

      // A transfer: Bob pays Carol from the 0.3 he received in test 2.
      const bobLogged = await logged();
      const bob = await open("bob", bobLogged.conn);
      const carolRequest = await carol.issueVaultRequest();
      const bobUtxo = (await bob.vaultUtxos()).find((utxo) => !utxo.spent && utxo.amount === 300n * MILLI)!;
      const t = await watch("transfer (Bob pays Carol 0.25)", bob, bobLogged.log, bobLogged.conn, () => bob.prepareVaultTransfer(carolRequest.request, 250n * MILLI, { inputs: [bobUtxo] }), bobUtxo);
      const transferEvidence = await record("6", "transfer", "bob-pays-carol-0.25", { signature: t.sent.signature, built: t.prepared.built }, [bobUtxo], "bob");

      // A release: Carol releases 0.1 of it.
      const carolLogged = await logged();
      const carolWatched = await open("carol", carolLogged.conn);
      const carolUtxo = (await carolWatched.vaultUtxos()).find((utxo) => !utxo.spent && utxo.amount === 250n * MILLI)!;
      const r = await watch("release (Carol releases 0.1)", carolWatched, carolLogged.log, carolLogged.conn, () => carolWatched.prepareVaultRelease(carolUtxo, { amount: 100n * MILLI }), carolUtxo);
      const releaseEvidence = await record("6", "release", "carol-releases-0.1", { signature: r.sent.signature, built: r.prepared.built }, [carolUtxo], "carol");

      // Decoys: the same SDK, with the client fetching proofs itself ("client" proof data), every
      // Merkle-proof request widened to the real leaf and 15 other vault UTXOs, shuffled.
      const decoyLog: NetworkRequest[] = [];
      const decoyConn = await clientFetchedConnection(decoyLog);
      const client = decoyConn.client as unknown as Record<string, unknown>;
      // Decoys: other leaves of the tree, from the public listing of its transactions.
      const decoyLeaves: Uint8Array[] = [];
      for (const entry of await run.conn.client.solanaRpc.getSignaturesForAddress(run.conn.client.tree, { limit: 200 }).send()) {
        if (entry.err !== null || decoyLeaves.length >= 4 * DECOYS) continue;
        const shielded = await run.conn.client.getShieldedTransactionsBySignature(entry.signature);
        for (const { transaction } of shielded.transactions) for (const slot of transaction.outputSlots) decoyLeaves.push(bytes32(new Uint8Array(slot.outputContext.hash)));
      }
      const batches: { requested: number; returned: number; error?: string }[] = [];
      const original = client["getMerkleProofs"] as (tree: Address, leaves: readonly Uint8Array[], ...rest: unknown[]) => Promise<{ proofs: readonly unknown[] }>;
      client["getMerkleProofs"] = async (tree: Address, leaves: readonly Uint8Array[], ...rest: unknown[]) => {
        const real = new Set(leaves.map(hex));
        const decoys = decoyLeaves.filter((leaf) => !real.has(hex(leaf))).slice(0, DECOYS);
        const batch = [...leaves, ...decoys].sort(() => Math.random() - 0.5);
        try {
          const response = await original.call(decoyConn.client, tree, batch, ...rest);
          batches.push({ requested: batch.length, returned: response.proofs.length });
          return { ...response, proofs: leaves.map((leaf) => proofFor(response.proofs, leaf)) };
        } catch (error) {
          batches.push({ requested: batch.length, returned: 0, error: sanitize(String(error)).slice(0, 200) });
          throw error;
        }
      };
      const aliceDecoy = await open("alice", decoyConn);
      const erin = await live("erin");
      const erinRequest = await erin.issueVaultRequest();
      let decoySpend = "not built";
      let decoyEvidence: Evidence | undefined;
      try {
        const aliceUtxo = (await aliceDecoy.vaultUtxos()).filter((utxo) => !utxo.spent && utxo.amount >= 100n * MILLI).sort((a, b) => (a.amount > b.amount ? -1 : 1))[0]!;
        const c = await watch("transfer, client-fetched proofs, 16-leaf Merkle requests (Alice pays Erin 0.1)", aliceDecoy, decoyLog, decoyConn, () => aliceDecoy.prepareVaultTransfer(erinRequest.request, 100n * MILLI, { inputs: [aliceUtxo] }), aliceUtxo);
        decoyEvidence = await record("6", "transfer", "alice-pays-erin-0.1-with-16-leaf-merkle-requests", { signature: c.sent.signature, built: c.prepared.built }, [aliceUtxo], "alice");
        decoySpend = `landed (\`${c.sent.signature.slice(0, 8)}…\`)`;
      } catch (error) {
        decoySpend = `failed: ${sanitize(String(error)).slice(0, 200)}`;
      }
      // Later tests open fresh wallets for these actors: the instances above used indices the earlier ones never saw.
      for (const actor of ["alice", "bob", "carol"] as const) delete run.live[actor];
      const proverIndexer = (await readFile(join(ROOT, ".localnet", "logs", "dev-start.out"), "utf8").catch(() => "")).split("\n").find((line) => line.startsWith("Prover indexer:")) ?? "unknown";
      await writeFile(join(EVIDENCE_DIR, "spend-visibility.json"), `${JSON.stringify({ spends, proverIndexer, decoys: { batches, spend: decoySpend } }, null, 2)}\n`);
      const describe = (spend: (typeof spends)[number]) => {
        const groups = new Map<string, { endpoint: string; method: string; identifies: string; count: number; min: number; max: number }>();
        for (const request of spend.requests) {
          const identifies = request.identifies.join(", ") || "—";
          const key = `${request.endpoint} ${request.method} ${identifies}`;
          const group = groups.get(key) ?? { endpoint: request.endpoint, method: request.method, identifies, count: 0, min: request.bytes, max: request.bytes };
          group.count++;
          group.min = Math.min(group.min, request.bytes);
          group.max = Math.max(group.max, request.bytes);
          groups.set(key, group);
        }
        return [...groups.values()].map(
          (group) => `| ${spend.label} | ${group.endpoint} | \`${group.method}\` | ${group.count} | ${group.identifies} | ${group.min === group.max ? group.min : `${group.min}–${group.max}`} |`,
        );
      };
      run.report.section(
        "Test 6: spend-time visibility",
        [
          "Every request the wallet made while building the spend (from its vault scan to the signed-ready instruction), with what in it identifies the coin being spent. The prover is the local one; the indexer is Photon. " +
            `By default the SDK lets the prover fetch the proof data (\`${proverIndexer}\`): the wallet sends the coin's UTXO hash and nullifier to the prover's \`/indexed\` endpoint, and the prover asks the indexer for the coin's Merkle proof and its nullifier's non-inclusion proof. The third spend fetches them in the client, so those indexer requests appear in the log.`,
          "",
          "Each wallet here is a new instance, so before it hands out a change index it recovers (the vault-tag query and the chain-wide read of the tree), which is most of the requests; requests of the same kind are grouped.",
          "",
          "| Spend | Endpoint | Request | Count | Identifies the coin | Body bytes |",
          "|-------|----------|---------|-------|---------------------|------------|",
          ...spends.flatMap(describe),
          "",
          `Decoys: every Merkle-proof request of the third spend was widened to its real leaf plus ${DECOYS} other vault UTXOs, shuffled. Batches: ${batches.map((batch) => `${batch.requested} leaves requested, ${batch.returned} proofs returned${batch.error ? ` (error: ${batch.error})` : ""}`).join("; ") || "none"}. The spend: ${decoySpend}. The non-inclusion request still names the one real nullifier.`,
        ].join("\n"),
      );
      const refs = [ref(transferEvidence), ref(releaseEvidence), ...(decoyEvidence ? [ref(decoyEvidence)] : [])];
      const summary = (spend: (typeof spends)[number]) => {
        const telling = spend.requests.filter((request) => request.identifies.length > 0);
        return `${spend.label}: ${spend.requests.length} requests, ${telling.length} identify the coin (${telling.map((request) => `${request.endpoint} ${request.method}: ${request.identifies.join("+")}`).join("; ")})`;
      };
      return {
        actual: `${spends.map(summary).join(". ")}. Decoy Merkle requests: ${batches.map((batch) => `${batch.requested} leaves → ${batch.returned} proofs${batch.error ? " (refused)" : ""}`).join(", ") || "none"}; the spend ${decoySpend}.`,
        signatures: refs,
        leakage: "To the indexer, at spend time: which leaf is being spent (Merkle request by UTXO hash) and its nullifier (non-inclusion request), before the transaction lands, plus timing and the client's address. To the local prover: the whole witness.",
      };
    });
  });

  it("3 · byte correlation between a spend and the transaction that created its input", { timeout: 2_400_000 }, async () => {
    await run.report.run("3", async () => {
      // More traffic, so each kind of vault transaction is a real share of the total.
      const actors: Actor[] = ["alice", "bob", "carol", "dave", "erin"];
      for (const actor of ["dave", "erin"] as const) {
        await fund(actor, 3n * SOL);
        const wallet = await live(actor);
        const self = await wallet.issueVaultRequest();
        await record("3", "deposit", `${actor}-deposits-1-sol-to-own-vault-request`, await wallet.vaultDeposit(self.request, SOL));
      }
      for (let round = 0; round < TRAFFIC_ROUNDS; round++) {
        const payerName = actors[round % actors.length]!;
        const payer = await live(payerName);
        const payee = await live(actors[(round + 2) % actors.length]!);
        const holdings = (await payer.vaultUtxos()).filter((utxo) => !utxo.spent && utxo.amount >= 30n * MILLI).sort((a, b) => (a.amount > b.amount ? -1 : 1));
        if (holdings.length === 0) continue;
        if (round % 4 === 3) {
          const sent = await payer.vaultRelease(holdings[0]!, { amount: 10n * MILLI });
          await record("3", "release", `traffic-release-${round}`, sent, [holdings[0]!], payerName);
          continue;
        }
        const request = await payee.issueVaultRequest();
        const sent = await payer.vaultTransfer(request.request, 20n * MILLI, { inputs: [holdings[0]!] });
        await record("3", "transfer", `traffic-transfer-${round}`, sent, sent.inputs, payerName);
      }
      // One two-input transfer, whose inputs come from deposits and one-input transfers.
      const merger = await live("dave");
      const pair = (await merger.vaultUtxos()).filter((utxo) => !utxo.spent && utxo.amount > 0n).sort((a, b) => (a.amount > b.amount ? -1 : 1)).slice(0, 2);
      if (pair.length === 2) {
        const total = pair[0]!.amount + pair[1]!.amount;
        const request = await (await live("bob")).issueVaultRequest();
        const sent = await merger.vaultTransfer(request.request, total - 5n * MILLI, { inputs: pair });
        await record("3", "transfer", "traffic-two-input-transfer", sent, sent.inputs, "dave");
      }

      const population = run.ops.filter((op) => op.evidence.err === null);
      const bySignature = new Map(population.map((op) => [op.evidence.signature as string, op]));
      const base: CorrelationTx[] = population.map((op) => ({
        signature: op.evidence.signature,
        label: op.evidence.label,
        kind: op.kind,
        bytes: rawBytes(op.evidence),
        masked: maskOf(op.evidence, rawBytes(op.evidence)),
        creators: [...new Set(op.inputs.map((input) => input.signature as string))].filter((signature) => bySignature.has(signature)),
      }));
      const spends = base.filter((tx) => tx.kind !== "deposit");
      expect(spends.every((tx) => tx.creators.length === new Set(bySignature.get(tx.signature)!.inputs.map((input) => input.signature)).size), "every creator is in the population").toBe(true);
      const real = correlate(base);

      // Control for gate 1: the input's one-time viewing key, which its creator shows in the clear,
      // planted into a copy of one spend's bytes.
      const subject = population.find((op) => op.kind !== "deposit" && op.actor !== undefined && op.inputs.length === 1 && bySignature.has(op.inputs[0]!.signature))!;
      const input = subject.inputs[0]!;
      const viewingKey = input.onetimeKey;
      expect(windows(bySignature.get(input.signature)!.evidence).has(hex(viewingKey.subarray(0, WINDOW))), "the creator carries the input's one-time key").toBe(true);
      const control1: Correlation = correlate(
        base.map((tx) => {
          if (tx.signature !== subject.evidence.signature) return tx;
          const bytes = new Uint8Array(tx.bytes);
          bytes.set(viewingKey, Math.floor(bytes.length / 2));
          return { ...tx, bytes };
        }),
      );
      const control1Hits = control1.gate1.hits.filter((hit) => hit.spend === subject.evidence.signature).length;

      // Control for gate 2: for every third spend, the last 2 bytes of an output commitment, which sit
      // right before the fixed owner tag (the vault PDA), copied from the creator's first vault output.
      const pda = base58.decode(run.vaultTag);
      const tailsOf = (op: Op): number[] => {
        const bytes = rawBytes(op.evidence);
        const tails: number[] = [];
        for (const output of op.evidence.shielded.flatMap((event) => event.outputs)) {
          if (output.ownerTag !== run.vaultTag) continue;
          const hash = Buffer.from(output.hash, "hex");
          const at = Buffer.from(bytes).indexOf(hash);
          if (at >= 0 && bytes[at + 32] === 0 && Buffer.from(bytes.subarray(at + 33, at + 65)).equals(Buffer.from(pda))) tails.push(at + 30);
        }
        return tails;
      };
      // A plant must not overwrite a tail another plant copies from: a spend whose creator is
      // also planted would then match nothing in the control copy. So each goes into the first
      // of the spend's own vault-output tails that no plant reads.
      const plans = spends
        .filter((tx, position) => position % 3 === 0 && tx.creators.length > 0)
        .map((tx) => ({ tx, creator: bySignature.get(tx.creators[0]!)!, theirs: tailsOf(bySignature.get(tx.creators[0]!)!)[0] }));
      const sources = new Set(plans.filter((plan) => plan.theirs !== undefined).map((plan) => `${plan.creator.evidence.signature}:${plan.theirs}`));
      const targets = new Map<string, { at: number; bytes: Uint8Array }>();
      for (const { tx, creator, theirs } of plans) {
        if (theirs === undefined) continue;
        const mine = tailsOf(bySignature.get(tx.signature)!).find((at) => !sources.has(`${tx.signature}:${at}`));
        if (mine !== undefined) targets.set(tx.signature, { at: mine, bytes: rawBytes(creator.evidence).subarray(theirs, theirs + 2) });
      }
      const planted: string[] = [];
      const control2 = correlate(
        base.map((tx) => {
          const target = targets.get(tx.signature);
          if (!target) return tx;
          const bytes = new Uint8Array(tx.bytes);
          bytes.set(target.bytes, target.at);
          planted.push(tx.label);
          return { ...tx, bytes };
        }),
      );

      const summary = (result: Correlation) => ({
        gate1: result.gate1.hits.length,
        k: result.gate2.k,
        n: result.gate2.n,
        p0: result.gate2.p0,
        probability: result.gate2.probability,
        originalLinks: result.original.links,
      });
      await writeFile(
        join(EVIDENCE_DIR, "byte-correlation.json"),
        `${JSON.stringify(
          {
            window: WINDOW,
            rare: `fewer than ${RARE * 100}% of vault transactions`,
            gate1MinVaryingBytes: MIN_VARYING,
            gate2Alpha: ALPHA,
            population: base.length,
            threshold: real.threshold,
            real: { ...summary(real), gate1Hits: real.gate1.hits, originalPairs: real.original.pairs, perSpend: real.gate2.perSpend },
            control1: { spend: subject.evidence.signature, creator: input.signature, ...summary(control1), hitsOnSubject: control1Hits },
            control2: { attempted: plans.length, planted, ...summary(control2) },
          },
          (_, value) => (typeof value === "bigint" ? value.toString() : value),
          2,
        )}\n`,
      );
      const kinds = (kind: OpKind) => base.filter((tx) => tx.kind === kind).length;
      const row = (name: string, result: Correlation) =>
        `| ${name} | ${result.gate1.hits.length} | ${result.gate2.k} | ${result.gate2.n} | ${result.gate2.p0.toFixed(4)} | ${result.gate2.probability.toExponential(2)} | ${result.original.links} |`;
      run.report.section(
        "Test 3: byte correlation",
        [
          `Population: the ${base.length} successful vault transactions of this suite (${kinds("deposit")} deposits, ${kinds("transfer")} transfers, ${kinds("release")} releases). ` +
            `Windows are every ${WINDOW}-byte run of a raw transaction that touches neither the blockhash nor a signature; a window is rare when it occurs in fewer than ${RARE * 100}% of the population (under ${real.threshold.toFixed(1)} transactions). ` +
            `Each of the ${spends.length} spends is paired with the transaction that created each input (ground truth from the wallets).`,
          "",
          `- Gate 1 (hard): a rare window shared by a spend and its creator counts only if at least ${MIN_VARYING} of its ${WINDOW} bytes vary across vault transactions. A byte is fixed structure when it lies inside a window that ${RARE * 100}% or more of vault transactions contain. Zero may be found.`,
          `- Gate 2 (statistical): k of the n (spend, creator) pairs share at least one rare window under the original definition. p0 is, per spend, the share of unrelated vault transactions of its creator's instruction type (not a creator of its inputs, not a spender of its outputs) that it shares a rare window with, averaged over spends. Fails if P(X ≥ k | n, p0) < ${ALPHA}.`,
          "",
          "| Data | Gate 1 windows | k | n | p0 | P(X ≥ k) | Rare shared windows, original definition |",
          "|------|----------------|---|---|----|----------|-------------------------------------------|",
          row("real", real),
          row(`control 1: input's one-time key planted into a copy of \`${subject.evidence.signature.slice(0, 8)}…\``, control1),
          row(`control 2: a 2-byte commitment tail matched to the creator in ${planted.length} spends (every third)`, control2),
          "",
          real.original.pairs.length > 0
            ? `Rare windows a spend shares with its creator under the original definition (each is fixed structure plus at most ${MIN_VARYING - 1} varying bytes, so gate 1 does not count it): ${real.original.pairs.map((pair) => `${pair.label}: ${pair.windows.map((window) => `\`${window.window}\` (${window.varying} varying)`).join(", ")}`).join("; ")}.`
            : "No spend shares a rare window with its creator, even under the original definition.",
        ].join("\n"),
      );
      expect(control1Hits, "gate 1 reports the planted one-time key").toBeGreaterThan(0);
      expect(planted.length).toBeGreaterThan(0);
      expect(control2.gate2.probability, "gate 2 catches the planted 2-byte matches").toBeLessThan(ALPHA);
      if (real.gate1.hits.length > 0) {
        throw new Blocked(`STOP: gate 1 found ${real.gate1.hits.length} linking windows: ${real.gate1.hits.map((hit) => `${hit.label} at byte ${hit.offset}: ${hit.window} (${hit.varying} varying)`).join("; ")}`);
      }
      if (real.gate2.probability < ALPHA) {
        throw new Blocked(
          `STOP: gate 2: k=${real.gate2.k} of n=${real.gate2.n} pairs share a rare window, P=${real.gate2.probability.toExponential(2)} < ${ALPHA} at p0=${real.gate2.p0.toFixed(4)}; windows: ${real.original.pairs.map((pair) => `${pair.label}: ${pair.windows.map((window) => window.window).join(", ")}`).join("; ")}`,
        );
      }
      return {
        actual:
          `${spends.length} spends, ${real.gate2.n} (spend, creator) pairs, ${base.length} vault transactions. Gate 1: ${real.gate1.hits.length} windows. ` +
          `Gate 2: k=${real.gate2.k}, n=${real.gate2.n}, p0=${real.gate2.p0.toFixed(4)}, P(X ≥ k)=${real.gate2.probability.toExponential(2)} (fails below ${ALPHA}). ` +
          `Original definition: ${real.original.links} rare shared windows in ${real.gate2.k} pairs. Controls: the planted one-time key gives ${control1Hits} gate-1 windows; ` +
          `the planted 2-byte matches (${planted.length} spends) give k=${control2.gate2.k}, P=${control2.gate2.probability.toExponential(2)}: gate 2 fails, as it must.`,
        signatures: population.filter((op) => op.kind !== "deposit").slice(0, 2).map((op) => ref(op.evidence)),
        leakage: "No byte sequence of a spend points at the transaction that created what it spends beyond chance: spends share rare windows with their creators no more often than with unrelated transactions of the same type.",
      };
    });
  });

  it("4 · sync privacy", { timeout: 1_200_000 }, async () => {
    await run.report.run("4", async () => {
      const bobLogged = await logged();
      const bob = await open("bob", bobLogged.conn);
      const recovery = await bob.recover();
      const utxos = await bob.vaultUtxos();
      const balance = await bob.vaultBalance();
      const found = await bob.findVaultUtxos(utxos.slice(0, 2).map((utxo) => utxo.index));
      const requests = bobLogged.log.map((request) => ({ request, parsed: parse(request, bobLogged.conn.endpoints) }));

      // The chain-wide listing: every successful transaction of the pool's tree.
      const listing = new Set<string>();
      let before: Signature | undefined;
      for (;;) {
        const page = await run.conn.client.solanaRpc.getSignaturesForAddress(run.conn.client.tree, { limit: 1000, ...(before ? { before } : {}) }).send();
        for (const entry of page) if (entry.err === null) listing.add(entry.signature);
        if (page.length < 1000) break;
        before = page.at(-1)!.signature;
      }
      const vaultTagForms = encodings(base58.decode(run.vaultTag));
      const chainWideMethods = new Set(["getSlot", "getLatestBlockhash", "getHealth", "getVersion", "getEpochInfo", "getBlockHeight"]);
      const classify = ({ parsed }: (typeof requests)[number]): string => {
        const values = strings(parsed.params);
        if (parsed.method === "getShieldedTransactionsByTags") {
          // The tags are the query; a pagination token is the server's, from the previous page of the same query.
          const tags = strings(findKey(parsed.params, "tags"));
          return tags.length > 0 && tags.every((tag) => vaultTagForms.includes(tag)) ? "vault-tag query" : "other";
        }
        if (parsed.method === "getSignaturesForAddress") return values[0] === run.conn.client.tree ? "chain-wide read" : "other";
        if (parsed.method === "getShieldedTransactionsBySignature") return values.some((value) => listing.has(value)) ? "chain-wide read" : "other";
        if (isRegistryRead(parsed.method, parsed.params)) return "chain-wide read";
        if (chainWideMethods.has(parsed.method)) return "chain-wide read";
        return "other";
      };
      const kinds = requests.map((entry) => ({ ...entry, kind: classify(entry) }));
      const bySignature = new Set(kinds.filter((entry) => entry.parsed.method === "getShieldedTransactionsBySignature").flatMap((entry) => strings(entry.parsed.params).filter((value) => listing.has(value))));
      const missing = [...listing].filter((signature) => !bySignature.has(signature));

      // Values that belong to Bob: keys of every index up to the gap, and his coins.
      const keys = await B2Keys.fromMnemonic(run.m.bob);
      const needles: { name: string; forms: string[] }[] = [];
      try {
        const highest = Math.max(0, ...recovery.usedIndices) + 20;
        for (let index = 0; index <= highest; index++) {
          const keypair = index === 0 ? keys.mainKeypair() : keys.receiveKeypair(index);
          needles.push({ name: `address i=${index}`, forms: [keys.solanaAddress(index), ...encodings(new Uint8Array(addressEncoder.encode(keys.solanaAddress(index))))] });
          needles.push({ name: `viewing key i=${index}`, forms: encodings(keypair.viewingPublicKey().toBytes()) });
          needles.push({ name: `nullifier key i=${index}`, forms: encodings(keypair.nullifierPublicKey()) });
          needles.push({ name: `owner hash i=${index}`, forms: encodings(keypair.ownerHash()) });
        }
      } finally {
        keys.destroy();
      }
      for (const utxo of recovery.vault) {
        needles.push({ name: `vault UTXO hash (i=${utxo.index})`, forms: encodings(utxo.utxoHash) });
        needles.push({ name: `vault nullifier (i=${utxo.index})`, forms: encodings(utxo.nullifier) });
      }
      for (const note of recovery.oneTimeNotes) {
        needles.push({ name: `one-time UTXO hash (i=${note.index})`, forms: encodings(note.utxoHash) });
        needles.push({ name: `one-time nullifier (i=${note.index})`, forms: encodings(note.nullifier) });
      }
      const leaks = kinds.flatMap(({ request, parsed }) =>
        needles.filter((needle) => needle.forms.some((form) => request.body.includes(form))).map((needle) => `${parsed.method}: ${needle.name}`),
      );
      const leafParams = kinds.filter(({ request }) => /"leaf/i.test(request.body)).map(({ parsed }) => parsed.method);
      const other = kinds.filter((entry) => entry.kind === "other");
      const tally = new Map<string, number>();
      for (const entry of kinds) tally.set(`${entry.kind}: ${entry.parsed.endpoint} ${entry.parsed.method}`, (tally.get(`${entry.kind}: ${entry.parsed.endpoint} ${entry.parsed.method}`) ?? 0) + 1);
      await writeFile(
        join(EVIDENCE_DIR, "sync-privacy.json"),
        `${JSON.stringify({ requests: kinds.map((entry) => ({ endpoint: entry.parsed.endpoint, method: entry.parsed.method, kind: entry.kind, bytes: entry.parsed.bodyBytes })), tally: Object.fromEntries(tally), listing: listing.size, missingFromChainRead: missing, needles: needles.length, leaks, leafParams }, null, 2)}\n`,
      );
      run.report.section(
        "Test 4: sync privacy",
        [
          `A fresh Bob client on its own connection ran \`recover()\`, \`vaultUtxos()\`, \`vaultBalance()\` and \`findVaultUtxos()\`; every request it made is below. ${needles.length} values belonging to Bob (address, viewing key, nullifier key and owner hash of i=0..${Math.max(0, ...recovery.usedIndices) + 20}, and the hash and nullifier of each of his ${recovery.vault.length} vault UTXOs and ${recovery.oneTimeNotes.length} one-time notes) were searched for in every request body, in hex, base58, base64, byte-array and decimal form.`,
          "",
          "| Kind | Endpoint and request | Count |",
          "|------|----------------------|-------|",
          ...[...tally.entries()].sort().map(([key, count]) => `| ${key.split(": ")[0]} | \`${key.split(": ")[1]}\` | ${count} |`),
          "",
          `The chain-wide read fetched every one of the ${listing.size} successful transactions of the pool's tree (${missing.length} missing), so which ones the wallet fetched says nothing about the wallet. Values of Bob's found in requests: ${leaks.length === 0 ? "none" : leaks.join("; ")}.`,
        ].join("\n"),
      );
      expect(other.map((entry) => entry.parsed.method)).toEqual([]);
      expect(missing).toEqual([]);
      expect(leaks).toEqual([]);
      expect(leafParams).toEqual([]);
      expect(balance).toBe(recovery.vaultBalance);
      expect(found.length).toBeGreaterThan(0);
      return {
        actual:
          `${requests.length} requests: ${[...tally.entries()].map(([key, count]) => `${count} × ${key}`).join(", ")}. None is another kind; none carries any of ${needles.length} values of Bob's. ` +
          `Spent status came from Bob's own nullifiers matched locally; recovered vault balance ${Number(recovery.vaultBalance) / Number(SOL)} SOL, one-time ${Number(recovery.oneTimeBalance) / Number(SOL)} SOL.`,
        signatures: [],
        leakage: "To the indexer and RPC: that a client read the vault tag and the whole tree; nothing about which coins are its own.",
      };
    });
  });

  it("7 · mainnet facts (evidence)", { timeout: 600_000 }, async () => {
    await run.report.run("7", async () => {
      const output = join(EVIDENCE_DIR, "mainnet-facts.json");
      let runError = "";
      try {
        await execFileAsync(process.execPath, [join(ROOT, "scripts", "mainnet-facts.ts"), output], { cwd: ROOT, timeout: 300_000 });
      } catch (error) {
        runError = sanitize(String(error)).slice(0, 300);
        await writeFile(output, `${JSON.stringify({ failures: [{ step: "script", error: runError }] }, null, 2)}\n`);
      }
      const facts = JSON.parse(await readFile(output, "utf8")) as {
        programAccount?: { known: boolean; exists?: boolean; executable?: boolean; owner?: string | null };
        lastSignatures?: { signatures: number; spanHours: number | null; transactionsPerHour: number | null; newest: string | null; oldest: string | null; failed: number };
        samples?: { version: string | number; sizeBytes: number; fee: number | null; signers: number; feePayerLamportChange: number | null }[];
        failures: { step: string; error: string }[];
      };
      const samples = facts.samples ?? [];
      const program = facts.programAccount;
      const activity = facts.lastSignatures;
      run.report.section(
        "Test 7: mainnet facts",
        [
          "`scripts/mainnet-facts.ts`, read-only (`getAccountInfo`, `getSignaturesForAddress`, `getTransaction`), no keys, no transaction, outside b2-core. Full output: [`mainnet-facts.json`](evidence/m4/mainnet-facts.json).",
          "",
          `- Program \`${SHIELDED_POOL}\`: ${program?.known ? `exists: ${program.exists ? "yes" : "no"}, executable: ${program.executable ? "yes" : "no"}${program.owner ? `, owner ${program.owner}` : ""}` : "unknown (request failed)"}.`,
          `- Last ${activity?.signatures ?? 0} signatures: ${activity?.oldest ?? "?"} to ${activity?.newest ?? "?"} (${activity?.spanHours ?? "?"} h), ${activity?.transactionsPerHour ?? "?"} transactions per hour, ${activity?.failed ?? 0} failed.`,
          "",
          "| Version | Size (bytes) | Fee (lamports) | Signers | Fee payer lamport change |",
          "|---------|--------------|----------------|---------|--------------------------|",
          ...samples.map((sample) => `| ${sample.version} | ${sample.sizeBytes} | ${sample.fee ?? "?"} | ${sample.signers} | ${sample.feePayerLamportChange ?? "?"} |`),
          "",
          facts.failures.length > 0 ? `Refusals and errors: ${facts.failures.map((failure) => `${failure.step}: ${failure.error}`).join("; ").replaceAll("|", "\\|")}` : "No request was refused or rate-limited.",
        ].join("\n"),
      );
      const sizes = samples.map((sample) => sample.sizeBytes);
      return {
        actual:
          (program?.known ? `Program exists: ${program.exists ? "yes" : "no"}, executable: ${program.executable ? "yes" : "no"}. ` : "Program account: request failed. ") +
          (activity && activity.signatures > 0 ? `Last ${activity.signatures} signatures span ${activity.spanHours} h, ${activity.transactionsPerHour} tx/h. ` : "No signatures read. ") +
          (samples.length > 0 ? `${samples.length} samples: size median ${median(sizes)} B, fee median ${median(samples.map((sample) => sample.fee ?? 0))} lamports, signers ${[...new Set(samples.map((sample) => sample.signers))].join("/")}. ` : "") +
          (facts.failures.length > 0 ? `${facts.failures.length} refusals/errors recorded.` : "No refusals."),
        signatures: [],
        leakage: "Mainnet RPC learns that someone read public facts about the pool program; no key or wallet value is involved.",
      };
    });
  });
});

const NOTES: readonly string[] = [
  "Labels: the claim tag is ASCII `vltclaim` and the vault secret key `vault/secret/v1`, so no circuit constant or derivation label carries a brand. The request prefix stays `b2:`. Changing the tag changed the release and transfer circuits; their verifying keys were regenerated.",
  "Vault sync and balance read one thing: the transactions tagged with the vault PDA, the same query for every wallet. Spent status is decided locally by matching the wallet's own nullifiers against the nullifiers in those transactions; nothing is asked by nullifier.",
  "Recovery of one-time notes reads the whole tree (every successful transaction, by signature), decrypts what matches the wallet's keys, and decides spent status locally. Spending still asks the indexer for the coin's Merkle proof and its nullifier's non-inclusion proof (test 6).",
  "Test 2 sends each tampered transaction with preflight off, so each refusal is a failed transaction on chain with its own signature and logs.",
];
