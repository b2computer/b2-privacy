import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateKeyPairSigner, getBase58Decoder, getBase58Encoder, type Address, type Signature } from "@solana/kit";
import { getNullifierPdaAddress } from "@heliuslabs/spr/addresses";
import { DepositAsset, depositInstruction } from "@heliuslabs/spr/interface";
import {
  B2Error,
  B2Keys,
  B2Wallet,
  DEFAULT_VAULT_CONFIG,
  FileTransactionCache,
  MIRROR_READS,
  MemoryStateStore,
  SOL,
  connect,
  endpointsFromEnv,
  proofRootsOf,
  sendPreparedVault,
  type AssetName,
  type B2Connection,
  type B2Endpoints,
  type FoundVaultUtxo,
  type HistoryEntry,
  type NetworkRequest,
} from "b2-core";
import { loadKey, loadTokens, type TestTokens } from "../../scripts/localnet-tokens.js";
import { countingSigner, freshMnemonics, type CountingSigner } from "../helpers/actors.js";
import { airdrop, sendInstructions } from "../helpers/chain.js";
import { ROOT, runEvidenceDir } from "../helpers/paths.js";
import { programFailure, sanitize } from "../helpers/refusal.js";
import { Report, type SignatureRef } from "../helpers/report.js";
import { encodings } from "../helpers/request-kinds.js";
import { EVIDENCE_WAIT, INDEXER_READ_TESTS } from "../indexer-reads-setup.js";

const execFileAsync = promisify(execFile);
const EVIDENCE_DIR = runEvidenceDir("8");
const SECTION_PATH = join(EVIDENCE_DIR, "report-section.md");
const LAMPORTS = 1_000_000_000n;
const base58 = { encode: (bytes: Uint8Array) => getBase58Decoder().decode(bytes), decode: (text: string) => new Uint8Array(getBase58Encoder().encode(text)) };
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const json = (value: unknown) => `${JSON.stringify(value, (_, entry) => (typeof entry === "bigint" ? entry.toString() : entry instanceof Uint8Array ? hex(entry) : entry), 2)}\n`;
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
/** The RPC proxy of test 4(b). */
const RPC_PROXY_PORT = 8896;
const MAINNET_PROGRESS = join(ROOT, ".cache", "mainnet-replay.json");

/** Standard Solana RPC methods by decision 1's classes. */
const STANDARD: Record<string, string> = {
  getAccountInfo: "accounts",
  getMultipleAccounts: "accounts",
  getBalance: "accounts",
  getMinimumBalanceForRentExemption: "accounts",
  getProgramAccounts: "program accounts",
  getSignaturesForAddress: "signatures for an address",
  getTransaction: "transactions",
  getLatestBlockhash: "blockhash",
  getBlockHeight: "blockhash",
  isBlockhashValid: "blockhash",
  getFeeForMessage: "fees",
  getRecentPrioritizationFees: "fees",
  getSignatureStatuses: "signature statuses",
  simulateTransaction: "simulate",
  sendTransaction: "send",
};

const run = {
  conn: undefined as unknown as B2Connection,
  log: [] as NetworkRequest[],
  sponsor: undefined as unknown as CountingSigner,
  funder: undefined as unknown as CountingSigner,
  report: new Report({ evidenceLink: "evidence/m8", heading: "###" }),
  wallets: [] as B2Wallet[],
  tokens: undefined as unknown as TestTokens,
  holder: undefined as unknown as Awaited<ReturnType<typeof loadKey>>,
  evidence: [] as Evidence[],
  deviations: [] as string[],
  notMeasured: [] as string[],
  cleanups: [] as (() => Promise<void> | void)[],
  /** Test 2's wallets, logs and record, read by tests 3 to 8. */
  m: undefined as unknown as ReturnType<typeof freshMnemonics>,
  alice: undefined as unknown as B2Wallet,
  bob: undefined as unknown as B2Wallet,
  test2Log: [] as NetworkRequest[],
  test2Signatures: new Set<string>(),
  test2Coins: [] as FoundVaultUtxo[],
  expected: { alice: new Map<AssetName, bigint>(), bob: new Map<AssetName, bigint>() },
  snapshotFile: "",
  costs: {} as Record<string, unknown>,
};

interface Evidence {
  readonly file: string;
  readonly label: string;
  readonly signature: string;
  readonly slot: string;
  readonly err: unknown;
  readonly logs: readonly string[];
  readonly computeUnits: number | null;
}

function ref(entry: Evidence): SignatureRef {
  return { label: entry.label, signature: entry.signature, file: entry.file };
}

