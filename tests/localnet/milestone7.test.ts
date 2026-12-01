import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getBase58Decoder, getBase58Encoder, type Address, type Signature } from "@solana/kit";
import { getNullifierPdaAddress } from "@heliuslabs/spr/addresses";
import { poseidon } from "@heliuslabs/spr/internal";
import {
  B2Error,
  B2Keys,
  B2Wallet,
  DEFAULT_VAULT_ARTIFACTS,
  DEFAULT_VAULT_CONFIG,
  FileTransactionCache,
  MemoryStateStore,
  MemoryTransactionCache,
  NULLIFIER_TREE_TYPE,
  SOL,
  STATE_TREE_TYPE,
  TreeMirror,
  VAULT_PROGRAM_ID,
  connect,
  endpointsFromEnv,
  proofRootsOf,
  rootsStillInHistory,
  sendPreparedVault,
  vaultAuthority,
  type AssetName,
  type B2Connection,
  type B2Endpoints,
  type FoundVaultUtxo,
  type NetworkRequest,
  type PreparedVaultTransaction,
} from "b2-core";
import { loadKey, loadTokens, type TestTokens } from "../../scripts/localnet-tokens.js";
import { countingSigner, freshMnemonics, type CountingSigner } from "../helpers/actors.js";
import { airdrop, depositToMain } from "../helpers/chain.js";
import { EvidenceRecorder, type Evidence } from "../helpers/evidence.js";
import { ROOT, RUN_EVIDENCE, runEvidenceDir } from "../helpers/paths.js";
import { programFailure, sanitize } from "../helpers/refusal.js";
import { isRegistryRead } from "../helpers/registry-read.js";
import { Blocked, Report, type SignatureRef } from "../helpers/report.js";
import { encodings } from "../helpers/request-kinds.js";

const execFileAsync = promisify(execFile);
const EVIDENCE_DIR = runEvidenceDir("7");
const SECTION_PATH = join(EVIDENCE_DIR, "report-section.md");
const TX_CACHE = join(ROOT, ".cache", "transactions");
const LAMPORTS = 1_000_000_000n;
const base58 = { encode: (bytes: Uint8Array) => getBase58Decoder().decode(bytes), decode: (text: string) => new Uint8Array(getBase58Encoder().encode(text)) };
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const json = (value: unknown) => `${JSON.stringify(value, (_, entry) => (typeof entry === "bigint" ? entry.toString() : entry instanceof Uint8Array ? hex(entry) : entry), 2)}\n`;
/** Ports of the second prover (with a logged indexer) and the two proxies this suite runs. */
const PROVER_PORT = 3011;
const PROVER_METRICS_PORT = 9911;
const INDEXER_PROXY_PORT = 8794;
const RPC_PROXY_PORT = 8895;

type Label = "SOL" | "A";

const run = {
  conn: undefined as unknown as B2Connection,
  log: [] as NetworkRequest[],
  sponsor: undefined as unknown as CountingSigner,
  funder: undefined as unknown as CountingSigner,
  recorder: undefined as unknown as EvidenceRecorder,
  report: new Report({ evidenceLink: "evidence/m7", heading: "###" }),
  wallets: [] as B2Wallet[],
  tokens: undefined as unknown as TestTokens,
  holder: undefined as unknown as Awaited<ReturnType<typeof loadKey>>,
  vaultTag: "",
  deviations: [] as string[],
  notMeasured: [] as string[],
  cleanups: [] as (() => Promise<void> | void)[],
  /** Test 3's wallet and spends, read by tests 4 and 8. */
  spends: [] as Spend[],
  spender: undefined as { mnemonic: string; balances: { asset: AssetName; amount: bigint }[] } | undefined,
  proverLog: [] as { method: string; body: string; at: number }[],
  costs: {} as Record<string, unknown>,
};

interface Spend {
  readonly label: string;
  readonly kind: "transfer, 1 input" | "transfer, 2 inputs" | "release";
  readonly asset: Label;
  readonly inputs: readonly FoundVaultUtxo[];
  readonly requests: readonly NetworkRequest[];
  readonly proverRequests: readonly { method: string; body: string }[];
  readonly signature: string;
  readonly evidence: Evidence;
  readonly ms: number;
}

function assetOf(label: Label): AssetName {
  return label === "SOL" ? SOL : run.tokens.mintA.address;
}

async function logged(endpoints: Partial<B2Endpoints> = {}, options: Readonly<{ indexerProofs?: boolean }> = {}): Promise<{ conn: B2Connection; log: NetworkRequest[] }> {
  const log: NetworkRequest[] = [];
  const conn = await connect({ endpoints: { ...endpointsFromEnv(), ...endpoints }, onRequest: (entry) => log.push(entry), ...(options.indexerProofs ? { indexerProofs: true } : {}) });
  return { conn, log };
}

async function open(mnemonic: string, options: Readonly<{ conn?: B2Connection; cache?: string }> = {}): Promise<B2Wallet> {
  const wallet = await B2Wallet.open({
    mnemonic,
    connection: options.conn ?? run.conn,
    sponsor: run.sponsor.signer,
    store: new MemoryStateStore(),
    vault: DEFAULT_VAULT_CONFIG,
    transactionCache: new FileTransactionCache(options.cache ?? TX_CACHE),
  });
  run.wallets.push(wallet);
  return wallet;
}

async function capture(signature: string, test: string, label: string): Promise<Evidence> {
  return run.recorder.capture(signature as Signature, test, label);
}

function ref(entry: Evidence): SignatureRef {
  return { label: entry.label, signature: entry.signature, file: entry.file };
}

function methodOf(request: NetworkRequest): { method: string; params: unknown } {
  try {
    const body = JSON.parse(request.body) as { method?: string; params?: unknown };
    return { method: body.method ?? new URL(request.url).pathname, params: body.params };
  } catch {
    return { method: new URL(request.url).pathname, params: undefined };
  }
}

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value !== null && typeof value === "object") return Object.values(value).flatMap(strings);
  return [];
}

function findKey(value: unknown, key: string): unknown {
  if (Array.isArray(value)) return value.map((entry) => findKey(entry, key)).find((found) => found !== undefined);
  if (value !== null && typeof value === "object") {
    if (key in value) return (value as Record<string, unknown>)[key];
    return Object.values(value).map((entry) => findKey(entry, key)).find((found) => found !== undefined);
  }
  return undefined;
}

/** Every signature that touched the tree account, from the public listing. */
async function treeListing(conn: B2Connection): Promise<Set<string>> {
  const listing = new Set<string>();
  let before: Signature | undefined;
  for (;;) {
    const page = await conn.client.solanaRpc.getSignaturesForAddress(conn.client.tree, { limit: 1000, ...(before ? { before } : {}) }).send();
    for (const entry of page) listing.add(entry.signature);
    if (page.length < 1000) break;
    before = page.at(-1)!.signature;
  }
  return listing;
}

type Kind = "chain-wide read" | "blockhash or fee" | "submission" | "confirmation" | "local prover" | "other";

/**
 * Decision 4's classes. A chain-wide read names nothing of the wallet's: the
 * tree account's listing, the tree account, a listed transaction, the vault
 * tag, the whole registry, or a request about no account. Submission and
 * confirmation carry the finished transaction or its signature; the local
 * prover (loopback only) takes the witness.
 */
function classify(request: NetworkRequest, context: Readonly<{ conn: B2Connection; listing: ReadonlySet<string>; own: ReadonlySet<string>; vaultTagForms: readonly string[] }>): Kind {
  const prover = context.conn.endpoints.proverUrl;
  if (request.url.startsWith(prover)) return /^https?:\/\/(127\.0\.0\.1|\[::1\])(:\d+)?/.test(prover) ? "local prover" : "other";
  const { method, params } = methodOf(request);
  const first = Array.isArray(params) ? params[0] : undefined;
  const values = strings(params);
  if (["sendTransaction", "simulateTransaction"].includes(method)) return "submission";
  if (method === "getSignatureStatuses") return Array.isArray(first) && first.every((signature) => context.own.has(signature as string)) ? "confirmation" : "other";
  if (["getLatestBlockhash", "getFeeForMessage", "getRecentPrioritizationFees"].includes(method)) return "blockhash or fee";
  if (method === "getTransaction" || method === "getShieldedTransactionsBySignature") {
    if (values.some((value) => context.own.has(value))) return "confirmation";
    return values.some((value) => context.listing.has(value)) ? "chain-wide read" : "other";
  }
  if (method === "getSignaturesForAddress" || method === "getAccountInfo") return first === context.conn.client.tree ? "chain-wide read" : "other";
  if (method === "getShieldedTransactionsByTags") {
    const tags = strings(findKey(params, "tags"));
    return tags.length > 0 && tags.every((tag) => context.vaultTagForms.includes(tag)) ? "chain-wide read" : "other";
  }
  if (isRegistryRead(method, params)) return "chain-wide read";
  if (["getSlot", "getHealth", "getVersion", "getEpochInfo", "getBlockHeight"].includes(method)) return "chain-wide read";
  return "other";
}