/** Evidence from the RPC alone (the indexer is stopped): the transaction, its logs, and its events as the mirror rebuilds them. */
async function capture(signature: string, test: string, label: string): Promise<Evidence> {
  const rpc = run.conn.client.solanaRpc;
  const tx = await rpc.getTransaction(signature as Signature, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send();
  if (!tx) throw new Error(`${signature} is not on chain`);
  const raw = await rpc.getTransaction(signature as Signature, { encoding: "base64", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send();
  const events = await MIRROR_READS.transaction(run.conn, DEFAULT_VAULT_CONFIG, signature as Signature).catch(() => []);
  const file = `${String(run.evidence.length + 1).padStart(2, "0")}-t${test}-${label}-${signature.slice(0, 8)}.json`;
  const entry: Evidence = {
    file,
    label,
    signature,
    slot: tx.slot.toString(),
    err: tx.meta?.err ?? null,
    logs: [...(tx.meta?.logMessages ?? [])],
    computeUnits: tx.meta?.computeUnitsConsumed === undefined ? null : Number(tx.meta.computeUnitsConsumed),
  };
  run.evidence.push(entry);
  await writeFile(
    join(EVIDENCE_DIR, file),
    json({
      ...entry,
      fee: tx.meta?.fee ?? null,
      accountKeys: tx.transaction.message.accountKeys,
      instructions: tx.transaction.message.instructions,
      innerInstructions: tx.meta?.innerInstructions ?? [],
      events: events.map((event) => ({
        outputs: event.outputSlots.map((slot) => ({ viewTag: base58.encode(slot.viewTag), hash: hex(slot.outputContext.hash), leafIndex: slot.outputContext.leafIndex.toString(), payloadLength: slot.payload.length })),
        nullifiers: event.nullifiers.map(hex),
        messages: event.messages.length,
      })),
      rawTransactionBase64: raw?.transaction[0] ?? null,
      source: "getTransaction over RPC; events rebuilt by the pool's parser (vault-prover events)",
    }),
  );
  return entry;
}

async function logged(endpoints: Partial<B2Endpoints> = {}): Promise<{ conn: B2Connection; log: NetworkRequest[] }> {
  const log: NetworkRequest[] = [];
  const conn = await connect({ endpoints: { ...endpointsFromEnv(), ...endpoints }, onRequest: (entry) => log.push(entry) });
  return { conn, log };
}

async function freshCache(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "b2-m8-cache-"));
  run.cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function open(mnemonic: string, options: Readonly<{ conn?: B2Connection; cache?: string }> = {}): Promise<B2Wallet> {
  const wallet = await B2Wallet.open({
    mnemonic,
    connection: options.conn ?? run.conn,
    sponsor: run.sponsor.signer,
    store: new MemoryStateStore(),
    vault: DEFAULT_VAULT_CONFIG,
    transactionCache: new FileTransactionCache(options.cache ?? (await freshCache())),
  });
  run.wallets.push(wallet);
  return wallet;
}

function methodOf(request: NetworkRequest): { method: string; params: unknown } {
  try {
    const body = JSON.parse(request.body) as { method?: string; params?: unknown };
    return { method: body.method ?? new URL(request.url).pathname, params: body.params };
  } catch {
    return { method: new URL(request.url).pathname, params: undefined };
  }
}

interface Needle {
  readonly name: string;
  readonly forms: readonly string[];
}

/** Every key, address and secret a seed derives, up to index `through`, in every encoding a request or a file could carry. */
async function seedNeedles(mnemonic: string, wallet: B2Wallet, through = 30): Promise<Needle[]> {
  const keys = await B2Keys.fromMnemonic(mnemonic);
  const needles: Needle[] = [];
  try {
    const key = await wallet.addressKey();
    needles.push({ name: "address", forms: [await wallet.address()] });
    needles.push({ name: "address viewing key", forms: [...encodings(key.viewingPublicKey), ...encodings(key.viewingPublicKey.subarray(1))] });
    needles.push({ name: "address claim", forms: encodings(key.claim) });
    needles.push({ name: "address view material", forms: encodings(keys.addressViewMaterial()) });
    needles.push({ name: "address secret", forms: encodings(keys.addressSecret()) });
    for (let index = 0; index <= through; index++) {
      const keypair = index === 0 ? keys.mainKeypair() : keys.receiveKeypair(index);
      needles.push({ name: `Solana address i=${index}`, forms: [keys.solanaAddress(index)] });
      needles.push({ name: `viewing key i=${index}`, forms: encodings(keypair.viewingPublicKey().toBytes()) });
      needles.push({ name: `viewing secret i=${index}`, forms: encodings(keypair.viewingKey().secretBytes()) });
      if (index > 0) needles.push({ name: `vault secret i=${index}`, forms: encodings(keys.vaultSecret(index)) });
    }
    needles.push({ name: "mnemonic", forms: [mnemonic, mnemonic.split(" ").slice(0, 4).join(" ")] });
  } finally {
    keys.destroy();
  }
  return needles;
}

/** The values of a coin a request must not name: commitment, leaf index, nullifier and its PDA, R and one-time key. */
async function coinNeedles(conn: B2Connection, utxo: FoundVaultUtxo): Promise<Needle[]> {
  const pda = await getNullifierPdaAddress(conn.client.tree, utxo.nullifier);
  return [
    { name: `leaf ${utxo.leafIndex} (UTXO hash)`, forms: encodings(utxo.utxoHash) },
    { name: `nullifier of leaf ${utxo.leafIndex}`, forms: encodings(utxo.nullifier) },
    { name: `nullifier PDA of leaf ${utxo.leafIndex}`, forms: [pda, ...encodings(base58.decode(pda))] },
    { name: `R of leaf ${utxo.leafIndex}`, forms: encodings(utxo.r) },
    { name: `one-time key of leaf ${utxo.leafIndex}`, forms: encodings(utxo.onetimeKey) },
    { name: `leaf index ${utxo.leafIndex}`, forms: [`"leafIndex":${utxo.leafIndex}`, `"leafIndex":"${utxo.leafIndex}"`, `"leaf_index":${utxo.leafIndex}`, `"leafIndices":[${utxo.leafIndex}]`] },
  ];
}

function found(text: string, needles: readonly Needle[]): string[] {
  return needles.filter((needle) => needle.forms.some((form) => form.length > 0 && text.includes(form))).map((needle) => needle.name);
}

interface Classified {
  readonly method: string;
  readonly kind: string;
  readonly names: readonly string[];
}

/**
 * Test 3's detector. A request is "standard RPC to the validator" when it goes
 * to the validator's URL with a method of decision 1's classes, "local
 * prover (loopback)" when it goes to the loopback prover, and "indexer" or
 * "other" otherwise. Every request but the finished transaction (send or
 * simulate) is searched for wallet values.
 */
function classify(request: NetworkRequest, endpoints: B2Endpoints, needles: readonly Needle[]): Classified {
  const { method } = methodOf(request);
  let kind = "other";
  if (request.url.startsWith(endpoints.indexerUrl)) kind = "indexer";
  else if (request.url.startsWith(endpoints.proverUrl)) kind = /^https?:\/\/(127\.0\.0\.1|\[::1\])(:\d+)?/.test(endpoints.proverUrl) ? "local prover (loopback)" : "other";
  else if (request.url.startsWith(endpoints.solanaRpcUrl)) kind = STANDARD[method] ? `standard RPC: ${STANDARD[method]}` : "other";
  const finished = method === "sendTransaction" || method === "simulateTransaction";
  return { method, kind, names: finished || kind === "local prover (loopback)" ? [] : found(request.body, needles) };
}

/** An HTTP proxy that records each JSON-RPC request and may answer it itself. */
async function proxy(port: number, target: string, onRequest: (method: string, body: string) => void, answer?: (method: string) => { status: number; body: string } | undefined): Promise<Server> {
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
      const own = answer?.(method);
      if (own) {
        response.writeHead(own.status, { "content-type": "application/json" });
        response.end(own.body);
        return;
      }
      try {
        const upstream = await fetch(`${target}${request.url ?? "/"}`, { method: request.method ?? "POST", headers: { "content-type": request.headers["content-type"] ?? "application/json" }, ...(request.method === "GET" ? {} : { body }) });
        const text = await upstream.text();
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

/** A proofless deposit into a fresh seed's main key, confirmed by RPC status only: one more tree transaction. */
async function treeDeposit(payer: B2Keys, amount: bigint): Promise<string> {
  const main = payer.mainKeypair();
  const depositor = main.toSolanaSigner();
  const shielded = main.shieldedAddress();
  const instruction = await depositInstruction({
    tree: run.conn.client.tree,
    depositor,
    deposits: [{ asset: DepositAsset.sol(), viewTag: shielded.confidentialViewTag(), recipientOwnerHash: shielded.ownerHash(), amount }],
  });
  return (await sendInstructions(run.conn, depositor, [instruction])).signature;
}

const balancesOf = (entries: readonly { asset: AssetName; amount: bigint }[]) => entries.map((entry) => `${entry.asset}:${entry.amount}`).sort();
const expectedOf = (map: ReadonlyMap<AssetName, bigint>) => [...map.entries()].filter(([, amount]) => amount > 0n).map(([asset, amount]) => `${asset}:${amount}`).sort();
const historyOf = (entries: readonly HistoryEntry[]) => entries.map((entry) => `${entry.direction} ${entry.asset} ${entry.amount} ${entry.signature}`);
function add(map: Map<AssetName, bigint>, asset: AssetName, amount: bigint): void {
  map.set(asset, (map.get(asset) ?? 0n) + amount);
}

describe("b2-core milestone 8 on localnet: no indexer", () => {
  beforeAll(async () => {
    await rm(EVIDENCE_DIR, { recursive: true, force: true });
    await import("node:fs/promises").then((fs) => fs.mkdir(EVIDENCE_DIR, { recursive: true }));
    const logged0 = await logged();
    run.conn = logged0.conn;
    run.log = logged0.log;
    run.sponsor = await countingSigner();
    run.funder = await countingSigner();
    run.tokens = await loadTokens();
    run.holder = await loadKey("holder");
    await capture((await airdrop(run.conn, run.sponsor.address, 300n * LAMPORTS)).signature, "0", "airdrop-sponsor");
    await capture((await airdrop(run.conn, run.funder.address, 200n * LAMPORTS)).signature, "0", "airdrop-funder");
    await capture((await airdrop(run.conn, run.holder.address, 10n * LAMPORTS)).signature, "0", "airdrop-holder");

    const report = run.report;
    report.plan("1", "Regression", "Every test of milestones 1 to 7 passes in this run (milestone 7 test 7b: not run, as in milestone 7); the count of tests on the RPC-only path and on the indexer reads.");
    report.plan("2", "Indexer off: sync, scan, spend, history, recovery", "Indexer process stopped (its URL refuses connections). A fresh wallet from a seed scans to 0; shields of 40 and 30 SOL-milli units and of 40,000 and 30,000 token units, a one-input and a two-input transfer of each asset to a second fresh wallet, and an unshield of each, all land; both wallets' balances per asset and both histories equal the test's own record; a wallet recovered from each seed gives the same balances and history.");
    report.plan("3", "Requests with the indexer off", "Every request of test 2 is a standard RPC method to the validator (decision 1's classes) or, as agreed, the loopback prover; 0 to the indexer, 0 other; no request but the finished transaction names a key, address, secret, commitment, nullifier, R, one-time key or leaf index of either wallet. Control: a planted request naming the address is reported.");
    report.plan("4", "Confirmation by signature status", "(a) A spend returns the slot its signature status shows. (b) Behind a proxy failing every getSignatureStatuses: CONFIRM_UNKNOWN with the signature; a second attempt on the same coin is refused (SPEND_PENDING) with 0 submissions; the next sync shows it landed; exactly 1 sendTransaction. (c) A spend included in a block that fails is reported as SEND_FAILED with its on-chain error and logs.");
    report.plan("5", "Snapshot use", "Export at one position; add 100 tree transactions; import into a fresh wallet: accepted, both roots equal the tree account's, balances equal the live wallet's; request counts recorded against a full build.");
    report.plan("6", "Snapshot attacks", "One leaf changed, one transaction body altered, one transaction removed, the file cut short: each SNAPSHOT_REJECTED, then a rebuild from the chain with matching roots, then the right balances.");
    report.plan("7", "Snapshot neutrality", "Two wallets with different seeds export at the same position: equal sha256; neither file holds a key, address or secret of either wallet. Control: a copy with one address planted is reported.");
    report.plan("8", "Costs (evidence)", "Full build against snapshot import: time, requests, file size and bytes per transaction.");
    report.plan("10", "Lying RPC on the RPC-only path", "An RPC proxy alters one transaction's body: the wallet's first sync ends in MIRROR_MISMATCH, and nothing is sent (0 sendTransaction through the proxy).");
    report.plan("11", "Freshness on the RPC-only path", "After a scan, 50 tree transactions are added; the spend's build syncs again (fetches at least the 50) and proves against the newest state-root history entry at build time.");
    report.plan("9", "Mainnet replay", "Pass only when every mainnet tree transaction and every batch update is replayed and both roots equal the tree account's, and a nullifier a batch update applied is reported spent (read-only). Otherwise not run, with the progress and the last matching root.");
  }, 300_000);

  afterAll(async () => {
    for (const cleanup of run.cleanups.reverse()) await cleanup();
    for (const wallet of run.wallets) wallet.destroy();
    const rows = run.report.rows.map((row) => ({ ...row, status: row.status === "blocked" ? (/^not run/.test(row.actual) ? "not run" : "fail") : row.status }));
    const statusOf = (ids: readonly string[]) => ids.map((id) => `${id}: ${rows.find((row) => row.id === id)?.status ?? "?"}`).join(", ");
    const stop = rows.find((row) => /STOP/.test(row.actual));
    run.report.section("Deviations", run.deviations.length + run.notMeasured.length === 0 ? "none" : [...run.deviations, ...run.notMeasured.map((entry) => `Not measured: ${entry}`)].map((entry) => `- ${entry}`).join("\n"));
    const header = [
      "## Milestone 8 · no indexer",
      "",
      `Summary: acceptance tests ${statusOf(["1", "2", "3", "4", "5", "6", "7", "10", "11"])}; evidence ${statusOf(["8"])}; mainnet replay ${statusOf(["9"])}. ` + (stop ? `STOP condition hit in test ${stop.id}.` : "No STOP condition was hit."),
      "",
      `Generated on ${new Date().toISOString()}. Localnet only, with the indexer process stopped from test 2 on; test 9 reads mainnet with a read-only script outside b2-core. ${run.log.length} requests on the main connection, ${run.log.filter((entry) => !entry.loopback).length} non-loopback. Evidence: ${run.evidence.length} transaction files in [\`evidence/m8/\`](evidence/m8/) and the JSON files named in each row. Status is pass, fail or not run.`,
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

  it("1 · regression: milestones 1 to 7 pass in this run", { timeout: 120_000 }, async () => {
    await run.report.run("1", async () => {
      const started = Number(process.env["B2_RUN_STARTED"] ?? Number.NaN);
      if (!Number.isFinite(started)) throw new Error("B2_RUN_STARTED is unset: run through vitest's global setup");
      const results: string[] = [];
      const notRun: string[] = [];
      for (const milestone of ["1", "2", "3", "4", "5", "6", "7"]) {
        const file = join(runEvidenceDir(milestone), "report-section.md");
        if ((await stat(file)).mtimeMs < started) throw new Error(`milestone ${milestone} did not run before milestone 8 in this run`);
        const statuses = [...(await readFile(file, "utf8")).matchAll(/^\| (\w+) \| [^|]+ \|.*\| \*\*(pass|fail|blocked|not run)\*\* \|/gm)].map((match) => ({ id: match[1]!, status: match[2]! }));
        expect(statuses.length, `milestone ${milestone} rows`).toBeGreaterThan(0);
        for (const entry of statuses) {
          if (milestone === "7" && entry.id === "7b" && entry.status === "not run") {
            notRun.push("milestone 7 test 7b");
            continue;
          }
          expect(entry.status, `milestone ${milestone} test ${entry.id}`).toBe("pass");
        }
        results.push(`milestone ${milestone}: ${statuses.filter((entry) => entry.status === "pass").length}/${statuses.length} pass`);
      }
      let total = 0;
      for (const milestone of ["1", "2", "3", "4", "5", "6", "7"]) total += [...(await readFile(join(runEvidenceDir(milestone), "report-section.md"), "utf8")).matchAll(/^\| (\w+) \| [^|]+ \|.*\| \*\*(pass|fail|blocked|not run)\*\* \|/gm)].length;
      const indexerReads = Object.entries(INDEXER_READ_TESTS).flatMap(([file, tests]) => Object.keys(tests).map((test) => `${file} ${test}`));
      const waited = ["2", "3", "4", "5", "6", "7"].filter((milestone) => EVIDENCE_WAIT.test(`milestone${milestone}.test.ts`));
      await writeFile(join(EVIDENCE_DIR, "regression.json"), json({ results, notRun, rows: total, indexerReads, evidenceWait: waited.map((milestone) => `milestone ${milestone}`) }));
      return {
        actual: `${results.join("; ")}${notRun.length > 0 ? ` (${notRun.join(", ")}: not run, as in milestone 7)` : ""}. Of the ${total} report rows of milestones 1 to 7, ${total - indexerReads.length} ran on the RPC-only path and ${indexerReads.length} on the indexer reads (${indexerReads.join(", ")}); indexer reads in milestones ${waited.join(", ")} waited for the indexer outside vault code.`,
        signatures: [],
        leakage: "As recorded in milestones 1 to 7.",
      };
    });
  });

  it("2 · indexer off: sync, scan, spend, history, recovery", { timeout: 2_400_000 }, async () => {
    await run.report.run("2", async () => {
      const { stdout } = await execFileAsync("pgrep", ["-f", "photon-darwin-arm64"]).catch(() => ({ stdout: "" }));
      const pids = stdout.trim().split("\n").filter(Boolean);
      for (const pid of pids) process.kill(Number(pid));
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const indexerUrl = endpointsFromEnv().indexerUrl;
      const refused = await fetch(indexerUrl, { method: "POST", body: "{}" }).then(
        () => false,
        () => true,
      );
      expect(refused, "the indexer URL refuses connections").toBe(true);

      const { conn, log } = await logged();
      run.test2Log = log;
      run.m = freshMnemonics();
      const alice = (run.alice = await open(run.m.alice, { conn }));
      const bob = (run.bob = await open(run.m.bob, { conn }));
      const firstBalances = [...(await alice.balances()), ...(await bob.balances())];
      expect(firstBalances).toEqual([]);
      const mintA = run.tokens.mintA.address as AssetName;
      const recipient = (await generateKeyPairSigner()).address;
      const record: { alice: string[]; bob: string[] } = { alice: [], bob: [] };
      const landed: Evidence[] = [];
      const note = async (signature: string, label: string) => {
        run.test2Signatures.add(signature);
        const entry = await capture(signature, "2", label);
        expect(entry.err, label).toBeNull();
        landed.push(entry);
        return entry;
      };
      const units = { [SOL]: 1_000_000n, [mintA]: 1_000n } as Record<string, bigint>;
      const bobAddress = await bob.address();
      for (const asset of [SOL, mintA] as AssetName[]) {
        const unit = units[asset as string]!;
        const name = asset === SOL ? "SOL" : "A";
        const from = asset === SOL ? run.funder.signer : run.holder;
        let assetId = 0n;
        for (const amount of [40n * unit, 30n * unit]) {
          const shielded = await alice.shield({ from, asset, amount });
          assetId = shielded.asset.assetId;
          await note(shielded.signature, `${name}-shield-${amount}`);
          record.alice.push(`shield ${asset} ${amount} ${shielded.signature}`);
          add(run.expected.alice, asset, amount);
        }
        const coins = (await alice.vaultUtxos()).filter((utxo) => !utxo.spent && utxo.amount > 0n && utxo.assetId === assetId);
        const big = coins.find((utxo) => utxo.amount === 40n * unit)!;
        const one = await alice.vaultTransfer(bobAddress, 10n * unit, { inputs: [big] });
        await note(one.signature, `${name}-transfer-1-input`);
        record.alice.push(`sent ${asset} ${10n * unit} ${one.signature}`);
        record.bob.push(`received ${asset} ${10n * unit} ${one.signature}`);
        const pair = (await alice.vaultUtxos()).filter((utxo) => !utxo.spent && utxo.amount === 30n * unit && utxo.assetId === big.assetId);
        expect(pair, `${name}: two 30-unit coins`).toHaveLength(2);
        const two = await alice.vaultTransfer(bobAddress, 50n * unit, { inputs: pair });
        await note(two.signature, `${name}-transfer-2-inputs`);
        record.alice.push(`sent ${asset} ${50n * unit} ${two.signature}`);
        record.bob.push(`received ${asset} ${50n * unit} ${two.signature}`);
        const out = await alice.unshield({ asset, amount: 5n * unit, to: recipient });
        await note(out.signature, `${name}-unshield`);
        record.alice.push(`unshield ${asset} ${5n * unit} ${out.signature}`);
        add(run.expected.alice, asset, -65n * unit);
        add(run.expected.bob, asset, 60n * unit);
      }
      run.test2Coins = [...(await alice.vaultUtxos()), ...(await bob.vaultUtxos())];
      const aliceBalances = balancesOf(await alice.balances());
      const bobBalances = balancesOf(await bob.balances());
      const aliceHistory = historyOf(await alice.history());
      const bobHistory = historyOf(await bob.history());
      const recipientSol = await run.conn.client.solanaRpc.getBalance(recipient, { commitment: "confirmed" }).send();
      const restored = { alice: await open(run.m.alice, { conn }), bob: await open(run.m.bob, { conn }) };
      const recovery = { alice: await restored.alice.recover(), bob: await restored.bob.recover() };
      const recovered = {
        alice: { balances: balancesOf(await restored.alice.balances()), history: historyOf(await restored.alice.history()) },
        bob: { balances: balancesOf(await restored.bob.balances()), history: historyOf(await restored.bob.history()) },
      };
      await writeFile(
        join(EVIDENCE_DIR, "indexer-off.json"),
        json({ stoppedIndexerProcesses: pids.length, indexerRefusesConnections: refused, record, expected: { alice: expectedOf(run.expected.alice), bob: expectedOf(run.expected.bob) }, live: { alice: { balances: aliceBalances, history: aliceHistory }, bob: { balances: bobBalances, history: bobHistory } }, recovered, recoveredVaultUtxos: { alice: recovery.alice.vault.length, bob: recovery.bob.vault.length }, unshieldRecipientLamports: recipientSol.value }),
      );
      expect(aliceBalances, "alice's balances").toEqual(expectedOf(run.expected.alice));
      expect(bobBalances, "bob's balances").toEqual(expectedOf(run.expected.bob));
      expect(aliceHistory, "alice's history").toEqual(record.alice);
      expect(bobHistory, "bob's history").toEqual(record.bob);
      expect(recovered.alice, "alice recovered").toEqual({ balances: aliceBalances, history: aliceHistory });
      expect(recovered.bob, "bob recovered").toEqual({ balances: bobBalances, history: bobHistory });
      expect(log.filter((entry) => entry.url.startsWith(indexerUrl)), "no request to the indexer").toEqual([]);
      return {
        actual: `Indexer stopped (${pids.length} process${pids.length === 1 ? "" : "es"} killed now; its URL refuses connections). Fresh wallets scanned to 0. ${landed.length} vault transactions landed: per asset two shields (40 and 30 units), a one-input transfer of 10, a two-input transfer of 50 and an unshield of 5. Balances: Alice ${aliceBalances.join(", ")}; Bob ${bobBalances.join(", ")} (both equal the record). Histories equal the record (${aliceHistory.length} and ${bobHistory.length} entries). Wallets recovered from each seed give the same balances and histories. The unshield recipient holds ${recipientSol.value} lamports.`,
        signatures: landed.map(ref),
        leakage: "Each transaction's public data as before; to the RPC: the reads classified in test 3.",
      };
    });
  });

  it("3 · requests with the indexer off", { timeout: 300_000 }, async () => {
    await run.report.run("3", async () => {
      const endpoints = endpointsFromEnv();
      const needles = [...(await seedNeedles(run.m.alice, run.alice)), ...(await seedNeedles(run.m.bob, run.bob))];
      for (const coin of run.test2Coins) needles.push(...(await coinNeedles(run.conn, coin)));
      const kinds = run.test2Log.map((request) => classify(request, endpoints, needles));
      const tally: Record<string, number> = {};
      for (const entry of kinds) tally[`${entry.kind}: ${entry.method}`] = (tally[`${entry.kind}: ${entry.method}`] ?? 0) + 1;
      const bad = kinds.filter((entry) => entry.kind === "indexer" || entry.kind === "other");
      const named = kinds.filter((entry) => entry.names.length > 0);
      // Control through the same detector: a request naming Alice's address, and one to the indexer.
      const planted = classify({ url: endpoints.solanaRpcUrl, method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [await run.alice.address()] }), loopback: true, at: Date.now() }, endpoints, needles);
      const indexerControl = classify({ url: endpoints.indexerUrl, method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getShieldedTransactionsByTags", params: {} }), loopback: true, at: Date.now() }, endpoints, needles);
      const statusChecks = run.test2Log.filter((request) => methodOf(request).method === "getSignatureStatuses");
      const ownStatusChecks = statusChecks.filter((request) => [...run.test2Signatures].some((signature) => request.body.includes(signature))).length;
      await writeFile(join(EVIDENCE_DIR, "requests.json"), json({ requests: kinds.length, tally, bad, named, needles: needles.length, control: { planted, indexerControl } }));
      expect(bad, "only standard RPC to the validator and the loopback prover").toEqual([]);
      expect(named, "no request names a wallet value").toEqual([]);
      expect(planted.names.length > 0 && indexerControl.kind === "indexer", "the control is reported").toBe(true);
      return {
        actual: `${kinds.length} requests in test 2: ${Object.entries(tally).sort(([a], [b]) => a.localeCompare(b)).map(([key, count]) => `${count} × ${key}`).join(", ")}. 0 to the indexer, 0 other. None but the finished transactions names any of ${needles.length} wallet values (keys, addresses and secrets of both seeds up to index 30, and the commitment, nullifier, nullifier PDA, R, one-time key and leaf index of each of their ${run.test2Coins.length} vault UTXOs); ${ownStatusChecks} of the ${statusChecks.length} status checks name a test 2 signature, as the rule allows. Control: a planted getAccountInfo of Alice's address is reported (${planted.names.join(", ")}); a request to the indexer URL is classed "indexer".`,
        signatures: [],
        leakage: "To the RPC: that a client read the whole tree, the tree account and the registry, plus each finished transaction and its status by signature. To the loopback prover: each spend's witness.",
      };
    });
  });

  it("4 · confirmation by signature status", { timeout: 1_200_000 }, async () => {
    await run.report.run("4", async () => {
      const alice = await open(run.m.alice);
      await alice.shield({ from: run.funder.signer, asset: SOL, amount: 20_000_000n }).then((sent) => capture(sent.signature, "4", "shield"));
      await alice.shield({ from: run.funder.signer, asset: SOL, amount: 20_000_000n }).then((sent) => capture(sent.signature, "4", "shield"));
      await alice.shield({ from: run.funder.signer, asset: SOL, amount: 20_000_000n }).then((sent) => capture(sent.signature, "4", "shield"));
      const bobAddress = await run.bob.address();
      const coins = () => alice.vaultUtxos().then((utxos) => utxos.filter((utxo) => !utxo.spent && utxo.amount === 20_000_000n));

      // (a) The normal case.
      const [coinA] = await coins();
      const sentA = await alice.vaultTransfer(bobAddress, 1_000_000n, { inputs: [coinA!] });
      const statusA = (await run.conn.client.solanaRpc.getSignatureStatuses([sentA.signature]).send()).value[0];
      const evidenceA = await capture(sentA.signature, "4", "a-normal");

      // (b) Every status request fails.
      let sends = 0;
      let statusRequests = 0;
      const server = await proxy(
        RPC_PROXY_PORT,
        endpointsFromEnv().solanaRpcUrl,
        (method) => {
          if (method === "sendTransaction") sends++;
          if (method === "getSignatureStatuses") statusRequests++;
        },
        (method) => (method === "getSignatureStatuses" ? { status: 503, body: JSON.stringify({ error: "status unavailable" }) } : undefined),
      );
      run.cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
      const proxied = await logged({ solanaRpcUrl: `http://127.0.0.1:${RPC_PROXY_PORT}` });
      const behind = await open(run.m.alice, { conn: proxied.conn });
      const [coinB] = (await behind.vaultUtxos()).filter((utxo) => !utxo.spent && utxo.amount === 20_000_000n);
      let unknown: unknown;
      try {
        await behind.vaultTransfer(bobAddress, 2_000_000n, { inputs: [coinB!] });
      } catch (error) {
        unknown = error;
      }
      const isUnknown = unknown instanceof B2Error && unknown.code === "CONFIRM_UNKNOWN";
      const signatureB = isUnknown ? ((unknown as B2Error).details?.["signature"] as string) : "";
      const sendsAfterFirst = sends;
      let again: unknown;
      try {
        await behind.vaultTransfer(bobAddress, 2_000_000n, { inputs: [coinB!] });
      } catch (error) {
        again = error;
      }
      const refusedAgain = again instanceof B2Error && again.code === "SPEND_PENDING";
      const pendingBefore = behind.transactionOutcome(signatureB);
      const synced = await behind.vaultUtxos();
      const outcome = behind.transactionOutcome(signatureB);
      const spentAfterSync = synced.find((utxo) => hex(utxo.utxoHash) === hex(coinB!.utxoHash))?.spent;
      const direct = signatureB ? (await run.conn.client.solanaRpc.getSignatureStatuses([signatureB as Signature], { searchTransactionHistory: true }).send()).value[0] : null;
      const evidenceB = signatureB ? await capture(signatureB, "4", "b-status-unknown") : undefined;

      // (c) Included and failed: a second spend of a coin, built before the first landed.
      const [coinC] = await coins();
      const first = await alice.prepareVaultTransfer(bobAddress, 1_000_000n, { inputs: [coinC!] });
      const second = await alice.prepareVaultTransfer(bobAddress, 1_000_000n, { inputs: [coinC!] });
      const sentFirst = await sendPreparedVault(run.conn, first);
      let failed: unknown;
      try {
        await sendPreparedVault(run.conn, second);
      } catch (error) {
        failed = error;
      }
      const reported = failed instanceof B2Error && failed.code === "SEND_FAILED" && failed.details?.["included"] === true;
      const signatureC = failed instanceof B2Error ? (failed.details?.["signature"] as string) : "";
      const evidenceFirst = await capture(sentFirst.signature, "4", "c-first");
      const evidenceC = signatureC ? await capture(signatureC, "4", "c-failed-on-chain") : undefined;
      await writeFile(
        join(EVIDENCE_DIR, "confirmation.json"),
        json({
          a: { signature: sentA.signature, returnedSlot: sentA.slot, statusSlot: statusA?.slot, err: statusA?.err ?? null },
          b: { error: unknown instanceof B2Error ? { code: unknown.code, details: unknown.details } : String(unknown), statusRequestsFailed: statusRequests, sendsAfterFirst, secondAttempt: again instanceof B2Error ? { code: again.code } : String(again), sendsTotal: sends, pendingBefore, outcomeAfterSync: outcome, spentAfterSync, directStatus: direct ? { slot: direct.slot, err: direct.err, confirmationStatus: direct.confirmationStatus } : null },
          c: failed instanceof B2Error ? { code: failed.code, details: failed.details } : String(failed),
        }),
      );
      expect(statusA?.slot, "(a) the returned slot is the status's").toBe(sentA.slot);
      expect(evidenceA.err).toBeNull();
      expect(isUnknown, `(b) CONFIRM_UNKNOWN: ${unknown instanceof Error ? unknown.message : String(unknown)}`).toBe(true);
      expect(refusedAgain, "(b) the second attempt is refused").toBe(true);
      expect(sends, "(b) one submission").toBe(1);
      expect(pendingBefore).toBe("pending");
      expect(outcome, "(b) the next sync shows it landed").toBe("landed");
      expect(spentAfterSync).toBe(true);
      expect(evidenceB, "(b) the transaction is on chain").toBeDefined();
      expect(evidenceB!.err).toBeNull();
      expect(reported, `(c) SEND_FAILED included: ${failed instanceof Error ? failed.message : String(failed)}`).toBe(true);
      expect(evidenceC?.err, "(c) failed on chain").not.toBeNull();
      return {
        actual: `(a) The spend returned slot ${sentA.slot}, the slot its signature status shows; it landed. (b) Behind a proxy answering every getSignatureStatuses with HTTP 503 (${statusRequests} refused): CONFIRM_UNKNOWN with the signature \`${signatureB.slice(0, 8)}…\`; a second attempt on the same coin was refused with SPEND_PENDING (${sends - sendsAfterFirst} more submissions); the next sync (still behind the proxy) read the signature in the tree listing: outcome "${outcome}", the coin spent; ${sends} sendTransaction in total. (c) A second spend of one coin, built before the first landed, was included and failed: SEND_FAILED with ${sanitize(programFailure((failed as B2Error).details?.["logs"] ? ((failed as B2Error).details!["logs"] as string[]).find((line) => / failed: /.test(line)) ?? "" : "", new Map()))} and its logs.`,
        signatures: [ref(evidenceA), ...(evidenceB ? [ref(evidenceB)] : []), ref(evidenceFirst), ...(evidenceC ? [ref(evidenceC)] : [])],
        leakage: "None beyond each transaction's public data; the failed one shows a spent nullifier again.",
      };
    });
  });

  it("5 · snapshot use", { timeout: 1_200_000 }, async () => {
    await run.report.run("5", async () => {
      const dir = await freshCache();
      run.snapshotFile = join(dir, "..", `${dir.split("/").at(-1)}-snapshot.json`);
      run.cleanups.push(() => rm(run.snapshotFile, { force: true }));
      const exported = await run.alice.exportMirror(run.snapshotFile);
      const payer = await B2Keys.fromMnemonic(freshMnemonics().carol);
      await airdrop(run.conn, payer.solanaAddress(0) as Address, 5n * LAMPORTS);
      const added: string[] = [];
      for (let count = 0; count < 100; count++) added.push(await treeDeposit(payer, 1000n));
      payer.destroy();
      const live = balancesOf(await run.alice.balances());

      const imported = await logged();
      const fresh = await open(run.m.alice, { conn: imported.conn });
      const startedImport = performance.now();
      const result = await fresh.importMirror(run.snapshotFile);
      const importMs = Math.round(performance.now() - startedImport);
      const importRequests = imported.log.length;
      const balances = balancesOf(await fresh.balances());

      const built = await logged();
      const builder = await open(run.m.alice, { conn: built.conn });
      const startedBuild = performance.now();
      const full = await builder.treeMirror.sync();
      const buildMs = Math.round(performance.now() - startedBuild);
      const buildRequests = built.log.length;
      const tally = (log: readonly NetworkRequest[]) => Object.entries(log.reduce<Record<string, number>>((out, entry) => ({ ...out, [methodOf(entry).method]: (out[methodOf(entry).method] ?? 0) + 1 }), {})).map(([method, count]) => `${count} × ${method}`).join(", ");
      run.costs["test5"] = { exported, behind: added.length, import: { ms: importMs, requests: importRequests, tally: tally(imported.log.slice(0, importRequests)), fetched: result.state.fetched }, fullBuild: { ms: buildMs, requests: buildRequests, tally: tally(built.log), transactions: full.counts.transactions } };
      await writeFile(join(EVIDENCE_DIR, "snapshot-use.json"), json({ ...(run.costs["test5"] as object), accepted: result.accepted, rejection: result.rejection?.message ?? null, roots: { utxo: [hex(result.state.utxo.mirrorRoot), hex(result.state.utxo.chainRoot)], nullifier: [hex(result.state.nullifier.mirrorRoot), hex(result.state.nullifier.chainRoot)] }, balances, live }));
      expect(result.accepted, result.rejection?.message ?? "").toBe(true);
      expect(result.state.status).toBe("match");
      expect(hex(result.state.utxo.mirrorRoot)).toBe(hex(result.state.utxo.chainRoot));
      expect(hex(result.state.nullifier.mirrorRoot)).toBe(hex(result.state.nullifier.chainRoot));
      expect(balances).toEqual(live);
      return {
        actual: `Exported ${exported.transactions} transactions (${exported.bytes} bytes); then ${added.length} proofless deposits were added. A fresh wallet from Alice's seed imported the file: accepted, ${result.state.fetched} transactions fetched to reach the tip; state root ${hex(result.state.utxo.mirrorRoot).slice(0, 16)}… and nullifier root ${hex(result.state.nullifier.mirrorRoot).slice(0, 16)}… equal the tree account's; balances ${balances.join(", ")} equal the live wallet's. Import: ${importRequests} requests in ${importMs} ms (${tally(imported.log.slice(0, importRequests))}); a full build of the same tip: ${buildRequests} requests in ${buildMs} ms (${tally(built.log)}).`,
        signatures: [],
        leakage: "The snapshot holds public chain data only (test 7).",
      };
    });
  });

  it("6 · snapshot attacks", { timeout: 1_800_000 }, async () => {
    await run.report.run("6", async () => {
      const text = await readFile(run.snapshotFile, "utf8");
      const snapshot = JSON.parse(text) as { utxoTree: { leaves: string[] }; listing: { signature: string; ok: boolean }[]; transactions: { signature: string; instructions: { data: string }[]; innerInstructions: { instructions: { data: string }[] }[] }[] };
      const live = balancesOf(await run.alice.balances());
      // A leaf of Alice's that a cached transaction carries in its instruction data.
      const coin = run.test2Coins.find((utxo) => utxo.amount > 0n)!;
      const leafHex = hex(coin.utxoHash);
      const holder = snapshot.transactions.findIndex((tx) => [...tx.instructions, ...tx.innerInstructions.flatMap((group) => group.instructions)].some((ix) => hex(base58.decode(ix.data)).includes(leafHex)));
      expect(holder, "a cached transaction holds the leaf").toBeGreaterThanOrEqual(0);
      const flipHex = (value: string) => `${value.slice(0, 63)}${((Number.parseInt(value[63]!, 16) ^ 1) & 15).toString(16)}`;
      const attacks: { name: string; file: string }[] = [];
      const write = async (name: string, body: string) => {
        const file = `${run.snapshotFile}.${name.replace(/\W+/g, "-")}`;
        await writeFile(file, body);
        run.cleanups.push(() => rm(file, { force: true }));
        attacks.push({ name, file });
      };
      {
        const copy = JSON.parse(text) as typeof snapshot;
        const at = copy.utxoTree.leaves.indexOf(leafHex);
        copy.utxoTree.leaves[at] = flipHex(copy.utxoTree.leaves[at]!);
        await write("one leaf changed", `${JSON.stringify(copy)}\n`);
      }
      {
        const copy = JSON.parse(text) as typeof snapshot;
        let places = 0;
        const flip = (data: string) => {
          const bytes = base58.decode(data);
          const at = Buffer.from(bytes).indexOf(Buffer.from(coin.utxoHash));
          if (at < 0) return data;
          bytes[at + 31] = bytes[at + 31]! ^ 1;
          places++;
          return base58.encode(bytes);
        };
        const tx = copy.transactions[holder]!;
        for (const ix of tx.instructions) ix.data = flip(ix.data);
        for (const group of tx.innerInstructions) for (const ix of group.instructions) ix.data = flip(ix.data);
        expect(places).toBeGreaterThan(0);
        await write("one transaction body altered", `${JSON.stringify(copy)}\n`);
      }
      {
        const copy = JSON.parse(text) as typeof snapshot;
        const removed = copy.transactions[holder]!.signature;
        copy.transactions.splice(holder, 1);
        copy.listing = copy.listing.filter((entry) => entry.signature !== removed);
        await write("one transaction removed", `${JSON.stringify(copy)}\n`);
      }
      await write("the file cut short", text.slice(0, Math.floor(text.length / 2)));

      const rows: { attack: string; accepted: boolean; code: string | null; reason: string; rebuilt: boolean; status: string; requests: number; balances: string[] }[] = [];
      for (const attack of attacks) {
        const { conn, log } = await logged();
        const victim = await open(run.m.alice, { conn });
        const result = await victim.importMirror(attack.file);
        const requests = log.length;
        const balances = balancesOf(await victim.balances());
        rows.push({ attack: attack.name, accepted: result.accepted, code: result.rejection?.code ?? null, reason: sanitize(result.rejection?.message ?? ""), rebuilt: result.state.rebuilt, status: result.state.status, requests, balances });
      }
      await writeFile(join(EVIDENCE_DIR, "snapshot-attacks.json"), json({ rows, live }));
      for (const row of rows) {
        expect(row.accepted, row.attack).toBe(false);
        expect(row.code, row.attack).toBe("SNAPSHOT_REJECTED");
        expect(row.rebuilt && row.status === "match", `${row.attack}: rebuilt from the chain`).toBe(true);
        expect(row.balances, `${row.attack}: balances`).toEqual(live);
      }
      return {
        actual: rows.map((row) => `${row.attack}: ${row.code} (${row.reason.replace(/^SNAPSHOT_REJECTED: /, "")}); rebuilt from the chain (${row.requests} requests), roots match, balances ${row.balances.join(", ")}.`).join(" "),
        signatures: [],
        leakage: "None: a rejected snapshot is discarded.",
      };
    });
  });

  it("7 · snapshot neutrality", { timeout: 600_000 }, async () => {
    await run.report.run("7", async () => {
      await run.alice.vaultUtxos();
      await run.bob.vaultUtxos();
      const dir = await freshCache();
      const files = { alice: join(dir, "alice.json"), bob: join(dir, "bob.json") };
      await run.alice.exportMirror(files.alice);
      await run.bob.exportMirror(files.bob);
      const texts = { alice: await readFile(files.alice, "utf8"), bob: await readFile(files.bob, "utf8") };
      const hashes = { alice: sha256(texts.alice), bob: sha256(texts.bob) };
      const needles = [...(await seedNeedles(run.m.alice, run.alice)), ...(await seedNeedles(run.m.bob, run.bob))];
      const inFiles = { alice: found(texts.alice, needles), bob: found(texts.bob, needles) };
      // Control through the same detector: Alice's address planted in a copy.
      const planted = texts.alice.replace('"listing":[', `"listing":[{"signature":"${await run.alice.address()}","ok":false,"slot":"0"},`);
      const control = found(planted, needles);
      await writeFile(join(EVIDENCE_DIR, "snapshot-neutrality.json"), json({ hashes, bytes: { alice: texts.alice.length, bob: texts.bob.length }, needles: needles.length, inFiles, control }));
      expect(hashes.alice).toBe(hashes.bob);
      expect(inFiles).toEqual({ alice: [], bob: [] });
      expect(control).toContain("address");
      return {
        actual: `Alice and Bob (different seeds, both holding vault UTXOs) exported at the same position: sha256 ${hashes.alice.slice(0, 16)}… for both (${texts.alice.length} bytes). Neither file holds any of ${needles.length} values: each seed's address, address viewing key, claim, view material and secret, and the Solana address, viewing key and secret, and vault secret of every index up to 30, and the mnemonic. Control: the address planted in a copy is reported.`,
        signatures: [],
        leakage: "A snapshot shows what the chain shows: every tree transaction. The exporter is not in it.",
      };
    });
  });

  it("8 · costs (evidence)", { timeout: 1_200_000 }, async () => {
    await run.report.run("8", async () => {
      const dir = await freshCache();
      const file = join(dir, "tip.json");
      const exported = await run.alice.exportMirror(file);
      const built = await logged();
      const builder = await open(run.m.alice, { conn: built.conn });
      let started = performance.now();
      const full = await builder.treeMirror.sync();
      const buildMs = Math.round(performance.now() - started);
      const imported = await logged();
      const importer = await open(run.m.alice, { conn: imported.conn });
      started = performance.now();
      const result = await importer.importMirror(file);
      const importMs = Math.round(performance.now() - started);
      const fileBytes = (await stat(file)).size;
      const costs = {
        fullBuild: { ms: buildMs, requests: built.log.length, transactions: full.counts.transactions },
        importAtTip: { ms: importMs, requests: imported.log.length, accepted: result.accepted, fetched: result.state.fetched },
        importWith100New: (run.costs["test5"] as { import?: unknown } | undefined)?.import ?? null,
        file: { bytes: fileBytes, transactions: exported.transactions, bytesPerTransaction: Math.round(fileBytes / exported.transactions) },
      };
      await writeFile(join(EVIDENCE_DIR, "costs.json"), json(costs));
      expect(result.accepted).toBe(true);
      const with100 = costs.importWith100New as { ms: number; requests: number } | null;
      return {
        actual: `At ${full.counts.transactions} tree transactions: full build ${buildMs} ms, ${built.log.length} requests; snapshot import at the same tip ${importMs} ms, ${imported.log.length} requests (${result.state.fetched} fetched)${with100 ? `; import 100 transactions behind the tip (test 5): ${with100.ms} ms, ${with100.requests} requests` : ""}. Snapshot ${fileBytes} bytes for ${exported.transactions} transactions: ${costs.file.bytesPerTransaction} bytes per transaction. One sample each.`,
        signatures: [],
        leakage: "Public: request counts and sizes.",
      };
    });
  });

  it("10 · lying RPC on the RPC-only path", { timeout: 600_000 }, async () => {
    await run.report.run("10", async () => {
      const m = freshMnemonics();
      const alice = await open(m.alice);
      const payee = await run.bob.address();
      const shielded = await alice.shield({ from: run.funder.signer, asset: SOL, amount: 20_000_000n });
      const shieldEvidence = await capture(shielded.signature, "10", "shield");
      const coin = (await alice.vaultUtxos()).find((utxo) => !utxo.spent && utxo.amount > 0n)!;
      let flipped = 0;
      const flip = (data: string) => {
        const bytes = base58.decode(data);
        const at = Buffer.from(bytes).indexOf(Buffer.from(coin.utxoHash));
        if (at < 0) return data;
        bytes[at + 31] = bytes[at + 31]! ^ 1;
        flipped++;
        return base58.encode(bytes);
      };
      let sends = 0;
      const upstream = endpointsFromEnv().solanaRpcUrl;
      const server = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", async () => {
          const body = Buffer.concat(chunks).toString("utf8");
          let method = "";
          try {
            method = (JSON.parse(body) as { method?: string }).method ?? "";
          } catch {
            // not JSON-RPC
          }
          if (method === "sendTransaction") sends++;
          const answer = await fetch(upstream, { method: "POST", headers: { "content-type": "application/json" }, body });
          let text = await answer.text();
          if (method === "getTransaction" && body.includes(shielded.signature)) {
            const parsed = JSON.parse(text) as { result?: { transaction: { message: { instructions: { data: string }[] } }; meta: { innerInstructions: { instructions: { data: string }[] }[] } } };
            if (parsed.result) {
              for (const ix of parsed.result.transaction.message.instructions) ix.data = flip(ix.data);
              for (const group of parsed.result.meta.innerInstructions ?? []) for (const ix of group.instructions) ix.data = flip(ix.data);
              text = JSON.stringify(parsed);
            }
          }
          response.writeHead(answer.status, { "content-type": "application/json" });
          response.end(text);
        });
      });
      await new Promise<void>((resolve) => server.listen(RPC_PROXY_PORT + 1, "127.0.0.1", resolve));
      run.cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
      const proxied = await logged({ solanaRpcUrl: `http://127.0.0.1:${RPC_PROXY_PORT + 1}` });
      const victim = await open(m.alice, { conn: proxied.conn });
      const outcomes: string[] = [];
      for (const step of [() => victim.vaultUtxos(), () => victim.vaultTransfer(payee, 1_000_000n, { inputs: [coin] })]) {
        try {
          await step();
          outcomes.push("no error");
        } catch (error) {
          outcomes.push(error instanceof B2Error ? error.code : String(error));
        }
      }
      await writeFile(join(EVIDENCE_DIR, "lying-rpc.json"), json({ target: shielded.signature, flippedOccurrences: flipped, outcomes, sendsThroughProxy: sends }));
      expect(flipped, "the proxy altered the transaction").toBeGreaterThan(0);
      expect(outcomes[0], "the first sync").toBe("MIRROR_MISMATCH");
      expect(outcomes[1], "a spend after it").toBe("MIRROR_MISMATCH");
      expect(sends, "nothing sent").toBe(0);
      return {
        actual: `A proxy flipped one byte of the shield's output commitment in ${flipped} places of its getTransaction response (\`${shielded.signature.slice(0, 8)}…\`). A fresh wallet's first sync (a scan) ended in ${outcomes[0]} after one rebuild; a transfer of the coin then ended in ${outcomes[1]}; ${sends} sendTransaction through the proxy.`,
        signatures: [ref(shieldEvidence)],
        leakage: "None: nothing was sent.",
      };
    });
  });

  it("11 · freshness on the RPC-only path", { timeout: 900_000 }, async () => {
    await run.report.run("11", async () => {
      const m = freshMnemonics();
      const { conn, log } = await logged();
      const alice = await open(m.alice, { conn });
      const shielded = await alice.shield({ from: run.funder.signer, asset: SOL, amount: 20_000_000n });
      await capture(shielded.signature, "11", "shield");
      const coin = (await alice.vaultUtxos()).find((utxo) => !utxo.spent && utxo.amount > 0n)!;
      const payer = await B2Keys.fromMnemonic(freshMnemonics().carol);
      await airdrop(run.conn, payer.solanaAddress(0) as Address, 2n * LAMPORTS);
      for (let count = 0; count < 50; count++) await treeDeposit(payer, 1000n);
      payer.destroy();
      const from = log.length;
      const prepared = await alice.prepareVaultTransfer(await run.bob.address(), 1_000_000n, { inputs: [coin] });
      const fetchedDuringBuild = log.slice(from).filter((entry) => methodOf(entry).method === "getTransaction").length;
      const account = (await run.conn.client.solanaRpc.getAccountInfo(run.conn.client.tree, { encoding: "base64", commitment: "confirmed" }).send()).value!;
      const cursor = Buffer.from(account.data[0], "base64").readUInt16LE(72 + 40);
      const used = proofRootsOf(prepared.transact)!;
      const sent = await sendPreparedVault(conn, prepared);
      const evidence = await capture(sent.signature, "11", "after-50-new");
      await writeFile(join(EVIDENCE_DIR, "freshness.json"), json({ fetchedDuringBuild, rootIndexUsed: used.utxoRootIndex, cursorAtBuild: cursor, signature: sent.signature }));
      expect(fetchedDuringBuild, "the build fetched the 50 new transactions").toBeGreaterThanOrEqual(50);
      expect(used.utxoRootIndex, "newest history entry").toBe(cursor);
      expect(evidence.err).toBeNull();
      return {
        actual: `After a scan, 50 proofless deposits were added; the spend's build synced again and fetched ${fetchedDuringBuild} new transactions, proved against state-root history index ${used.utxoRootIndex}, the newest at build time (cursor ${cursor}), and landed.`,
        signatures: [ref(evidence)],
        leakage: "None beyond the transaction's public data.",
      };
    });
  });

  it("9 · mainnet replay", { timeout: 1_500_000 }, async () => {
    await run.report.run("9", async () => {
      const output = join(EVIDENCE_DIR, "mainnet-replay.json");
      const { stdout } = await execFileAsync("pgrep", ["-f", "scripts/mainnet-mirror.ts"]).catch(() => ({ stdout: "" }));
      const background = stdout.trim().split("\n").filter(Boolean).length > 0;
      if (background) {
        await writeFile(output, await readFile(MAINNET_PROGRESS, "utf8"));
      } else {
        await execFileAsync(process.execPath, [join(ROOT, "scripts", "mainnet-mirror.ts"), output, "1200"], { cwd: ROOT, timeout: 1_400_000, maxBuffer: 64 * 1024 * 1024 }).catch((error: unknown) => run.notMeasured.push(`test 9 replay script: ${sanitize(String(error)).slice(0, 200)}`));
      }
      const result = JSON.parse(await readFile(output, "utf8")) as {
        state: string;
        stoppedBecause: string | null;
        elapsedSeconds: number;
        listing: { signatures: number; successful: number; complete: boolean };
        replayed: { transactions: number; of: number; lastSlot: string | null };
        mirror: { status: string; detail: string; utxo: Record<string, unknown>; nullifier: Record<string, unknown>; counts: Record<string, unknown> } | null;
        lastMatch: { utxoRoot: string; nullifierRoot: string; slot: string | null } | null;
        spentCheck: { reportedSpent: boolean; inTree: boolean; queueSeq: string; appliedThroughIndex: string; nullifier: string; control: { reportedSpent: boolean } } | null;
        failures: unknown[];
      };
      const progress = `${result.replayed.transactions} of ${result.replayed.of} successful tree transactions replayed (listing ${result.listing.complete ? "complete" : "incomplete"}, ${result.listing.signatures} signatures), ${background ? "the background replay still running" : `stopped: ${result.stoppedBecause}`} after ${result.elapsedSeconds} s`;
      const complete = result.mirror?.status === "match" && result.replayed.transactions === result.replayed.of && result.listing.complete;
      const spent = result.spentCheck?.reportedSpent === true && result.spentCheck.inTree && result.spentCheck.control.reportedSpent === false;
      if (!complete || !spent) {
        return {
          status: "blocked",
          actual: `not run: the replay has not finished. ${progress}; mirror ${result.mirror ? `${result.mirror.status} (${sanitize(result.mirror.detail).slice(0, 200)})` : "not compared yet"}. Last matching root: ${result.lastMatch ? `state ${result.lastMatch.utxoRoot.slice(0, 16)}…, nullifier ${result.lastMatch.nullifierRoot.slice(0, 16)}…` : "none yet (the account keeps only its latest roots, so roots are compared once the replay reaches the tip)"}. ${result.failures.length} failures recorded.`,
          signatures: [],
          leakage: "None: read-only, no keys.",
        };
      }
      return {
        actual: `${progress}. Both roots equal the tree account's: state ${String(result.mirror!.utxo["chainRoot"]).slice(0, 16)}…, nullifier ${String(result.mirror!.nullifier["chainRoot"]).slice(0, 16)}… after ${String(result.mirror!.counts["batchUpdates"])} batch updates. Nullifier ${result.spentCheck!.nullifier.slice(0, 16)}… (queue position ${result.spentCheck!.queueSeq}, applied through index ${result.spentCheck!.appliedThroughIndex}) is reported spent and in the nullifier tree; an unseen value is reported unspent.`,
        signatures: [],
        leakage: "None: read-only, no keys.",
      };
    });
  });
});