interface Needle {
  readonly name: string;
  readonly forms: readonly string[];
}

/** The values of a coin a request must not name: commitment, leaf index, nullifier and its PDA, R and one-time key. */
async function coinNeedles(conn: B2Connection, utxo: FoundVaultUtxo): Promise<Needle[]> {
  const pda = await getNullifierPdaAddress(conn.client.tree, utxo.nullifier);
  return [
    { name: "leaf (UTXO hash)", forms: encodings(utxo.utxoHash) },
    { name: "nullifier", forms: encodings(utxo.nullifier) },
    { name: "nullifier PDA", forms: [pda, ...encodings(base58.decode(pda))] },
    { name: "R", forms: encodings(utxo.r) },
    { name: "one-time key", forms: encodings(utxo.onetimeKey) },
    { name: `leaf index ${utxo.leafIndex}`, forms: [`"leafIndex":${utxo.leafIndex}`, `"leafIndex":"${utxo.leafIndex}"`, `"leaf_index":${utxo.leafIndex}`, `"statePathIndex":"0x${utxo.leafIndex.toString(16)}"`, `"leafIndices":[${utxo.leafIndex}]`] },
  ];
}

async function walletNeedles(wallet: B2Wallet): Promise<Needle[]> {
  const key = await wallet.addressKey();
  return [
    { name: "address viewing key", forms: [...encodings(key.viewingPublicKey), ...encodings(key.viewingPublicKey.subarray(1))] },
    { name: "address", forms: [await wallet.address()] },
  ];
}

function found(requests: readonly NetworkRequest[], needles: readonly Needle[]): { method: string; needle: string }[] {
  return requests.flatMap((request) => needles.filter((needle) => needle.forms.some((form) => request.body.includes(form))).map((needle) => ({ method: methodOf(request).method, needle: needle.name })));
}

/** An HTTP proxy that records each JSON-RPC request and may rewrite a response. */
async function proxy(port: number, target: string, onRequest: (method: string, body: string) => void, rewrite?: (method: string, body: string, response: string) => string): Promise<Server> {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", async () => {
      const body = Buffer.concat(chunks).toString("utf8");
      let method = request.url ?? "/";
      try {
        method = (JSON.parse(body) as { method?: string }).method ?? method;
      } catch {
        // not JSON-RPC
      }
      onRequest(method, body);
      try {
        const upstream = await fetch(`${target}${request.url ?? "/"}`, { method: request.method ?? "POST", headers: { "content-type": request.headers["content-type"] ?? "application/json" }, ...(request.method === "GET" ? {} : { body }) });
        let text = await upstream.text();
        if (rewrite) text = rewrite(method, body, text);
        response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
        response.end(text);
      } catch (error) {
        response.writeHead(502);
        response.end(String(error));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return server;
}

async function proverBin(): Promise<string> {
  const env = await readFile(join(ROOT, ".localnet", "artifacts.env"), "utf8");
  return env.split("\n").find((line) => line.startsWith("PROVER_BIN="))!.slice("PROVER_BIN=".length);
}

async function waitFor(url: string): Promise<void> {
  for (let attempt = 0; attempt < 120; attempt++) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`${url} did not come up`);
}

/** Recomputes a root from a leaf and its sibling path (bottom-up), with the pool's Poseidon. */
function rootFrom(leaf: Uint8Array, index: bigint, path: readonly Uint8Array[]): string {
  let node = leaf;
  let position = index;
  for (const sibling of path) {
    node = position % 2n === 0n ? poseidon([node, sibling]) : poseidon([sibling, node]);
    position /= 2n;
  }
  return hex(node);
}

function u256(bytes: Uint8Array): bigint {
  return BigInt(`0x${hex(bytes) || "0"}`);
}

function randomField(): Uint8Array {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  bytes[0] = bytes[0]! & 0x1f;
  return bytes;
}

async function dirSize(dir: string): Promise<number> {
  let total = 0;
  for (const name of await readdir(dir).catch(() => [] as string[])) total += (await stat(join(dir, name))).size;
  return total;
}

describe("b2-core milestone 7 on localnet: spend without telling the indexer", () => {
  beforeAll(async () => {
    await rm(EVIDENCE_DIR, { recursive: true, force: true });
    const logged0 = await logged();
    run.conn = logged0.conn;
    run.log = logged0.log;
    run.sponsor = await countingSigner();
    run.funder = await countingSigner();
    run.recorder = new EvidenceRecorder(run.conn, EVIDENCE_DIR);
    await run.recorder.reset();
    run.tokens = await loadTokens();
    run.holder = await loadKey("holder");
    run.vaultTag = (await vaultAuthority(VAULT_PROGRAM_ID)).pda;
    await capture((await airdrop(run.conn, run.sponsor.address, 400n * LAMPORTS)).signature, "0", "airdrop-sponsor");
    await capture((await airdrop(run.conn, run.funder.address, 300n * LAMPORTS)).signature, "0", "airdrop-funder");
    await capture((await airdrop(run.conn, run.holder.address, 20n * LAMPORTS)).signature, "0", "airdrop-holder");
    run.recorder.annotate(run.sponsor.address, "sponsor");
    run.recorder.annotate(run.funder.address, "SOL funder (public)");
    run.recorder.annotate(run.holder.address, "token holder (public)");
    run.recorder.annotate(VAULT_PROGRAM_ID, "vault program");
    run.recorder.annotate(run.vaultTag, "vault PDA");
    run.recorder.annotate(run.conn.client.tree, "pool tree account");
    run.recorder.annotate(run.tokens.mintA.address, "mint A");

    const report = run.report;
    report.plan("1", "Regression", "Every milestone 1 to 6 test passes in this run with local proofs.");
    report.plan("2", "Mirror correctness", "With at least 200 transactions on the tree (vault and non-vault; no nullifier batch update is possible on this localnet), both mirror roots equal the tree account's; for 50 random leaves and 50 random values, the local inclusion and non-inclusion proofs recompute to those roots and equal the indexer's answers field by field.");
    report.plan("3", "Spends land", "With local proofs: a one-input transfer, a two-input transfer and a release, each for SOL and for mint A, all land (6 transactions).");
    report.plan("4", "Spend-time requests", "Every request of test 3's spends (send call to confirmation, and every outbound request of the prover process) is a chain-wide read, a blockhash or fee read, submission, confirmation or the local prover; no other request names a leaf, UTXO hash, leaf index, nullifier, nullifier PDA, viewing key, R, one-time key or address of the wallet; 0 calls to getMerkleProofs or getNonInclusionProofs by the wallet or the prover. Control: with the old path the same logger reports the leaf and the nullifier, and the prover's own indexer calls.");
    report.plan("5", "Bad data", "(a) One leaf changed in the cache: the wallet detects it, rebuilds, and the spend lands. (b) A proxy alters one transaction's body: the wallet ends in MIRROR_MISMATCH and sends nothing. Also: a prover at 192.0.2.1 fails with PROVER_NOT_LOCAL before anything is sent.");
    report.plan("6", "Freshness", "(a) With the mirror 50 transactions behind, the spend syncs first and uses the newest history entry at build time. (b) A built transaction whose root is pushed out of the history by proofless deposits: the first submission is included and fails, the wallet proves again and the second lands.");
    report.plan("7a", "Double spend, nullifier queued", "A second spend of a coin whose nullifier is queued, built before the first landed, is included and fails on chain; a fresh attempt by the wallet is refused with ALREADY_SPENT and sends nothing.");
    report.plan("7b", "Double spend after a batch update", "After the batch update processed the nullifier: ALREADY_SPENT from the wallet and a hand-built attempt included and failed on chain.");
    report.plan("8", "Recovery", "A fresh wallet from the seed builds the mirror and scans in one sync, ends with the right balance per asset, and every request is a chain-wide read naming no wallet value.");
    report.plan("9", "Costs (evidence)", "Time, request count and disk size to build the mirror from empty and per 100 new transactions; extra time per spend; mainnet tree accounts: leaf count, queued nullifiers, root history position.");
    report.plan("10", "Without the indexer (evidence)", "With the indexer process stopped: what of sync, scan and test 3's spends works on the validator RPC alone, and exactly which call still needs the indexer.");
    report.plan("11", "Mainnet replay (evidence)", "A read-only script builds the mirror from mainnet's tree transactions and compares both roots with the tree account's history; if rate-limited, how far it got and the last root that matched.");
  }, 300_000);

  afterAll(async () => {
    for (const cleanup of run.cleanups.reverse()) await cleanup();
    for (const wallet of run.wallets) wallet.destroy();
    await run.recorder.writeLegend();
    const rows = run.report.rows.map((row) => ({ ...row, status: row.status === "blocked" ? (/^not run/.test(row.actual) ? "not run" : "fail") : row.status }));
    const statusOf = (ids: readonly string[]) => ids.map((id) => `${id}: ${rows.find((row) => row.id === id)?.status ?? "?"}`).join(", ");
    const stop = rows.find((row) => /STOP/.test(row.actual));
    run.report.section("Deviations", run.deviations.length + run.notMeasured.length === 0 ? "none" : [...run.deviations, ...run.notMeasured.map((entry) => `Not measured: ${entry}`)].map((entry) => `- ${entry}`).join("\n"));
    const header = [
      "## Milestone 7 · spend without telling the indexer",
      "",
      `Summary: acceptance tests ${statusOf(["1", "2", "3", "4", "5", "6", "7a", "7b", "8"])}; evidence ${statusOf(["9", "10", "11"])}. ` + (stop ? `STOP condition hit in test ${stop.id}.` : "No STOP condition was hit."),
      "",
      `Generated on ${new Date().toISOString()}. Localnet only; mainnet reads in tests 9 and 11 are read-only scripts outside b2-core. ${run.log.length} requests on the main connection, ${run.log.filter((entry) => !entry.loopback).length} non-loopback. Evidence: ${run.recorder.entries.length} transaction files in [\`evidence/m7/\`](evidence/m7/) and the JSON files named in each row. Status is pass, fail or not run.`,
    ].join("\n");
    await run.report.write(SECTION_PATH, header);
    const statusById = new Map(rows.map((row) => [row.id, row.status]));
    const text = (await readFile(SECTION_PATH, "utf8"))
      .split("\n")
      .map((line) => {
        const match = /^\| (\w+) \| .*\| \*\*blocked\*\* \|/.exec(line);
        return match ? line.replace("| **blocked** |", `| **${statusById.get(match[1]!)}** |`) : line;
      })
      .join("\n");
    await writeFile(SECTION_PATH, text);
  });

  it("1 · regression: milestones 1 to 6 pass in this run", { timeout: 120_000 }, async () => {
    await run.report.run("1", async () => {
      const started = Number(process.env["B2_RUN_STARTED"] ?? Number.NaN);
      if (!Number.isFinite(started)) throw new Error("B2_RUN_STARTED is unset: run through vitest's global setup");
      const results: string[] = [];
      for (const milestone of ["1", "2", "3", "4", "5", "6"]) {
        const file = join(runEvidenceDir(milestone), "report-section.md");
        if ((await stat(file)).mtimeMs < started) throw new Error(`milestone ${milestone} did not run before milestone 7 in this run`);
        const statuses = [...(await readFile(file, "utf8")).matchAll(/^\| (\w+) \| [^|]+ \|.*\| \*\*(pass|fail|blocked|not run)\*\* \|/gm)].map((match) => ({ id: match[1]!, status: match[2]! }));
        expect(statuses.length, `milestone ${milestone} rows`).toBeGreaterThan(0);
        for (const entry of statuses) expect(entry.status, `milestone ${milestone} test ${entry.id}`).toBe("pass");
        results.push(`milestone ${milestone}: ${statuses.length}/${statuses.length} pass`);
      }
      await writeFile(join(EVIDENCE_DIR, "regression.json"), json({ results }));
      return { actual: `${results.join("; ")}; every spend in them proved from the mirror.`, signatures: [], leakage: "As recorded in milestones 1 to 6." };
    });
  });

  it("2 · mirror correctness against the chain and the indexer", { timeout: 1_200_000 }, async () => {
    await run.report.run("2", async () => {
      const { conn, log } = await logged();
      const cacheDir = await mkdtemp(join(tmpdir(), "b2-mirror-"));
      run.cleanups.push(() => rm(cacheDir, { recursive: true, force: true }));
      const mirror = new TreeMirror(conn, DEFAULT_VAULT_ARTIFACTS, new FileTransactionCache(cacheDir));
      const listing = await treeListing(run.conn);
      const leaves: { hash: Uint8Array; index: bigint }[] = [];
      for (const signature of listing) {
        const shielded = await run.conn.client.getShieldedTransactionsBySignature(signature as Signature);
        for (const { transaction } of shielded.transactions) for (const slot of transaction.outputSlots) leaves.push({ hash: new Uint8Array(slot.outputContext.hash), index: slot.outputContext.leafIndex });
      }
      const pick = [...leaves].sort(() => Math.random() - 0.5).slice(0, 50);
      const values = Array.from({ length: 50 }, randomField);
      const started = performance.now();
      const fromEmpty = await mirror.sync();
      const buildMs = performance.now() - started;
      const buildRequests = log.length;
      run.costs["buildFromEmpty"] = { ms: Math.round(buildMs), requests: buildRequests, getTransaction: log.filter((entry) => methodOf(entry).method === "getTransaction").length, cacheBytes: await dirSize(cacheDir), transactions: fromEmpty.counts.transactions };
      // The indexer's answers, in chunks of 10 (it refuses 50 leaves in one request).
      const chunks = <T,>(items: readonly T[]) => Array.from({ length: Math.ceil(items.length / 10) }, (_, at) => items.slice(at * 10, at * 10 + 10));
      const ask = async () => ({
        state: { proofs: (await Promise.all(chunks(pick.map((leaf) => leaf.hash)).map((chunk) => conn.client.getMerkleProofs(conn.client.tree, chunk as never)))).flatMap((response) => response.proofs) },
        absent: { proofs: (await Promise.all(chunks(values).map((chunk) => conn.client.getNonInclusionProofs(conn.client.tree, chunk as never)))).flatMap((response) => response.proofs) },
      });
      let state = await mirror.sync({ leaves: pick.map((leaf) => leaf.hash), values });
      let answers = await ask();
      for (let attempt = 0; attempt < 5 && hex(answers.state.proofs[0]!.root) !== hex(state.utxo.mirrorRoot); attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        state = await mirror.sync({ leaves: pick.map((leaf) => leaf.hash), values });
        answers = await ask();
      }
      const indexerState = answers.state;
      const indexerAbsent = answers.absent;
      const problems: string[] = [];
      pick.forEach((leaf, position) => {
        const local = state.inclusion[position];
        const theirs = indexerState.proofs.find((proof) => hex(proof.leaf) === hex(leaf.hash));
        if (!local) return problems.push(`leaf ${leaf.index}: not in the mirror`);
        if (rootFrom(local.leaf, local.leafIndex, local.path) !== hex(state.utxo.chainRoot)) problems.push(`leaf ${leaf.index}: path does not recompute to the on-chain root`);
        if (!theirs) return problems.push(`leaf ${leaf.index}: no indexer proof`);
        const same = local.leafIndex === theirs.leafIndex && hex(local.root) === hex(theirs.root) && local.rootIndex === theirs.rootIndex && local.rootSeq === theirs.rootSeq && local.path.every((element, at) => hex(element) === hex(theirs.path[at]!)) && theirs.merkleContext.treeType === STATE_TREE_TYPE;
        if (!same) problems.push(`leaf ${leaf.index}: differs from the indexer`);
      });
      values.forEach((value, position) => {
        const local = state.nonInclusion[position]!;
        const theirs = indexerAbsent.proofs[position]!;
        const low = u256(local.lowElement);
        const high = u256(local.highElement);
        const leafHash = poseidon([local.lowElement, local.highElement]);
        if (!(low < u256(value) && u256(value) < high)) problems.push(`value ${position}: not between its low and high elements`);
        if (rootFrom(leafHash, local.lowElementIndex, local.path) !== hex(state.nullifier.chainRoot)) problems.push(`value ${position}: path does not recompute to the on-chain nullifier root`);
        const same = hex(local.lowElement) === hex(theirs.lowElement) && hex(local.highElement) === hex(theirs.highElement) && local.lowElementIndex === theirs.lowElementIndex && local.highElementIndex === theirs.highElementIndex && hex(local.root) === hex(theirs.root) && local.rootIndex === theirs.rootIndex && local.rootSeq === theirs.rootSeq && local.path.every((element, at) => hex(element) === hex(theirs.path[at]!)) && theirs.merkleContext.treeType === NULLIFIER_TREE_TYPE;
        if (!same) problems.push(`value ${position}: differs from the indexer`);
      });
      await writeFile(join(EVIDENCE_DIR, "mirror-correctness.json"), json({ listing: listing.size, transactions: state.counts, utxo: state.utxo, nullifier: state.nullifier, leaves: pick.map((leaf) => ({ hash: hex(leaf.hash), index: leaf.index })), values: values.map(hex), problems }));
      expect(state.counts.transactions, "at least 200 transactions on the tree").toBeGreaterThanOrEqual(200);
      expect(state.status).toBe("match");
      expect(hex(state.utxo.mirrorRoot)).toBe(hex(state.utxo.chainRoot));
      expect(hex(state.nullifier.mirrorRoot)).toBe(hex(state.nullifier.chainRoot));
      expect(problems).toEqual([]);
      return {
        actual: `${state.counts.transactions} successful tree transactions (${listing.size} listed), ${state.counts.outputs} leaves, ${state.counts.nullifiers} queued nullifiers, ${state.counts.batchUpdates} batch updates. State root \`${hex(state.utxo.mirrorRoot).slice(0, 16)}…\` = on-chain (history index ${state.utxo.rootIndex}, whole 500-entry history equal); nullifier root \`${hex(state.nullifier.mirrorRoot).slice(0, 16)}…\` = on-chain (initial root, history equal). 50 random leaves and 50 random values: every local proof recomputes to the on-chain root (Poseidon in the test) and equals the indexer's answer in every field.`,
        signatures: [],
        leakage: "None: the mirror reads only the tree account and its listed transactions.",
      };
    });
  });

  it("3 · spends with local proofs land", { timeout: 1_800_000 }, async () => {
    await run.report.run("3", async () => {
      // A second prover whose indexer requests go through a logging proxy, so every outbound request of the prover is seen.
      const indexerProxy = await proxy(INDEXER_PROXY_PORT, endpointsFromEnv().indexerUrl, (method, body) => run.proverLog.push({ method, body, at: Date.now() }));
      run.cleanups.push(() => new Promise<void>((resolve) => indexerProxy.close(() => resolve())));
      const prover: ChildProcess = spawn(await proverBin(), ["start", "--keys-dir", join(process.env["HOME"]!, ".config", "zolana", "proving-keys"), "--prover-address", `127.0.0.1:${PROVER_PORT}`, "--metrics-address", `127.0.0.1:${PROVER_METRICS_PORT}`, "--indexer-url", `http://127.0.0.1:${INDEXER_PROXY_PORT}`, "--auto-download=false"], { stdio: "ignore" });
      run.cleanups.push(() => {
        prover.kill();
      });
      await waitFor(`http://127.0.0.1:${PROVER_PORT}/health`);
      const { conn, log } = await logged({ proverUrl: `http://127.0.0.1:${PROVER_PORT}` });
      const m = freshMnemonics();
      const alice = await open(m.alice, { conn });
      const bob = await open(m.bob);
      const bobAddress = await bob.address();
      const units: Record<Label, bigint> = { SOL: 10_000_000n, A: 20_000n };
      for (const label of ["SOL", "A"] as const) {
        for (let note = 0; note < 2; note++) await alice.shield({ from: label === "SOL" ? run.funder.signer : run.holder, asset: assetOf(label), amount: units[label] * 10n });
      }
      const notesOf = async (label: Label) => {
        const id = label === "SOL" ? 1n : (await alice.vaultUtxos()).find((utxo) => utxo.assetId !== 1n)?.assetId;
        return (await alice.vaultUtxos()).filter((utxo) => !utxo.spent && utxo.amount > 0n && utxo.assetId === id).sort((a, b) => (a.amount < b.amount ? -1 : 1));
      };
      const watch = async (label: string, kind: Spend["kind"], asset: Label, inputs: readonly FoundVaultUtxo[], build: () => Promise<PreparedVaultTransaction>) => {
        const from = log.length;
        const proverFrom = run.proverLog.length;
        const started = performance.now();
        const prepared = await build();
        const sent = await sendPreparedVault(conn, prepared);
        const ms = performance.now() - started;
        const evidence = await capture(sent.signature, "3", label);
        run.spends.push({ label, kind, asset, inputs, requests: log.slice(from), proverRequests: run.proverLog.slice(proverFrom), signature: sent.signature, evidence, ms });
        return evidence;
      };
      const landed: string[] = [];
      for (const label of ["SOL", "A"] as const) {
        const [first] = await notesOf(label);
        landed.push((await watch(`${label}-transfer-1-input`, "transfer, 1 input", label, [first!], () => alice.prepareVaultTransfer(bobAddress, units[label], { inputs: [first!] }))).err === null ? "landed" : "failed");
        const pair = (await notesOf(label)).slice(0, 2);
        expect(pair.length).toBe(2);
        landed.push((await watch(`${label}-transfer-2-inputs`, "transfer, 2 inputs", label, pair, () => alice.prepareVaultTransfer(bobAddress, units[label], { inputs: pair }))).err === null ? "landed" : "failed");
        const [change] = (await notesOf(label)).reverse();
        landed.push((await watch(`${label}-release`, "release", label, [change!], () => alice.prepareVaultRelease(change!, { amount: units[label] }))).err === null ? "landed" : "failed");
      }
      run.spender = { mnemonic: m.alice, balances: (await alice.balances()).map((entry) => ({ asset: entry.asset, amount: entry.amount })) };
      expect(landed.every((entry) => entry === "landed"), landed.join(",")).toBe(true);
      return {
        actual: `All 6 landed with local proofs: ${run.spends.map((spend) => `${spend.label} (${spend.evidence.computeUnitsConsumed} CU, ${Math.round(spend.ms)} ms build and send)`).join("; ")}.`,
        signatures: run.spends.map((spend) => ref(spend.evidence)),
        leakage: "Each transaction as before: nullifiers, output commitments, encrypted payloads; no request named the coin before it landed (test 4).",
      };
    });
  });

  it("4 · spend-time requests", { timeout: 1_200_000 }, async () => {
    await run.report.run("4", async () => {
      expect(run.spends.length).toBe(6);
      const listing = await treeListing(run.conn);
      const own = new Set(run.spends.map((spend) => spend.signature));
      const vaultTagForms = encodings(base58.decode(run.vaultTag));
      const spender = await B2Wallet.open({ mnemonic: run.spender!.mnemonic, connection: run.conn, store: new MemoryStateStore() });
      run.wallets.push(spender);
      const walletValues = await walletNeedles(spender);
      const conn = (await logged({ proverUrl: `http://127.0.0.1:${PROVER_PORT}` })).conn;
      const rows: Record<string, unknown>[] = [];
      const failures: string[] = [];
      let proofCalls = 0;
      for (const spend of run.spends) {
        const needles = [...walletValues, ...(await Promise.all(spend.inputs.map((input) => coinNeedles(run.conn, input)))).flat()];
        const kinds = spend.requests.map((request) => ({ request, kind: classify(request, { conn, listing, own, vaultTagForms }) }));
        const other = kinds.filter((entry) => entry.kind === "other");
        const outside = kinds.filter((entry) => entry.kind !== "submission" && entry.kind !== "local prover");
        const leaks = found(outside.map((entry) => entry.request), needles);
        const proverCarries = [...new Set(found(kinds.filter((entry) => entry.kind === "local prover").map((entry) => entry.request), needles).map((entry) => entry.needle))];
        const walletProof = spend.requests.filter((request) => /getMerkleProofs|getNonInclusionProofs/.test(methodOf(request).method)).length;
        const proverOutbound = spend.proverRequests.length;
        proofCalls += walletProof + spend.proverRequests.filter((request) => /getMerkleProofs|getNonInclusionProofs/.test(request.method)).length;
        const tally: Record<string, number> = {};
        for (const entry of kinds) tally[`${entry.kind}: ${methodOf(entry.request).method}`] = (tally[`${entry.kind}: ${methodOf(entry.request).method}`] ?? 0) + 1;
        rows.push({ spend: spend.label, requests: spend.requests.length, tally, other: other.map((entry) => methodOf(entry.request).method), leaks, proverCarries, walletProofCalls: walletProof, proverOutbound });
        if (other.length > 0) failures.push(`${spend.label}: other requests ${other.map((entry) => methodOf(entry.request).method).join(",")}`);
        if (leaks.length > 0) failures.push(`${spend.label}: ${leaks.map((leak) => `${leak.method} names ${leak.needle}`).join("; ")}`);
        if (walletProof > 0 || proverOutbound > 0) failures.push(`${spend.label}: ${walletProof} wallet proof calls, ${proverOutbound} prover outbound requests`);
      }

      // Control: the old path (the prover fetches proof data) through the same logger and the same prover.
      const control = await logged({ proverUrl: `http://127.0.0.1:${PROVER_PORT}` }, { indexerProofs: true });
      const old = await open(run.spender!.mnemonic, { conn: control.conn });
      const coin = (await old.vaultUtxos()).filter((utxo) => !utxo.spent && utxo.amount > 0n && utxo.assetId === 1n).sort((a, b) => (a.amount > b.amount ? -1 : 1))[0]!;
      const bob = await open(freshMnemonics().bob);
      const from = control.log.length;
      const proverFrom = run.proverLog.length;
      const controlStarted = performance.now();
      const prepared = await old.prepareVaultTransfer(await bob.address(), 1_000_000n, { inputs: [coin] });
      const sent = await sendPreparedVault(control.conn, prepared);
      run.costs["oldPathSpendMs"] = Math.round(performance.now() - controlStarted);
      run.spender = { ...run.spender!, balances: run.spender!.balances.map((entry) => (entry.asset === "SOL" ? { ...entry, amount: entry.amount - 1_000_000n } : entry)) };
      const controlEvidence = await capture(sent.signature, "4", "control-old-path");
      const controlRequests = control.log.slice(from);
      const controlProver = run.proverLog.slice(proverFrom);
      const coinValues = await coinNeedles(run.conn, coin);
      const controlWallet = [...new Set(found(controlRequests.filter((request) => request.url.startsWith(control.conn.endpoints.proverUrl)), coinValues).map((entry) => entry.needle))];
      const controlProverCalls = controlProver.map((request) => ({ method: request.method, names: coinValues.filter((needle) => needle.forms.some((form) => request.body.includes(form))).map((needle) => needle.name) }));
      await writeFile(join(EVIDENCE_DIR, "spend-requests.json"), json({ spends: rows, control: { signature: sent.signature, walletToProver: controlWallet, proverOutbound: controlProverCalls } }));
      run.report.section(
        "Test 4: requests per spend",
        [
          "| Spend | Requests | By class | Values of the wallet in non-submission, non-prover requests | What the local prover request carries | Prover's own outbound requests |",
          "|-------|----------|----------|------------------------------------------------------------|---------------------------------------|-------------------------------|",
          ...rows.map((row) => `| ${row["spend"]} | ${row["requests"]} | ${Object.entries(row["tally"] as Record<string, number>).map(([key, count]) => `${count} × ${key}`).join("<br>")} | ${(row["leaks"] as unknown[]).length === 0 ? "none" : JSON.stringify(row["leaks"])} | ${(row["proverCarries"] as string[]).join(", ") || "—"} | ${row["proverOutbound"]} |`),
          "",
          `Control (old path, same prover and logger): the wallet's request to the prover names ${controlWallet.join(", ") || "nothing"}; the prover's own outbound requests: ${controlProverCalls.map((call) => `${call.method} (names ${call.names.join(", ") || "nothing"})`).join("; ") || "none"}.`,
        ].join("\n"),
      );
      const controlLogged = new Set([...controlWallet, ...controlProverCalls.flatMap((call) => call.names)]);
      const controlReports = controlLogged.has("leaf (UTXO hash)") && controlLogged.has("nullifier") && controlProverCalls.some((call) => /getMerkleProofs/.test(call.method) && call.names.includes("leaf (UTXO hash)")) && controlProverCalls.some((call) => /getNonInclusionProofs/.test(call.method) && call.names.includes("nullifier"));
      expect(failures).toEqual([]);
      expect(proofCalls).toBe(0);
      expect(controlReports, "the control reports the leaf and the nullifier, and the prover's own indexer calls").toBe(true);
      return {
        actual: `${rows.reduce((sum, row) => sum + (row["requests"] as number), 0)} requests across the 6 spends, every one a chain-wide read, a blockhash or fee read, submission, confirmation or the local prover (127.0.0.1); none other names a wallet value; 0 proof-endpoint calls by the wallet and 0 outbound requests by the prover. The local prover request carries ${[...new Set(rows.flatMap((row) => row["proverCarries"] as string[]))].join(", ")}. Control (old path): the wallet sends the prover ${controlWallet.join(" and ")}, and the prover asks the indexer ${controlProverCalls.map((call) => `${call.method} (${call.names.join(", ")})`).join(", ")}.`,
        signatures: [ref(controlEvidence)],
        leakage: "To the indexer at spend time: nothing about the coin (only chain-wide reads and, after landing, the finished transaction's signature). To the RPC: chain-wide reads, the blockhash read and the finished transaction. To the local prover: the whole witness.",
      };
    });
  });

  it("5 · bad data", { timeout: 1_800_000 }, async () => {
    await run.report.run("5", async () => {
      const m = freshMnemonics();
      const cacheDir = await mkdtemp(join(tmpdir(), "b2-cache-"));
      run.cleanups.push(() => rm(cacheDir, { recursive: true, force: true }));
      const alice = await open(m.alice, { cache: cacheDir });
      const bob = await open(m.bob);
      await alice.shield({ from: run.funder.signer, asset: SOL, amount: 50_000_000n });
      await alice.treeMirror.sync();
      // (a) one leaf changed in one cached transaction: the shield's deposit leaf.
      const coin = (await alice.vaultUtxos()).find((utxo) => !utxo.spent && utxo.amount > 0n)!;
      const target = coin.signature;
      const file = join(cacheDir, `${target}.json`);
      const original = await readFile(file, "utf8");
      const record = JSON.parse(original) as { instructions: { data: string }[]; innerInstructions: { instructions: { data: string }[] }[] };
      let changedAt = 0;
      const flip = (data: string) => {
        const bytes = base58.decode(data);
        const at = Buffer.from(bytes).indexOf(Buffer.from(coin.utxoHash));
        if (at < 0) return data;
        bytes[at + 31] = bytes[at + 31]! ^ 1;
        changedAt++;
        return base58.encode(bytes);
      };
      for (const ix of record.instructions) ix.data = flip(ix.data);
      for (const group of record.innerInstructions) for (const ix of group.instructions) ix.data = flip(ix.data);
      expect(changedAt, "the leaf appears in the cached transaction").toBeGreaterThan(0);
      await writeFile(file, JSON.stringify(record));
      const prepared = await alice.prepareVaultTransfer(await bob.address(), 5_000_000n, { inputs: [coin] });
      const sentA = await sendPreparedVault(run.conn, prepared);
      const evidenceA = await capture(sentA.signature, "5", "a-after-rebuild");
      const restored = (await readFile(file, "utf8")) === original;

      // (b) an RPC proxy that alters one transaction's body: the same leaf flipped in every response for that signature.
      let sends = 0;
      const rpcProxy = await proxy(
        RPC_PROXY_PORT,
        endpointsFromEnv().solanaRpcUrl,
        (method) => {
          if (method === "sendTransaction") sends++;
        },
        (method, body, response) => {
          if (method !== "getTransaction" || !body.includes(target)) return response;
          const parsed = JSON.parse(response) as { result?: { transaction: { message: { instructions: { data: string }[] } }; meta: { innerInstructions: { instructions: { data: string }[] }[] } } };
          if (!parsed.result) return response;
          for (const ix of parsed.result.transaction.message.instructions) ix.data = flip(ix.data);
          for (const group of parsed.result.meta.innerInstructions ?? []) for (const ix of group.instructions) ix.data = flip(ix.data);
          return JSON.stringify(parsed);
        },
      );
      run.cleanups.push(() => new Promise<void>((resolve) => rpcProxy.close(() => resolve())));
      const proxied = await logged({ solanaRpcUrl: `http://127.0.0.1:${RPC_PROXY_PORT}` });
      const victim = await B2Wallet.open({ mnemonic: m.alice, connection: proxied.conn, sponsor: run.sponsor.signer, store: new MemoryStateStore(), transactionCache: new MemoryTransactionCache() });
      run.wallets.push(victim);
      const second = (await victim.vaultUtxos()).find((utxo) => !utxo.spent && utxo.amount > 0n)!;
      let outcome: unknown;
      try {
        await victim.vaultTransfer(await bob.address(), 1_000_000n, { inputs: [second] });
        outcome = "sent";
      } catch (error) {
        outcome = error;
      }
      const mismatch = outcome instanceof B2Error && outcome.code === "MIRROR_MISMATCH";

      // A prover that is not 127.0.0.1 or ::1.
      const remote = await logged({ proverUrl: "http://192.0.2.1:3001" });
      const elsewhere = await B2Wallet.open({ mnemonic: m.alice, connection: remote.conn, sponsor: run.sponsor.signer, store: new MemoryStateStore() });
      run.wallets.push(elsewhere);
      const third = (await elsewhere.vaultUtxos()).find((utxo) => !utxo.spent && utxo.amount > 0n)!;
      let notLocal: unknown;
      const beforeSends = remote.log.filter((entry) => /sendTransaction|simulateTransaction/.test(entry.body)).length;
      try {
        await elsewhere.vaultTransfer(await bob.address(), 1_000_000n, { inputs: [third] });
      } catch (error) {
        notLocal = error;
      }
      const afterSends = remote.log.filter((entry) => /sendTransaction|simulateTransaction/.test(entry.body)).length;
      await writeFile(join(EVIDENCE_DIR, "bad-data.json"), json({ a: { target, changedOccurrences: changedAt, signature: sentA.signature, cacheRestored: restored }, b: { outcome: outcome instanceof B2Error ? { code: outcome.code, message: sanitize(outcome.message), details: outcome.details } : String(outcome), sendsThroughProxy: sends }, proverNotLocal: notLocal instanceof B2Error ? { code: notLocal.code, sends: afterSends - beforeSends } : String(notLocal) }));
      expect(evidenceA.err).toBeNull();
      expect(restored, "(a) the rebuild replaced the changed record").toBe(true);
      expect(mismatch, `(b) MIRROR_MISMATCH: ${outcome instanceof Error ? outcome.message : String(outcome)}`).toBe(true);
      expect(sends, "(b) nothing sent").toBe(0);
      expect(notLocal instanceof B2Error && notLocal.code === "PROVER_NOT_LOCAL" && afterSends === beforeSends).toBe(true);
      return {
        actual: `(a) One leaf changed in ${changedAt} places of one cached transaction (\`${target.slice(0, 8)}…\`): the spend's sync found the mismatch, read every transaction again (the record is restored) and the spend landed. (b) A proxy flipping the same leaf in that transaction's RPC response: MIRROR_MISMATCH after the rebuild, ${sends} sendTransaction through the proxy. A prover at 192.0.2.1: PROVER_NOT_LOCAL, nothing simulated or sent.`,
        signatures: [ref(evidenceA)],
        leakage: "None.",
      };
    });
  });

  it("6 · freshness", { timeout: 2_400_000 }, async () => {
    await run.report.run("6", async () => {
      const m = freshMnemonics();
      const cacheDir = await mkdtemp(join(tmpdir(), "b2-cache-"));
      run.cleanups.push(() => rm(cacheDir, { recursive: true, force: true }));
      const { conn, log } = await logged();
      const alice = await open(m.alice, { conn, cache: cacheDir });
      const bob = await open(m.bob);
      await alice.shield({ from: run.funder.signer, asset: SOL, amount: 80_000_000n });
      await alice.shield({ from: run.funder.signer, asset: SOL, amount: 80_000_000n });
      await alice.treeMirror.sync();
      const helper = freshMnemonics().carol;
      const helperKeys = await B2Keys.fromMnemonic(helper);
      const helperMain = helperKeys.solanaAddress(0) as Address;
      helperKeys.destroy();
      await airdrop(run.conn, helperMain, 20n * LAMPORTS);
      for (let deposit = 0; deposit < 50; deposit++) await depositToMain(run.conn, helper, 1000n);
      const [coinA, coinB] = (await alice.vaultUtxos()).filter((utxo) => !utxo.spent && utxo.amount > 0n);
      const from = log.length;
      const preparedA = await alice.prepareVaultTransfer(await bob.address(), 1_000_000n, { inputs: [coinA!] });
      const fetchedDuringBuild = log.slice(from).filter((entry) => methodOf(entry).method === "getTransaction").length;
      const account = (await run.conn.client.solanaRpc.getAccountInfo(run.conn.client.tree, { encoding: "base64" }).send()).value!;
      const cursor = Buffer.from(account.data[0], "base64").readUInt16LE(72 + 40);
      const usedA = proofRootsOf(preparedA.transact)!;
      const sentA = await sendPreparedVault(conn, preparedA);
      const evidenceA = await capture(sentA.signature, "6", "a-after-50-new");

      const preparedB = await alice.prepareVaultTransfer(await bob.address(), 1_000_000n, { inputs: [coinB!] });
      const usedB = proofRootsOf(preparedB.transact)!;
      let deposits = 0;
      while (await rootsStillInHistory(run.conn, usedB)) {
        await depositToMain(run.conn, helper, 1000n);
        deposits++;
        if (deposits > 700) throw new Error("the root did not leave the history after 700 deposits");
      }
      const sentB = (await sendPreparedVault(conn, preparedB)) as { signature: Signature; retriedAfter?: string };
      const first = sentB.retriedAfter ? await capture(sentB.retriedAfter, "6", "b-first-submission") : undefined;
      const second = await capture(sentB.signature, "6", "b-resubmitted");
      await writeFile(join(EVIDENCE_DIR, "freshness.json"), json({ a: { fetchedDuringBuild, rootIndexUsed: usedA.utxoRootIndex, cursorAtBuild: cursor, signature: sentA.signature }, b: { rootIndexBuilt: usedB.utxoRootIndex, deposits, first: first ? { signature: first.signature, err: first.err, logs: first.logs } : null, second: second.signature } }));
      expect(fetchedDuringBuild, "(a) the spend fetched the 50 new transactions").toBeGreaterThanOrEqual(50);
      expect(usedA.utxoRootIndex, "(a) newest history entry").toBe(cursor);
      expect(evidenceA.err).toBeNull();
      expect(first, "(b) a first submission").toBeDefined();
      expect(first!.err, "(b) the first submission was included and failed").not.toBeNull();
      expect(second.err, "(b) the second landed").toBeNull();
      return {
        actual: `(a) After 50 proofless deposits, the spend's build fetched ${fetchedDuringBuild} new transactions and used history index ${usedA.utxoRootIndex}, the newest at build time (cursor ${cursor}); it landed. (b) Built on index ${usedB.utxoRootIndex}; ${deposits} proofless deposits in separate slots pushed that root out; the first submission was included and failed (${first ? sanitize(programFailure(first.logs.find((line) => / failed: /.test(line)) ?? JSON.stringify(first.err), run.recorder.roles)) : "—"}); the wallet synced, proved again and the second landed.`,
        signatures: [ref(evidenceA), ...(first ? [ref(first)] : []), ref(second)],
        leakage: "None beyond a failed transaction's public data.",
      };
    });
  });

  it("7a · double spend while the nullifier is queued", { timeout: 1_200_000 }, async () => {
    await run.report.run("7a", async () => {
      const m = freshMnemonics();
      const alice = await open(m.alice);
      const bob = await open(m.bob);
      await alice.shield({ from: run.funder.signer, asset: SOL, amount: 30_000_000n });
      const coin = (await alice.vaultUtxos()).find((utxo) => !utxo.spent && utxo.amount > 0n)!;
      const firstPrepared = await alice.prepareVaultTransfer(await bob.address(), 1_000_000n, { inputs: [coin] });
      const secondPrepared = await alice.prepareVaultTransfer(await bob.address(), 2_000_000n, { inputs: [coin] });
      const first = await capture((await sendPreparedVault(run.conn, firstPrepared)).signature, "7a", "first-spend");
      let refused: unknown;
      try {
        await sendPreparedVault(run.conn, secondPrepared);
      } catch (error) {
        refused = error;
      }
      const signature = refused instanceof B2Error ? (refused.details?.["signature"] as string | undefined) : undefined;
      const included = refused instanceof B2Error && refused.details?.["included"] === true;
      const second = signature && included ? await capture(signature, "7a", "second-spend-queued-nullifier") : undefined;
      const sendsBefore = run.log.filter((entry) => /"method":"sendTransaction"/.test(entry.body)).length;
      let again: unknown;
      try {
        await alice.vaultTransfer(await bob.address(), 1_000_000n, { inputs: [coin] });
      } catch (error) {
        again = error;
      }
      const sendsAfter = run.log.filter((entry) => /"method":"sendTransaction"/.test(entry.body)).length;
      await writeFile(join(EVIDENCE_DIR, "double-spend.json"), json({ first: first.signature, second: second ? { signature: second.signature, err: second.err, logs: second.logs } : { refused: String(refused) }, wallet: again instanceof B2Error ? { code: again.code, details: again.details } : String(again), sends: sendsAfter - sendsBefore }));
      if (!included) throw new Error(`the second spend was not included: ${refused instanceof Error ? refused.message : String(refused)} (not run)`);
      expect(first.err).toBeNull();
      expect(second!.err).not.toBeNull();
      expect(again instanceof B2Error && again.code === "ALREADY_SPENT").toBe(true);
      expect(sendsAfter).toBe(sendsBefore);
      return {
        actual: `The second spend, built before the first landed, was included and failed: ${sanitize(programFailure(second!.logs.find((line) => / failed: /.test(line)) ?? JSON.stringify(second!.err), run.recorder.roles))}. A fresh wallet attempt on the same coin: ALREADY_SPENT (nullifier queued), nothing sent.`,
        signatures: [ref(first), ref(second!)],
        leakage: "None beyond a failed transaction's public data.",
      };
    });
  });

  it("7b · double spend after a batch update", { timeout: 60_000 }, async () => {
    await run.report.run("7b", async () => ({
      actual: "not run on chain: this localnet never applies a nullifier batch update (ZKP batch size 4,999, no forester, no batch-append proving key, forester key unavailable). At unit level, `tests/vault/mirror.test.ts` replays two synthetic batches in the program's event format through the pool's tree code and the wallet reports ALREADY_SPENT for a nullifier in an applied batch (pass in this run).",
      signatures: [],
      leakage: "n/a",
      status: "blocked",
    }));
  });

  it("8 · recovery builds the mirror and scans in one sync", { timeout: 1_200_000 }, async () => {
    await run.report.run("8", async () => {
      const { conn, log } = await logged();
      const cacheDir = await mkdtemp(join(tmpdir(), "b2-cache-"));
      run.cleanups.push(() => rm(cacheDir, { recursive: true, force: true }));
      const restored = await open(run.spender!.mnemonic, { conn, cache: cacheDir });
      const { recovery, mirror } = await restored.syncAll();
      const balances = await restored.balances();
      const listing = await treeListing(run.conn);
      const kinds = log.map((request) => ({ request, kind: classify(request, { conn, listing, own: new Set(), vaultTagForms: encodings(base58.decode(run.vaultTag)) }) }));
      const needles = [...(await walletNeedles(restored)), ...(await Promise.all(recovery.vault.map((utxo) => coinNeedles(run.conn, utxo)))).flat()];
      const leaks = found(log, needles);
      const other = kinds.filter((entry) => entry.kind !== "chain-wide read");
      const tally: Record<string, number> = {};
      for (const entry of kinds) tally[`${entry.kind}: ${methodOf(entry.request).method}`] = (tally[`${entry.kind}: ${methodOf(entry.request).method}`] ?? 0) + 1;
      const expected = run.spender!.balances.map((entry) => `${entry.asset}:${entry.amount}`).sort();
      const actual = balances.map((entry) => `${entry.asset}:${entry.amount}`).sort();
      await writeFile(join(EVIDENCE_DIR, "recovery.json"), json({ tally, other: other.map((entry) => methodOf(entry.request).method), leaks, expected, actual, mirror: { status: mirror.status, counts: mirror.counts } }));
      expect(mirror.status).toBe("match");
      expect(actual).toEqual(expected);
      expect(other.map((entry) => methodOf(entry.request).method)).toEqual([]);
      expect(leaks).toEqual([]);
      return {
        actual: `One \`syncAll()\` from the seed: mirror ${mirror.status} (${mirror.counts.transactions} transactions), ${recovery.vault.length} vault UTXOs; balances ${actual.join(", ")} equal the live wallet's. ${log.length} requests: ${Object.entries(tally).map(([key, count]) => `${count} × ${key}`).join(", ")}; none names any of ${needles.length} wallet values.`,
        signatures: [],
        leakage: "To the RPC and indexer: that a client read the vault tag, the whole tree, every registry record and every tree transaction.",
      };
    });
  });

  it("9 · costs (evidence)", { timeout: 2_400_000 }, async () => {
    await run.report.run("9", async () => {
      const { conn, log } = await logged();
      const cacheDir = await mkdtemp(join(tmpdir(), "b2-cache-"));
      run.cleanups.push(() => rm(cacheDir, { recursive: true, force: true }));
      const mirror = new TreeMirror(conn, DEFAULT_VAULT_ARTIFACTS, new FileTransactionCache(cacheDir));
      let started = performance.now();
      const empty = await mirror.sync();
      const fromEmpty = { ms: Math.round(performance.now() - started), requests: log.length, getTransaction: log.filter((entry) => methodOf(entry).method === "getTransaction").length, cacheBytes: await dirSize(cacheDir), transactions: empty.counts.transactions };
      started = performance.now();
      await mirror.sync();
      const atTip = { ms: Math.round(performance.now() - started) };
      const helper = freshMnemonics().dave;
      const keys = await B2Keys.fromMnemonic(helper);
      const main = keys.solanaAddress(0) as Address;
      keys.destroy();
      await airdrop(run.conn, main, 5n * LAMPORTS);
      for (let deposit = 0; deposit < 100; deposit++) await depositToMain(run.conn, helper, 1000n);
      const beforeBytes = await dirSize(cacheDir);
      const beforeRequests = log.length;
      started = performance.now();
      const after = await mirror.sync();
      const per100 = { ms: Math.round(performance.now() - started), requests: log.length - beforeRequests, cacheBytes: (await dirSize(cacheDir)) - beforeBytes, newTransactions: after.counts.transactions - empty.counts.transactions };
      const spendTimes = run.spends.map((spend) => ({ spend: spend.label, ms: Math.round(spend.ms) }));
      const output = join(EVIDENCE_DIR, "mainnet-facts.json");
      await execFileAsync(process.execPath, [join(ROOT, "scripts", "mainnet-facts.ts"), output], { cwd: ROOT, timeout: 600_000 }).catch((error: unknown) => run.notMeasured.push(`test 9 mainnet facts script: ${sanitize(String(error)).slice(0, 200)}`));
      const facts = JSON.parse(await readFile(output, "utf8").catch(() => "{}")) as { trees?: { id: number; tree: string; stateTree?: Record<string, unknown>; nullifierTree?: Record<string, unknown> }[]; failures?: unknown[] };
      await writeFile(join(EVIDENCE_DIR, "costs.json"), json({ units: "ms, requests, bytes", buildFromEmpty: fromEmpty, syncAtTip: atTip, per100NewTransactions: per100, spends: spendTimes, oldPathSpendMs: run.costs["oldPathSpendMs"] ?? null, test2BuildFromEmpty: run.costs["buildFromEmpty"] ?? null }));
      if (run.costs["oldPathSpendMs"] === undefined) run.notMeasured.push("test 9 old-path spend time (test 4's control did not run)");
      const trees = (facts.trees ?? []).map((tree) => `tree ${tree.id} (\`${tree.tree}\`): ${tree.stateTree?.["leafCount"] ?? "?"} leaves, ${tree.nullifierTree?.["queuedNullifiers"] ?? "?"} queued nullifiers (applied up to index ${tree.nullifierTree?.["nextIndex"] ?? "?"}), state-root history cursor ${tree.stateTree?.["rootHistoryCursor"] ?? "?"} of ${tree.stateTree?.["rootHistoryCapacity"] ?? "?"}, nullifier-root history cursor ${tree.nullifierTree?.["rootHistoryCursor"] ?? "?"}`);
      if (trees.length === 0) run.notMeasured.push("test 9 mainnet tree accounts: the script returned no tree");
      return {
        actual: `Build from empty: ${fromEmpty.ms} ms, ${fromEmpty.requests} requests (${fromEmpty.getTransaction} getTransaction), ${fromEmpty.cacheBytes} bytes of cache for ${fromEmpty.transactions} transactions. Sync at the tip with nothing new: ${atTip.ms} ms. Per ${per100.newTransactions} new transactions: ${per100.ms} ms, ${per100.requests} requests, ${per100.cacheBytes} bytes. A spend (build with mirror sync and proofs, send, confirm): ${spendTimes.map((entry) => `${entry.spend} ${entry.ms} ms`).join(", ")}; the same one-input SOL transfer on the old path (test 4's control, the prover fetching proof data): ${run.costs["oldPathSpendMs"] ?? "not measured"} ms, one sample each. Mainnet (read-only, ${facts.failures?.length ?? "?"} failures): ${trees.join("; ") || "not measured"}.`,
        signatures: [],
        leakage: "Public: request counts and sizes.",
      };
    });
  });

  it("11 · mainnet replay (evidence)", { timeout: 1_500_000 }, async () => {
    await run.report.run("11", async () => {
      const output = join(EVIDENCE_DIR, "mainnet-mirror.json");
      await execFileAsync(process.execPath, [join(ROOT, "scripts", "mainnet-mirror.ts"), output, "900"], { cwd: ROOT, timeout: 1_400_000, maxBuffer: 64 * 1024 * 1024 }).catch((error: unknown) => run.notMeasured.push(`test 11 replay script: ${sanitize(String(error)).slice(0, 200)}`));
      const result = JSON.parse(await readFile(output, "utf8")) as { stoppedBecause: string; elapsedSeconds: number; listing: { signatures: number; successful: number; complete: boolean }; replayed: { transactions: number; fetchedThisRun: number }; mirror: { status: string; detail: string; utxo: Record<string, unknown>; nullifier: Record<string, unknown>; counts: Record<string, unknown> } | null; failures: unknown[] };
      const utxo = result.mirror?.utxo ?? {};
      const nullifier = result.mirror?.nullifier ?? {};
      return {
        actual: `Stopped: ${result.stoppedBecause} after ${result.elapsedSeconds} s. Listed ${result.listing.signatures} tree signatures (${result.listing.successful} successful, listing ${result.listing.complete ? "complete" : "incomplete"}); replayed ${result.replayed.transactions} (${result.replayed.fetchedThisRun} fetched this run). Mirror ${result.mirror?.status ?? "not run"}: state tree ${utxo["mirrorNextIndex"] ?? "?"} of ${utxo["chainNextIndex"] ?? "?"} leaves, mirror root ${utxo["mirrorRootInHistory"] === undefined || utxo["mirrorRootInHistory"] === null ? "not in the on-chain history" : `at history index ${utxo["mirrorRootInHistory"]}`}${result.mirror?.status === "match" ? " (both roots equal)" : ""}; nullifier tree ${nullifier["mirrorSequence"] ?? "?"} of ${nullifier["chainSequence"] ?? "?"} batch updates, ${nullifier["queued"] ?? "?"} queued. ${result.mirror?.detail ? `Detail: ${sanitize(result.mirror.detail).slice(0, 300)}.` : ""} Last root that matched: ${result.mirror?.status === "match" ? "both newest roots" : typeof utxo["mirrorRootInHistory"] === "number" ? `state root at history index ${utxo["mirrorRootInHistory"]}` : "none (the account keeps only its latest 500 state roots and 100 nullifier roots, so the replay's roots can be compared only once it reaches that window)"}. ${result.failures.length} failures recorded.`,
        signatures: [],
        leakage: "None: read-only, no keys.",
      };
    });
  });

  it("10 · without the indexer (evidence)", { timeout: 1_200_000 }, async () => {
    await run.report.run("10", async () => {
      const m = freshMnemonics();
      const alice = await open(m.alice);
      const bob = await open(m.bob);
      await alice.shield({ from: run.funder.signer, asset: SOL, amount: 20_000_000n });
      const bobAddress = await bob.address();
      const { conn, log } = await logged();
      // Recovered and scanned while the indexer still runs, so the spend's build needs no scan afterwards.
      const offline = await open(m.alice, { conn, cache: await mkdtemp(join(tmpdir(), "b2-cache-")) });
      await offline.recover();
      const coins = (await offline.vaultUtxos()).filter((utxo) => !utxo.spent && utxo.amount > 0n);
      const { stdout } = await execFileAsync("pgrep", ["-f", "photon-darwin-arm64"]).catch(() => ({ stdout: "" }));
      const pids = stdout.trim().split("\n").filter(Boolean);
      for (const pid of pids) process.kill(Number(pid));
      await new Promise((resolve) => setTimeout(resolve, 2000));
      const steps: { step: string; outcome: string; indexerCalls: string[] }[] = [];
      const step = async <T,>(name: string, body: () => Promise<T>): Promise<T | undefined> => {
        const from = log.length;
        let outcome: string;
        let result: T | undefined;
        try {
          result = await body();
          outcome = `works${typeof result === "string" ? `: ${result}` : ""}`;
        } catch (error) {
          outcome = `fails: ${error instanceof B2Error ? `${error.code}: ` : ""}${sanitize(error instanceof Error ? error.message : String(error)).slice(0, 200)}`;
        }
        steps.push({ step: name, outcome, indexerCalls: [...new Set(log.slice(from).filter((entry) => entry.url.startsWith(conn.endpoints.indexerUrl)).map((entry) => methodOf(entry).method))] });
        return result;
      };
      await step("mirror sync (tree account and tree transactions over RPC)", async () => (await offline.treeMirror.sync()).status);
      await step("scan (vault-tag query)", async () => `${(await offline.vaultUtxos()).length} UTXOs`);
      const prepared = await step("spend: build with local proofs (wallet recovered before the indexer stopped)", async () => offline.prepareVaultTransfer(bobAddress, 1_000_000n, { inputs: [coins[0]!] }));
      let submitted: string | undefined;
      if (prepared) {
        await step("spend: submit and confirm", async () => {
          try {
            return (submitted = (await sendPreparedVault(conn, prepared)).signature);
          } catch (error) {
            submitted = error instanceof B2Error ? (error.details?.["signature"] as string | undefined) : undefined;
            throw error;
          }
        });
      }
      if (submitted) {
        const landed = (await run.conn.client.solanaRpc.getSignatureStatuses([submitted as Signature]).send()).value[0];
        steps.push({ step: "the transaction itself (validator status over RPC)", outcome: landed?.err === null ? "landed" : `not landed: ${JSON.stringify(landed?.err ?? null)}`, indexerCalls: [] });
      }
      await writeFile(join(EVIDENCE_DIR, "without-indexer.json"), json({ stoppedIndexerPids: pids.length, steps }));
      return {
        actual: `Indexer process stopped (${pids.length} process). ${steps.map((entry) => `${entry.step}: ${entry.outcome}${entry.indexerCalls.length > 0 ? ` (calls the indexer: ${entry.indexerCalls.join(", ")})` : " (no indexer call)"}`).join(". ")}.`,
        signatures: [],
        leakage: "n/a",
      };
    });
  });
});
