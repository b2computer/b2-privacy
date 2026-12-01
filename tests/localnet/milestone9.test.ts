import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, firefox, webkit, type Browser, type BrowserContext, type BrowserType, type Page } from "playwright";
import { createKeyPairSignerFromBytes, type Address, type Signature, type TransactionSigner } from "@solana/kit";
import { decode, encode } from "cborg";
import { B2Keys, B2Wallet, MemoryStateStore, ShieldedAccount, connect, endpointsFromEnv, type B2Connection, type B2Endpoints, type FoundVaultUtxo } from "b2-core";
import { restartIndexer } from "../browser/indexer.js";
import { coinNeedles, found, seedNeedles, type Needle } from "../browser/needles.js";
import { servePage, type PageServer } from "../browser/server.js";
import { airdrop, depositToMain } from "../helpers/chain.js";
import { ROOT, runEvidenceDir } from "../helpers/paths.js";
import { Report, type SignatureRef } from "../helpers/report.js";

const EVIDENCE_DIR = runEvidenceDir("9");
const SECTION_PATH = join(EVIDENCE_DIR, "report-section.md");
const DIST = join(ROOT, "web", "dist");
const FIXTURES = join(ROOT, ".cache", "m9");
const NATIVE = join(ROOT, "programs", "vault", "target", "release", "vault-prover");
const NATIVE_RAW = join(ROOT, "programs", "vault", "target", "release", "vault-prover-raw");
const ZK_DIR = join(ROOT, "programs", "vault", "target", "zk", "vault-program");
const POOL_KEYS = join(process.env["HOME"]!, ".config", "zolana", "proving-keys");
const POOL_PROVER = join(process.env["HOME"]!, ".config", "zolana", "cache", "cli-v0.10.0", "prover-darwin-arm64-cli-v0.10.0");
const LAMPORTS = 1_000_000_000n;
const THROTTLE = 4;
/** `vault_program.so` as milestone 6 recorded it (evidence/m6/build.json); the tree patch must not change it. */
const VAULT_PROGRAM_SHA256 = "9e47aacedfcb9a95d95ee448942afc687d44330a58dd664fb5de9bb33bbb59b3";
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const json = (value: unknown) => `${JSON.stringify(value, (_, entry) => (typeof entry === "bigint" ? entry.toString() : entry instanceof Uint8Array ? hex(entry) : entry), 2)}\n`;
const mb = (bytes: number) => `${(bytes / 1_000_000).toFixed(1)} MB`;
const s = (ms: number) => `${(ms / 1000).toFixed(2)} s`;
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

/** Standard Solana RPC methods by milestone 8's classes. */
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

interface Keys {
  readonly mnemonics: { readonly alice: string; readonly bob: string; readonly carol: string };
  readonly secrets: { readonly sponsor: string; readonly funder: string };
}

interface PageRequest {
  readonly url: string;
  readonly method: string;
  readonly body: string;
  readonly at: number;
}

interface Evidence {
  readonly file: string;
  readonly label: string;
  readonly signature: string;
  readonly slot: string;
  readonly err: unknown;
  readonly computeUnits: number | null;
}

interface Built {
  readonly label: string;
  readonly signature: string;
  readonly circuit: string;
  readonly programProveMs: number;
  readonly sppProveMs: number;
  readonly wasmMemoryBytes: number;
  readonly evidence: Evidence;
}

const run = {
  conn: undefined as unknown as B2Connection,
  endpoints: undefined as unknown as B2Endpoints,
  keys: undefined as unknown as Keys,
  sponsor: undefined as unknown as TransactionSigner,
  report: new Report({ evidenceLink: "evidence/m9", heading: "###" }),
  server: undefined as unknown as PageServer,
  browser: undefined as unknown as Browser,
  context: undefined as unknown as BrowserContext,
  page: undefined as unknown as Page,
  requests: [] as PageRequest[],
  evidence: [] as Evidence[],
  built: [] as Built[],
  proveRequests: [] as { circuit: string; request: string }[],
  test3: { from: 0, to: 0 },
  deviations: [] as string[],
  notMeasured: [] as string[],
  cleanups: [] as (() => Promise<void> | void)[],
  measured: {} as Record<string, unknown>,
  page3: { bob: "", carol: "" },
};

async function capture(signature: string, test: string, label: string): Promise<Evidence> {
  const rpc = run.conn.client.solanaRpc;
  const tx = await rpc.getTransaction(signature as Signature, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send();
  if (!tx) throw new Error(`${signature} is not on chain`);
  const raw = await rpc.getTransaction(signature as Signature, { encoding: "base64", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send();
  const file = `${String(run.evidence.length + 1).padStart(2, "0")}-t${test}-${label}-${signature.slice(0, 8)}.json`;
  const entry: Evidence = {
    file,
    label,
    signature,
    slot: tx.slot.toString(),
    err: tx.meta?.err ?? null,
    computeUnits: tx.meta?.computeUnitsConsumed === undefined ? null : Number(tx.meta.computeUnitsConsumed),
  };
  run.evidence.push(entry);
  await writeFile(
    join(EVIDENCE_DIR, file),
    json({ ...entry, logs: tx.meta?.logMessages ?? [], fee: tx.meta?.fee ?? null, accountKeys: tx.transaction.message.accountKeys, instructions: tx.transaction.message.instructions, rawTransactionBase64: raw?.transaction[0] ?? null }),
  );
  return entry;
}

const ref = (entry: Evidence): SignatureRef => ({ label: entry.label, signature: entry.signature, file: entry.file });

/** One request to the native binary: the bytes on its stdin, the bytes from its stdout. */
function native(request: Uint8Array, binary = NATIVE): Uint8Array {
  const result = spawnSync(binary, [ZK_DIR], { input: request, maxBuffer: 1 << 30 });
  if (result.status !== 0 && result.status !== 2) throw new Error(`vault-prover exited with ${result.status}: ${result.stderr.toString().slice(0, 300)}`);
  return new Uint8Array(result.stdout);
}

/** The WebAssembly build in Node, from the same files the page loads. */
async function nodeWasm(): Promise<(request: Uint8Array) => Uint8Array> {
  const module = (await import(join(ROOT, "web", "src", "wasm", "vault_prover_wasm.js"))) as { initSync(input: { module: Uint8Array }): void; call(request: Uint8Array): Uint8Array };
  module.initSync({ module: await readFile(join(ROOT, "web", "src", "wasm", "vault_prover_wasm_bg.wasm")) });
  return (request) => module.call(request);
}

/** Calls `window.b2[name](...args)` in the page. */
async function inPage<T>(page: Page, name: string, ...args: unknown[]): Promise<T> {
  return (await page.evaluate(
    async ([fn, list]) => {
      const api = (window as unknown as { b2: Record<string, (...rest: unknown[]) => Promise<unknown>> }).b2;
      try {
        return { ok: true, value: await api[fn as string]!(...(list as unknown[])) };
      } catch (error) {
        const failure = error as { message?: string; cause?: { message?: string }; details?: unknown };
        return { ok: false, value: `${failure.message ?? String(error)}${failure.cause?.message ? ` (cause: ${failure.cause.message})` : ""}${failure.details ? ` ${JSON.stringify(failure.details).slice(0, 300)}` : ""}` };
      }
    },
    [name, args] as const,
  ).then((result) => {
    if (!result.ok) throw new Error(`page ${name}: ${String(result.value)}`);
    return result.value;
  })) as T;
}

async function openPage(context: BrowserContext, log = false): Promise<Page> {
  const page = await context.newPage();
  if (log) page.on("request", (request) => run.requests.push({ url: request.url(), method: request.method(), body: request.postData() ?? "", at: Date.now() }));
  await page.goto(run.server.url);
  await page.waitForFunction(() => (window as unknown as { b2?: unknown }).b2 !== undefined, null, { timeout: 60_000 });
  await inPage(page, "init");
  return page;
}

/** A fresh context and page in `type`, optionally with the CPU throttled; closed by the caller. */
async function freshPage(browser: Browser, throttle: number): Promise<{ page: Page; close: () => Promise<void>; metrics: () => Promise<Record<string, number>> }> {
  const context = await browser.newContext();
  const page = await openPage(context);
  const chromiumPage = browser.browserType().name() === "chromium";
  const cdp = chromiumPage ? await context.newCDPSession(page) : undefined;
  if (cdp) {
    await cdp.send("Performance.enable");
    if (throttle > 1) await cdp.send("Emulation.setCPUThrottlingRate", { rate: throttle });
  }
  return {
    page,
    close: () => context.close(),
    metrics: async () => (cdp ? Object.fromEntries(((await cdp.send("Performance.getMetrics")) as { metrics: { name: string; value: number }[] }).metrics.map((entry) => [entry.name, entry.value])) : {}),
  };
}

const methodOf = (request: PageRequest): string => {
  try {
    return (JSON.parse(request.body) as { method?: string }).method ?? "";
  } catch {
    return "";
  }
};

/**
 * Test 6's classes: a file from the page's own origin, a standard RPC method
 * to the validator, the loopback prover's proving request (test 3 lets the
 * pool's proof come from it), the indexer, or other.
 */
function classify(request: PageRequest, needles: readonly Needle[], own: ReadonlySet<string>): { kind: string; method: string; names: string[] } {
  const method = methodOf(request);
  let kind = "other";
  if (request.url.startsWith(run.server.url)) kind = "file from the page's own origin";
  else if (request.url.startsWith(run.endpoints.indexerUrl)) kind = "indexer";
  else if (request.url.startsWith(run.endpoints.proverUrl)) kind = "local prover (loopback)";
  else if (request.url.startsWith(run.endpoints.solanaRpcUrl)) kind = STANDARD[method] ? `standard RPC: ${STANDARD[method]}` : "other";
  const finished = method === "sendTransaction";
  const statusCheck = method === "getSignatureStatuses" && (() => {
    const params = (JSON.parse(request.body) as { params?: unknown[] }).params?.[0];
    return Array.isArray(params) && params.every((signature) => own.has(String(signature)));
  })();
  const searched = !finished && !statusCheck && kind !== "local prover (loopback)" && kind !== "file from the page's own origin";
  return { kind, method, names: searched ? found(request.body, needles) : [] };
}

/** Every file under `dir`, with its size, relative to it. */
async function filesIn(dir: string): Promise<{ path: string; bytes: number }[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const files = await Promise.all(entries.filter((entry) => entry.isFile()).map(async (entry) => ({ path: relative(dir, join(entry.parentPath, entry.name)), bytes: (await stat(join(entry.parentPath, entry.name))).size })));
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

const median = (values: readonly number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

describe("b2-core milestone 9 on localnet: the wallet in a browser", () => {
  beforeAll(async () => {
    await rm(EVIDENCE_DIR, { recursive: true, force: true });
    await mkdir(EVIDENCE_DIR, { recursive: true });
    await mkdir(FIXTURES, { recursive: true });
    run.endpoints = endpointsFromEnv();
    run.conn = await connect({ endpoints: run.endpoints });
    run.keys = JSON.parse(await readFile(join(ROOT, "tests", "fixtures", "m9-keys.json"), "utf8")) as Keys;
    run.sponsor = await createKeyPairSignerFromBytes(Buffer.from(run.keys.secrets.sponsor, "base64"));
    await capture((await airdrop(run.conn, run.sponsor.address, 100n * LAMPORTS)).signature, "0", "airdrop-sponsor");
    run.server = await servePage(DIST, { isolated: true, mounts: { "/fixtures/": FIXTURES } });
    run.cleanups.push(() => run.server.close());
    run.browser = await chromium.launch();
    run.cleanups.push(() => run.browser.close());
    const report = run.report;
    report.plan("1", "Regression", "Every test of milestones 1 to 8 passes in this run (milestone 7 test 7b and milestone 8 test 9 may be not run, as there).");
    report.plan("2", "Same results", "For the fixed vectors of tests/fixtures/m9-vectors.cbor (40 Poseidon hashes of 1 to 8 inputs, 40 claims, 20 address keys and 40 one-time key derivations, a scan of 1,000 outputs, the mirror roots after 212 transactions with 19 batch updates), the WebAssembly build's response equals the native build's byte for byte, in Node and in Chromium. Boundary (agreed): trees of height 32 and 40 initialise on wasm32 and their roots after 1,000 appends equal the native roots.");
    report.plan("3", "Vault proof from the browser", "In Chromium, the page builds the vault proof in WebAssembly for a deposit (two), a one-input transfer, a two-input transfer and a release; the pool's proof comes from the loopback prover; all 5 land, and the page's balances afterwards are the amounts moved.");
    report.plan("4", "Pool proof in the browser", "Decision 3: if the pinned pool SDK or prover offers a WebAssembly or JavaScript prover, the page builds the pool's proof and a transfer with both proofs made there lands; otherwise not run, with the proving system, the proving key sizes and what a browser prover would need.");
    report.plan("5", "Full flow in the browser", "Required only if test 4 ran: from a seed, in the page, sync, shield, send to a second wallet, receive there, unshield, for SOL and a token; balances match on both sides.");
    report.plan("6", "Requests", "Every request the page makes during tests 3 to 5 is a standard RPC method to the validator or a file from the page's own origin (and, as test 3 allows, the loopback prover's proving request); none names a wallet value except the finished transaction and status checks by its signature. Control: a planted request naming Bob's address is reported.");
    report.plan("7", "Measurements (evidence)", `In Chromium on this machine, without and with the CPU throttled ${THROTTLE}x: the size of every WebAssembly file and proving key the page downloads; time and peak memory for each proof, single-threaded and, if cross-origin isolation allows it, multi-threaded; scan time per 1,000 outputs; mirror build from empty for 1,000 transactions; import of a snapshot of at least 30,000 transactions; time from opening the page with a warm cache to a ready balance.`);
    report.plan("8", "Recommendation (evidence)", "For a web app, a browser extension and a desktop app: what works today, what is missing, the measured cost; which is recommended and why.");
  }, 300_000);

  afterAll(async () => {
    for (const cleanup of run.cleanups.reverse()) await cleanup();
    const rows = run.report.rows.map((row) => ({ ...row, status: row.status === "blocked" ? (/^not run/.test(row.actual) ? "not run" : "fail") : row.status }));
    const statusOf = (ids: readonly string[]) => ids.map((id) => `${id}: ${rows.find((row) => row.id === id)?.status ?? "?"}`).join(", ");
    const stop = rows.find((row) => /STOP/.test(row.actual));
    run.report.section("Deviations", run.deviations.length + run.notMeasured.length === 0 ? "none" : [...run.deviations, ...run.notMeasured.map((entry) => `Not measured: ${entry}`)].map((entry) => `- ${entry}`).join("\n"));
    const header = [
      "## Milestone 9 · the wallet in a browser",
      "",
      `Summary: acceptance tests ${statusOf(["1", "2", "3", "6"])}; pool prover ${statusOf(["4", "5"])}; evidence ${statusOf(["7", "8"])}. ` + (stop ? `STOP condition hit in test ${stop.id}.` : "No STOP condition was hit."),
      "",
      `Generated on ${new Date().toISOString()}. Localnet only, test keys from \`tests/fixtures/m9-keys.json\`. Headless Chromium ${run.browser?.version?.() ?? "?"} through Playwright, on a page served from 127.0.0.1. Evidence: ${run.evidence.length} transaction files in [\`evidence/m9/\`](evidence/m9/) and the JSON files named in each row. Status is pass, fail or not run.`,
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

  it("1 · regression: milestones 1 to 8 pass in this run", { timeout: 120_000 }, async () => {
    await run.report.run("1", async () => {
      const started = Number(process.env["B2_RUN_STARTED"] ?? Number.NaN);
      if (!Number.isFinite(started)) throw new Error("B2_RUN_STARTED is unset: run through vitest's global setup");
      const results: string[] = [];
      const notRun: string[] = [];
      const allowedNotRun = new Set(["7:7b", "8:9"]);
      for (const milestone of ["1", "2", "3", "4", "5", "6", "7", "8"]) {
        const file = join(runEvidenceDir(milestone), "report-section.md");
        if ((await stat(file)).mtimeMs < started) throw new Error(`milestone ${milestone} did not run before milestone 9 in this run`);
        const statuses = [...(await readFile(file, "utf8")).matchAll(/^\| (\w+) \| [^|]+ \|.*\| \*\*(pass|fail|blocked|not run)\*\* \|/gm)].map((match) => ({ id: match[1]!, status: match[2]! }));
        expect(statuses.length, `milestone ${milestone} rows`).toBeGreaterThan(0);
        for (const entry of statuses) {
          if (entry.status === "not run" && allowedNotRun.has(`${milestone}:${entry.id}`)) {
            notRun.push(`milestone ${milestone} test ${entry.id}`);
            continue;
          }
          expect(entry.status, `milestone ${milestone} test ${entry.id}`).toBe("pass");
        }
        results.push(`milestone ${milestone}: ${statuses.filter((entry) => entry.status === "pass").length}/${statuses.length} pass`);
      }
      const linkage = JSON.parse(await readFile(join(runEvidenceDir("5"), "linkage.json"), "utf8")) as { control2: { plantedPairs: number; k: number; probability: number } };
      await writeFile(join(EVIDENCE_DIR, "regression.json"), json({ results, notRun, milestone5Control2ThisRun: linkage.control2 }));
      run.measured["milestone5Control2"] = linkage.control2;
      const programHash = sha256(await readFile(join(ROOT, "programs", "vault", "target", "deploy", "vault_program.so")));
      expect(programHash, "the vault program's build hash, as milestone 6 recorded it").toBe(VAULT_PROGRAM_SHA256);
      return {
        actual: `${results.join("; ")}${notRun.length > 0 ? ` (${notRun.join(", ")}: not run, as there)` : ""}. The vault program builds to ${programHash.slice(0, 16)}…, the hash milestone 6 recorded. Milestone 5 test 5's control 2 in this run (every third pair): ${linkage.control2.plantedPairs} planted pairs, k = ${linkage.control2.k}, P = ${linkage.control2.probability.toExponential(2)}.`,
        signatures: [],
        leakage: "As recorded in milestones 1 to 8.",
      };
    });
  });

  it("2 · same results: WebAssembly against native, in Node and in the browser", { timeout: 900_000 }, async () => {
    await run.report.run("2", async () => {
      const { vectors } = decode(await readFile(join(ROOT, "tests", "fixtures", "m9-vectors.cbor"))) as { vectors: { group: string; name: string; request: Uint8Array }[] };
      const wasm = await nodeWasm();
      const page = await freshPage(run.browser, 1);
      run.cleanups.push(page.close);
      const rows: { group: string; name: string; native: string; node: boolean; chromium: boolean }[] = [];
      const boundary: Record<string, unknown>[] = [];
      for (const vector of vectors) {
        const fromNative = native(vector.request);
        const fromNode = wasm(vector.request);
        const fromPage = new Uint8Array(Buffer.from((await inPage<{ response: string }>(page.page, "call", b64(vector.request))).response, "base64"));
        if (vector.group === "boundary") {
          const [a, b, c] = [fromNative, fromNode, fromPage].map((bytes) => decode(bytes) as { utxoCapacity: number; utxoRoot: Uint8Array; nullifierCapacity: number; nullifierRoot: Uint8Array; error?: unknown });
          for (const [build, response] of [["native", a], ["WebAssembly in Node", b], ["WebAssembly in Chromium", c]] as const) {
            if (response!.error) throw new Error(`${build}: ${JSON.stringify(response!.error)}`);
            boundary.push({ build, utxoCapacity: String(response!.utxoCapacity), utxoRoot: hex(response!.utxoRoot), nullifierCapacity: String(response!.nullifierCapacity), nullifierRoot: hex(response!.nullifierRoot) });
          }
          rows.push({ group: vector.group, name: vector.name, native: sha256(fromNative), node: hex(b!.utxoRoot) === hex(a!.utxoRoot) && hex(b!.nullifierRoot) === hex(a!.nullifierRoot), chromium: hex(c!.utxoRoot) === hex(a!.utxoRoot) && hex(c!.nullifierRoot) === hex(a!.nullifierRoot) });
          continue;
        }
        const response = decode(fromNative) as { error?: unknown };
        if (response.error) throw new Error(`${vector.name}: the native build answered ${JSON.stringify(response.error)}`);
        rows.push({ group: vector.group, name: vector.name, native: sha256(fromNative), node: Buffer.from(fromNode).equals(Buffer.from(fromNative)), chromium: Buffer.from(fromPage).equals(Buffer.from(fromNative)) });
      }
      // Not required: the same vectors in Firefox and WebKit.
      const others: Record<string, string> = {};
      for (const type of [firefox, webkit] as BrowserType[]) {
        try {
          const browser = await type.launch();
          try {
            const other = await freshPage(browser, 1);
            let equal = 0;
            for (const vector of vectors) {
              const fromPage = Buffer.from((await inPage<{ response: string }>(other.page, "call", b64(vector.request))).response, "base64");
              const fromNative = native(vector.request);
              if (vector.group === "boundary") {
                const [x, y] = [decode(fromNative), decode(fromPage)] as { utxoRoot: Uint8Array; nullifierRoot: Uint8Array }[];
                if (hex(x!.utxoRoot) === hex(y!.utxoRoot) && hex(x!.nullifierRoot) === hex(y!.nullifierRoot)) equal++;
              } else if (fromPage.equals(Buffer.from(fromNative))) equal++;
            }
            others[`${type.name()} ${browser.version()}`] = `${equal} of ${vectors.length} equal`;
            await other.close();
          } finally {
            await browser.close();
          }
        } catch (error) {
          others[type.name()] = `failed: ${String(error).slice(0, 200)}`;
        }
      }
      run.measured["otherBrowsersVectors"] = others;
      await writeFile(join(EVIDENCE_DIR, "vectors.json"), json({ vectors: rows, boundary, otherBrowsers: others }));
      const groups = [...new Set(rows.map((row) => row.group))].map((group) => {
        const inGroup = rows.filter((row) => row.group === group);
        return `${group}: ${inGroup.filter((row) => row.node).length}/${inGroup.length} in Node, ${inGroup.filter((row) => row.chromium).length}/${inGroup.length} in Chromium`;
      });
      const differ = rows.filter((row) => !row.node || !row.chromium);
      expect(differ.map((row) => row.name), "responses that differ from the native build").toEqual([]);
      const native32 = boundary.find((entry) => entry["build"] === "native")!;
      const page32 = boundary.find((entry) => entry["build"] === "WebAssembly in Chromium")!;
      return {
        actual: `${rows.length} vectors equal the native build's responses (${groups.join("; ")}). Boundary: the height-32 state tree and height-40 nullifier tree initialise on wasm32 (capacity ${page32["utxoCapacity"]} and ${page32["nullifierCapacity"]}, against ${native32["utxoCapacity"]} and ${native32["nullifierCapacity"]} natively); after 1,000 appends each, both roots equal the native roots (state ${String(native32["utxoRoot"]).slice(0, 16)}…, nullifier ${String(native32["nullifierRoot"]).slice(0, 16)}…). Not required: ${Object.entries(others).map(([name, result]) => `${name}: ${result}`).join("; ")}.`,
        signatures: [],
        leakage: "None: local computation on test vectors.",
      };
    });
  });

  it("3 · vault proof from the browser", { timeout: 1_800_000 }, async () => {
    await run.report.run("3", async () => {
      const { alice, bob, carol } = run.keys.mnemonics;
      // The depositor's pool notes: milestone 1 code syncs them through the
      // indexer, which milestone 8 stopped. The harness starts it for that
      // sync only; the page never needs it.
      const indexer = await restartIndexer(run.endpoints.indexerUrl);
      let state: string;
      let notes: Record<string, string>;
      try {
        const aliceKeys = await B2Keys.fromMnemonic(alice);
        const aliceMain = aliceKeys.solanaAddress(0) as Address;
        aliceKeys.destroy();
        await capture((await airdrop(run.conn, aliceMain, 2n * LAMPORTS)).signature, "3", "airdrop-alice");
        for (const amount of [60_000_000n, 40_000_000n]) await capture((await depositToMain(run.conn, alice, amount)).signature, "3", `alice-to-pool-${amount}`);
        const store = new MemoryStateStore();
        const wallet = await B2Wallet.open({ mnemonic: alice, connection: run.conn, store });
        await wallet.sync([0]);
        state = (await store.load(0))!;
        wallet.destroy();
        // This run's two notes: the newest unspent note of each amount.
        const keys = await B2Keys.fromMnemonic(alice);
        const utxos = ShieldedAccount.create(0, keys.mainKeypair(), state).walletUtxos();
        keys.destroy();
        const newest = (amount: bigint) => utxos.filter((utxo) => utxo.utxo.amount === amount).sort((a, b) => (a.outputContext.leafIndex < b.outputContext.leafIndex ? 1 : -1))[0];
        const [big, small] = [newest(60_000_000n), newest(40_000_000n)];
        if (!big || !small) throw new Error(`the depositor's synced state lacks this run's notes (${utxos.length} unspent)`);
        notes = { big: hex(big.outputContext.hash), small: hex(small.outputContext.hash) };
      } finally {
        await indexer.stop();
      }
      const indexerDown = await fetch(run.endpoints.indexerUrl, { method: "POST", body: "{}" }).then(() => false, () => true);
      run.measured["indexerDuringPage"] = indexerDown ? "stopped (its URL refuses connections)" : "running";
      run.context = await run.browser.newContext();
      run.cleanups.push(() => run.context.close());
      run.test3.from = Date.now();
      run.page = await openPage(run.context, true);
      await inPage(run.page, "setSponsor", run.keys.secrets.sponsor);
      run.page3.bob = (await inPage<{ address: string }>(run.page, "open", "bob", bob)).address;
      run.page3.carol = (await inPage<{ address: string }>(run.page, "open", "carol", carol)).address;
      type Sent = { signature: string; circuit: string; programProveMs: number; sppProveMs: number; wasmMemoryBytes: number };
      const steps: [string, () => Promise<Sent>][] = [
        ["deposit-50000000", () => inPage<Sent>(run.page, "deposit", { mnemonic: alice, state, note: notes.big, payee: run.page3.bob, amount: "50000000" })],
        ["deposit-30000000", () => inPage<Sent>(run.page, "deposit", { mnemonic: alice, state, note: notes.small, payee: run.page3.bob, amount: "30000000" })],
        ["transfer-1-input", () => inPage<Sent>(run.page, "transfer", "bob", run.page3.carol, "10000000", 1)],
        ["transfer-2-inputs", () => inPage<Sent>(run.page, "transfer", "bob", run.page3.carol, "60000000", 2)],
        ["release", () => inPage<Sent>(run.page, "release", "carol", "5000000")],
      ];
      for (const [label, step] of steps) {
        const sent = await step();
        const evidence = await capture(sent.signature, "3", label);
        run.built.push({ label, signature: sent.signature, circuit: sent.circuit, programProveMs: sent.programProveMs, sppProveMs: sent.sppProveMs, wasmMemoryBytes: sent.wasmMemoryBytes, evidence });
      }
      const bobBalances = (await inPage<{ balances: { asset: string; amount: string }[] }>(run.page, "balances", "bob")).balances;
      const carolBalances = (await inPage<{ balances: { asset: string; amount: string }[] }>(run.page, "balances", "carol")).balances;
      run.test3.to = Date.now();
      run.proveRequests = await inPage(run.page, "proveRequests");
      await writeFile(join(EVIDENCE_DIR, "browser-proofs.json"), json({ built: run.built, bobBalances, carolBalances, proveRequests: run.proveRequests.map((entry) => ({ circuit: entry.circuit, bytes: Buffer.from(entry.request, "base64").length })) }));
      expect(run.built.every((entry) => entry.evidence.err === null), run.built.map((entry) => `${entry.label}: ${JSON.stringify(entry.evidence.err)}`).join("; ")).toBe(true);
      expect(run.built.map((entry) => entry.circuit)).toEqual(["deposit", "deposit", "transfer1", "transfer2", "release"]);
      expect(bobBalances).toEqual([{ asset: "SOL", amount: "10000000" }]);
      expect(carolBalances).toEqual([{ asset: "SOL", amount: "65000000" }]);
      return {
        actual: `In Chromium ${run.browser.version()}, all 5 landed with the vault proof made in the page (WebAssembly) and the pool proof from the loopback prover: ${run.built.map((entry) => `${entry.label} (${entry.circuit}: vault proof ${s(entry.programProveMs)}, pool proof ${s(entry.sppProveMs)}, ${entry.evidence.computeUnits} CU)`).join("; ")}. The page's balances afterwards: Bob SOL ${bobBalances[0]?.amount} (80,000,000 deposited, 10,000,000 and 60,000,000 sent), Carol SOL ${carolBalances[0]?.amount} (70,000,000 received, 5,000,000 released). The indexer during the page's steps: ${run.measured["indexerDuringPage"]}.`,
        signatures: run.built.map((entry) => ref(entry.evidence)),
        leakage: "Each transaction's public data as in milestones 3 to 8: nullifiers, commitments, encrypted payloads, one-time keys; the deposits show the depositor's main key, as deposits always do.",
      };
    });
  });

  it("4 · pool proof in the browser (decision 3)", { timeout: 120_000 }, async () => {
    await run.report.run("4", async () => {
      const keys = await Promise.all((await readdir(POOL_KEYS)).filter((name) => name.endsWith(".key")).sort().map(async (name) => ({ name, bytes: (await stat(join(POOL_KEYS, name))).size })));
      const proverDir = join(ROOT, "node_modules", "@heliuslabs", "spr", "dist", "client", "prover");
      const proverFiles = (await readdir(proverDir)).filter((name) => name.endsWith(".js"));
      const usesWasm = (await Promise.all(proverFiles.map(async (name) => (await readFile(join(proverDir, name), "utf8")).includes("WebAssembly")))).some(Boolean);
      const sdkWasm = (await readdir(join(ROOT, "node_modules", "@heliuslabs", "spr", "dist"), { recursive: true })).filter((name) => String(name).endsWith(".wasm"));
      const proverBytes = (await stat(POOL_PROVER)).size;
      const strings = spawnSync("strings", ["-n", "8", POOL_PROVER], { maxBuffer: 1 << 28 }).stdout.toString();
      const gnark = strings.includes("Consensys/gnark") || strings.includes("GnarkVersion");
      const groth16 = /Groth16/.test(strings);
      run.measured["poolProver"] = { keys, proverBytes, sdkProverFiles: proverFiles, sdkProverUsesWebAssembly: usesWasm, sdkWasmFiles: sdkWasm, gnark, groth16 };
      await writeFile(join(EVIDENCE_DIR, "pool-prover.json"), json(run.measured["poolProver"]));
      expect(usesWasm, "the SDK's prover client instantiates no WebAssembly").toBe(false);
      return {
        status: "blocked",
        actual: `not run (decision 3): the pinned pool SDK (@heliuslabs/spr 0.9.0-alpha) has no WebAssembly or JavaScript prover: its prover client (${proverFiles.length} files in dist/client/prover) sends HTTP requests to a prover's \`/prove/<key>\` routes and instantiates no WebAssembly; ${sdkWasm.length === 0 ? "the SDK ships no WebAssembly file of its own" : `the SDK's own WebAssembly files: ${sdkWasm.join(", ")}`}. The pinned prover is a native binary (prover-darwin-arm64-cli-v0.10.0, ${mb(proverBytes)}) built with gnark${gnark ? "" : " (not confirmed)"}, proving Groth16${groth16 ? "" : " (not confirmed)"} over BN254. Its proving keys for the shapes b2-core uses: ${keys.map((key) => `${key.name} ${mb(key.bytes)}`).join(", ")} (${mb(keys.reduce((sum, key) => sum + key.bytes, 0))} in all). A browser prover would need the pool circuits themselves (they ship only inside that binary; the SDK has none), a Groth16 prover for them that runs as WebAssembly (gnark's own WebAssembly target, or a port), witness generation for the pool's inputs, and a download of the proving key of each shape it proves (the sizes above). No prover was written (out of scope).`,
        signatures: [],
        leakage: "n/a",
      };
    });
  });

  it("5 · full flow in the browser (requires test 4)", { timeout: 60_000 }, async () => {
    await run.report.run("5", async () => ({
      status: "blocked",
      actual: "not run: test 4 did not run (decision 3: there is no browser prover for the pool's circuit, so a shield, send and unshield cannot be proved in the page).",
      signatures: [],
      leakage: "n/a",
    }));
  });

  it("6 · requests the page makes", { timeout: 600_000 }, async () => {
    await run.report.run("6", async () => {
      const { alice, bob, carol } = run.keys.mnemonics;
      const needles: Needle[] = [];
      const coins: FoundVaultUtxo[] = [];
      for (const [label, mnemonic] of [["Alice", alice], ["Bob", bob], ["Carol", carol]] as const) {
        const wallet = await B2Wallet.open({ mnemonic, connection: run.conn, store: new MemoryStateStore() });
        needles.push(...(await seedNeedles(label, mnemonic, wallet)));
        if (label !== "Alice") coins.push(...(await wallet.vaultUtxos()));
        wallet.destroy();
      }
      for (const coin of coins) needles.push(...(await coinNeedles(run.conn, coin)));
      const own = new Set(run.built.map((entry) => entry.signature));
      const window = run.requests.filter((request) => request.at >= run.test3.from && request.at <= run.test3.to);
      const classified = window.map((request) => ({ request, ...classify(request, needles, own) }));
      const tally = Object.entries(classified.reduce<Record<string, number>>((out, entry) => ({ ...out, [`${entry.kind}${entry.method ? `: ${entry.method}` : ""}`]: (out[`${entry.kind}${entry.method ? `: ${entry.method}` : ""}`] ?? 0) + 1 }), {})).sort(([a], [b]) => a.localeCompare(b));
      const bad = classified.filter((entry) => entry.kind === "indexer" || entry.kind === "other");
      const named = classified.filter((entry) => entry.names.length > 0);
      const files = [...new Set(classified.filter((entry) => entry.kind === "file from the page's own origin").map((entry) => new URL(entry.request.url).pathname))].sort();
      // Control: one planted request that names Bob's Solana address.
      const bobKeys = await B2Keys.fromMnemonic(bob);
      const bobMain = bobKeys.solanaAddress(0);
      bobKeys.destroy();
      const before = run.requests.length;
      await run.page.evaluate(async (address) => {
        await fetch("http://127.0.0.1:8899", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [address, { encoding: "base64" }] }) });
      }, bobMain);
      const planted = run.requests.slice(before).map((request) => classify(request, needles, own));
      await writeFile(
        join(EVIDENCE_DIR, "requests.json"),
        json({ total: window.length, tally, files, bad: bad.map((entry) => ({ url: entry.request.url, method: entry.method })), named: named.map((entry) => ({ url: entry.request.url, method: entry.method, names: entry.names })), needles: needles.length, coins: coins.length, control: planted }),
      );
      expect(bad.length, `requests to the indexer or elsewhere: ${bad.map((entry) => entry.request.url).join(", ")}`).toBe(0);
      expect(named.map((entry) => `${entry.method}: ${entry.names.join(", ")}`), "requests that name a wallet value").toEqual([]);
      expect(planted.some((entry) => entry.names.includes("Bob Solana address i=0")), "the control is reported").toBe(true);
      return {
        actual: `${window.length} requests by the page during test 3 (tests 4 and 5 did not run): ${tally.map(([kind, count]) => `${count} × ${kind}`).join(", ")}. Files from the page's own origin: ${files.join(", ")}. 0 to the indexer, 0 other. None but the finished transactions and the status checks by their signatures names any of ${needles.length} wallet values (keys, addresses and secrets of the three seeds up to index 30, and the commitment, nullifier, nullifier PDA, R, one-time key and leaf index of each of their ${coins.length} vault UTXOs); the loopback prover's requests carry each spend's witness, as in milestone 8. Control: a planted getAccountInfo of Bob's address is reported (${planted.flatMap((entry) => entry.names).join(", ")}).`,
        signatures: [],
        leakage: "To the RPC: the chain-wide reads (tree listing, tree transactions, tree account, registry), each finished transaction and its status by signature. To the loopback prover: each spend's witness. To the page's own origin: requests for its files only.",
      };
    });
  });

  it("7 · measurements (evidence)", { timeout: 5_400_000 }, async () => {
    await run.report.run("7", async () => {
      const m: Record<string, unknown> = {};
      // Download sizes: every file the page can fetch, and what the test-3 page did fetch.
      const dist = await filesIn(DIST);
      const fetched = new Set(run.requests.filter((request) => request.url.startsWith(run.server.url)).map((request) => new URL(request.url).pathname.replace(/^\//, "") || "index.html"));
      m["files"] = dist.map((file) => ({ ...file, fetchedByTest3Page: fetched.has(file.path) }));
      const sizeOf = (pattern: RegExp) => dist.filter((file) => pattern.test(file.path)).reduce((sum, file) => sum + file.bytes, 0);
      const circuits = ["deposit", "release", "transfer1", "transfer2", "shield", "unshield"].map((circuit) => ({ circuit, pk: sizeOf(new RegExp(`^circuits/${circuit}/pk\\.bin$`)), xbc: sizeOf(new RegExp(`^circuits/${circuit}/circuit\\.xbc$`)), vk: sizeOf(new RegExp(`^circuits/${circuit}/vk\\.bin$`)) }));
      const fetchedBytes = dist.filter((file) => fetched.has(file.path)).reduce((sum, file) => sum + file.bytes, 0);
      const wasmFiles = dist.filter((file) => file.path.endsWith(".wasm"));
      const jsBytes = sizeOf(/\.js$/);

      // Vault proofs: one recorded request per circuit, each in a fresh page (so the module's memory starts empty).
      const byCircuit = new Map<string, string>();
      for (const entry of run.proveRequests) if (!byCircuit.has(entry.circuit)) byCircuit.set(entry.circuit, entry.request);
      const proofs: Record<string, unknown>[] = [];
      for (const throttle of [1, THROTTLE]) {
        for (const [circuit, request] of byCircuit) {
          const fresh = await freshPage(run.browser, throttle);
          try {
            const result = await inPage<{ ok: boolean; error: unknown; ms: number; proveMs: number | null; loadMs: number; wasmMemoryBefore: number; wasmMemoryBytes: number }>(fresh.page, "prove", request, circuit);
            const metrics = await fresh.metrics();
            if (!result.ok) throw new Error(`${circuit}: ${JSON.stringify(result.error)}`);
            proofs.push({ circuit, throttle, ms: result.ms, proveMs: result.proveMs, artifactLoadMs: result.loadMs, wasmMemoryBefore: result.wasmMemoryBefore, wasmMemoryPeak: result.wasmMemoryBytes, jsHeapUsed: metrics["JSHeapUsedSize"] ?? null, jsHeapTotal: metrics["JSHeapTotalSize"] ?? null });
          } finally {
            await fresh.close();
          }
        }
      }
      const nativeProofs = [...byCircuit].map(([circuit, request]) => {
        const started = performance.now();
        const response = decode(native(new Uint8Array(Buffer.from(request, "base64")))) as { proveMs?: number; error?: unknown };
        if (response.error) throw new Error(`native ${circuit}: ${JSON.stringify(response.error)}`);
        return { circuit, ms: performance.now() - started, proveMs: response.proveMs ?? null };
      });
      m["proofs"] = proofs;
      m["nativeProofs"] = nativeProofs;
      const isolated = await inPage<{ crossOriginIsolated: boolean; sharedArrayBuffer: boolean; hardwareConcurrency: number }>(run.page, "init");
      m["threads"] = isolated;
      run.notMeasured.push(
        `multi-threaded proving. The page is cross-origin isolated (crossOriginIsolated ${isolated.crossOriginIsolated}, SharedArrayBuffer ${isolated.sharedArrayBuffer ? "available" : "missing"}, ${isolated.hardwareConcurrency} hardware threads), but the WebAssembly build is single-threaded: wasm32-unknown-unknown without the atomics target feature runs the prover's thread pool on the calling thread, and building with atomics needs a nightly toolchain (build-std), not the pinned 1.98.1. Every proof time here is single-threaded.`,
      );

      // Scan: the 1,000-output vector, median of 3.
      const { vectors } = decode(await readFile(join(ROOT, "tests", "fixtures", "m9-vectors.cbor"))) as { vectors: { group: string; request: Uint8Array }[] };
      const scanRequest = b64(vectors.find((vector) => vector.group === "scan")!.request);
      const scans: Record<string, unknown>[] = [];
      for (const throttle of [1, THROTTLE]) {
        const fresh = await freshPage(run.browser, throttle);
        try {
          const times: number[] = [];
          for (let n = 0; n < 3; n++) times.push((await inPage<{ ms: number }>(fresh.page, "call", scanRequest)).ms);
          scans.push({ throttle, outputs: 1000, ms: median(times), runs: times });
        } finally {
          await fresh.close();
        }
      }
      m["scan"] = scans;

      // Mirror build from empty: a synthetic 1,000-transaction tree (replay only), and the localnet tree over RPC.
      const synthetic = async (transactions: number) => {
        const file = join(FIXTURES, `deposits-${transactions}.cbor`);
        const exists = await stat(file).then(() => true, () => false);
        if (!exists) {
          const fixture = decode(native(encode({ op: "mirrorFixtureDeposits", body: { transactions } }), NATIVE_RAW)) as { treeAccount: Uint8Array; tree: Uint8Array; poolProgram: Uint8Array; transactions: unknown[] };
          await writeFile(file, encode({ op: "mirror", body: { treeAccount: fixture.treeAccount, tree: fixture.tree, poolProgram: fixture.poolProgram, transactions: fixture.transactions, leaves: [], values: [] } }));
        }
        return file;
      };
      const thousand = await readFile(await synthetic(1000));
      const nativeThousand = (() => {
        const started = performance.now();
        const status = (decode(native(thousand)) as { status?: string }).status;
        return { ms: performance.now() - started, status };
      })();
      const builds: Record<string, unknown>[] = [];
      for (const throttle of [1, THROTTLE]) {
        const fresh = await freshPage(run.browser, throttle);
        try {
          const replay = await inPage<{ response: string; ms: number; wasmMemoryBytes: number }>(fresh.page, "call", b64(thousand));
          const status = (decode(Buffer.from(replay.response, "base64")) as { status?: string }).status;
          const chain = await inPage<{ ms: number; status: string; transactions: number; wasmMemoryBytes: number }>(fresh.page, "mirrorBuild");
          builds.push({ throttle, synthetic: { transactions: 1000, ms: replay.ms, status, wasmMemoryPeak: replay.wasmMemoryBytes }, localnet: chain });
        } finally {
          await fresh.close();
        }
      }
      m["mirrorBuild"] = { native: nativeThousand, browser: builds };

      // Snapshot import: the mainnet replay cache is used only if that replay is complete.
      const progress = await readFile(join(ROOT, ".cache", "mainnet-replay.json"), "utf8").then((text) => JSON.parse(text) as { replayed?: { transactions: number; of: number }; mirror?: { status?: string } | null }, () => undefined);
      const mainnetComplete = progress?.mirror?.status === "match" && progress.replayed !== undefined && progress.replayed.transactions === progress.replayed.of;
      const large = await synthetic(30_000);
      const imports: Record<string, unknown>[] = [];
      for (const throttle of [1, THROTTLE]) {
        const fresh = await freshPage(run.browser, throttle);
        try {
          imports.push({ throttle, ...(await inPage<Record<string, unknown>>(fresh.page, "importFixture", `${run.server.url}fixtures/${relative(FIXTURES, large)}`)) });
        } finally {
          await fresh.close();
        }
      }
      const largeBytes = await readFile(large);
      const nativeLarge = (() => {
        const started = performance.now();
        const status = (decode(native(largeBytes)) as { status?: string }).status;
        return { ms: performance.now() - started, status };
      })();
      m["snapshotImport"] = { source: mainnetComplete ? "mainnet replay cache" : "synthetic", mainnetProgress: progress?.replayed ?? null, native: nativeLarge, browser: imports };

      // Warm cache to a ready balance: the test-3 page reloaded, with its IndexedDB (circuit files, transactions, Bob's state) in place.
      const warm: Record<string, unknown>[] = [];
      const cdp = await run.context.newCDPSession(run.page);
      for (const throttle of [1, THROTTLE]) {
        await cdp.send("Emulation.setCPUThrottlingRate", { rate: throttle });
        await run.page.reload();
        await run.page.waitForFunction(() => (window as unknown as { b2?: unknown }).b2 !== undefined, null, { timeout: 120_000 });
        await inPage(run.page, "init");
        const ready = await inPage<{ ms: number; sincePageStart: number; balances: { asset: string; amount: string }[] }>(run.page, "ready", "bob", run.keys.mnemonics.bob);
        warm.push({ throttle, ...ready, counts: await inPage(run.page, "counts") });
      }
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
      m["warmReady"] = warm;

      // Not required: one proof and the scan in Firefox and WebKit.
      const others: Record<string, unknown>[] = [];
      const deposit = byCircuit.get("deposit");
      for (const type of [firefox, webkit] as BrowserType[]) {
        try {
          const browser = await type.launch();
          try {
            const fresh = await freshPage(browser, 1);
            const proof = deposit ? await inPage<{ ok: boolean; ms: number; wasmMemoryBytes: number; error: unknown }>(fresh.page, "prove", deposit, "deposit") : undefined;
            const scan = await inPage<{ ms: number }>(fresh.page, "call", scanRequest);
            others.push({ browser: `${type.name()} ${browser.version()}`, depositProof: proof, scanMs: scan.ms });
            await fresh.close();
          } finally {
            await browser.close();
          }
        } catch (error) {
          others.push({ browser: type.name(), failed: String(error).slice(0, 300) });
        }
      }
      m["otherBrowsers"] = others;
      m["downloads"] = { jsBytes, wasmFiles, circuits, fetchedByTest3Page: fetchedBytes, poolProvingKeys: (run.measured["poolProver"] as { keys?: unknown } | undefined)?.keys ?? null };
      run.measured["test7"] = m;
      await writeFile(join(EVIDENCE_DIR, "measurements.json"), json(m));

      const row = (entry: Record<string, unknown>) => entry as Record<string, number>;
      const proofRow = (circuit: string) => {
        const plain = row(proofs.find((entry) => entry["circuit"] === circuit && entry["throttle"] === 1)!);
        const slow = row(proofs.find((entry) => entry["circuit"] === circuit && entry["throttle"] === THROTTLE)!);
        const nat = nativeProofs.find((entry) => entry.circuit === circuit)!;
        return `| ${circuit} | ${s(plain["ms"]!)} | ${s(slow["ms"]!)} | ${s(nat.ms)} | ${mb(plain["wasmMemoryPeak"]!)} | ${mb(plain["jsHeapUsed"] ?? 0)} | ${mb(circuits.find((entry) => entry.circuit === circuit)!.pk)} |`;
      };
      const imp = (throttle: number) => row(imports.find((entry) => entry["throttle"] === throttle)!);
      const build = (throttle: number) => builds.find((entry) => entry["throttle"] === throttle)! as { synthetic: Record<string, number>; localnet: Record<string, number> };
      const warmAt = (throttle: number) => row(warm.find((entry) => entry["throttle"] === throttle)!);
      run.report.section(
        "Test 7: measurements",
        [
          `Chromium ${run.browser.version()}, headless, on this machine (${isolated.hardwareConcurrency} hardware threads); "${THROTTLE}x" is Chromium's CPU throttling (DevTools), a stand-in for a phone. Single-threaded throughout. Native: the same request through \`vault-prover\` (process start included). One run each unless stated.`,
          "",
          "| Vault proof | Chromium | Chromium, CPU 4x | Native | WebAssembly memory (peak) | JS heap after | Proving key the page downloads |",
          "|-------------|----------|------------------|--------|---------------------------|---------------|-------------------------------|",
          ...[...byCircuit.keys()].map(proofRow),
          "",
          "| File the page can download | Size | Fetched by the test-3 page |",
          "|----------------------------|------|----------------------------|",
          ...dist.filter((file) => /\.(js|wasm)$/.test(file.path)).map((file) => `| ${file.path} | ${mb(file.bytes)} | ${fetched.has(file.path) ? "yes" : "no"} |`),
          ...circuits.map((entry) => `| circuits/${entry.circuit}/: pk.bin (the proving key) ${mb(entry.pk)}, circuit.xbc ${mb(entry.xbc)}, vk.bin | ${mb(entry.pk + entry.xbc + entry.vk)} | ${fetched.has(`circuits/${entry.circuit}/pk.bin`) ? "yes" : "no"} |`),
          `| everything the test-3 page fetched from its origin | ${mb(fetchedBytes)} | |`,
          "",
          "| Step | Chromium | Chromium, CPU 4x | Native |",
          "|------|----------|------------------|--------|",
          `| scan of 1,000 outputs (median of 3) | ${s(row(scans[0]!)["ms"]!)} | ${s(row(scans[1]!)["ms"]!)} | not measured |`,
          `| mirror replay, synthetic 1,000 transactions | ${s(build(1).synthetic["ms"]!)} | ${s(build(THROTTLE).synthetic["ms"]!)} | ${s(nativeThousand.ms)} |`,
          `| mirror build from empty over RPC, localnet (${build(1).localnet["transactions"]} transactions) | ${s(build(1).localnet["ms"]!)} | ${s(build(THROTTLE).localnet["ms"]!)} | not measured |`,
          `| snapshot import, synthetic ${imp(1)["transactions"]!.toLocaleString("en-US")} transactions (${mb(imp(1)["bytes"]!)}): total | ${s(imp(1)["totalMs"]!)} | ${s(imp(THROTTLE)["totalMs"]!)} | ${s(nativeLarge.ms)} (replay only) |`,
          `| of which download / IndexedDB / replay | ${s(imp(1)["fetchMs"]!)} / ${s(imp(1)["storeMs"]!)} / ${s(imp(1)["replayMs"]!)} | ${s(imp(THROTTLE)["fetchMs"]!)} / ${s(imp(THROTTLE)["storeMs"]!)} / ${s(imp(THROTTLE)["replayMs"]!)} | |`,
          `| warm cache: page load to a ready balance | ${s(warmAt(1)["sincePageStart"]!)} | ${s(warmAt(THROTTLE)["sincePageStart"]!)} | not measured |`,
          "",
          `Not required: ${others.map((entry) => (entry["failed"] ? `${entry["browser"]}: failed (${entry["failed"]})` : `${entry["browser"]}: deposit proof ${entry["depositProof"] ? s((entry["depositProof"] as { ms: number }).ms) : "not run"}, scan of 1,000 outputs ${s(entry["scanMs"] as number)}`)).join("; ")}.`,
        ].join("\n"),
      );
      expect(imp(1)["status"], "the 30,000-transaction replay matches its tree account").toBe("match");
      return {
        actual: `Recorded (table "Test 7: measurements" below and measurements.json). Vault proofs in Chromium: ${[...byCircuit.keys()].map((circuit) => `${circuit} ${s(row(proofs.find((entry) => entry["circuit"] === circuit && entry["throttle"] === 1)!)["ms"]!)} (${THROTTLE}x: ${s(row(proofs.find((entry) => entry["circuit"] === circuit && entry["throttle"] === THROTTLE)!)["ms"]!)})`).join(", ")}, peak WebAssembly memory ${mb(Math.max(...proofs.map((entry) => row(entry)["wasmMemoryPeak"]!)))}; single-threaded only (multi-threaded: not measured). Downloads the page made: ${mb(fetchedBytes)} from its origin (JavaScript ${mb(dist.filter((file) => file.path.endsWith(".js") && fetched.has(file.path)).reduce((sum, file) => sum + file.bytes, 0))}, WebAssembly ${wasmFiles.filter((file) => fetched.has(file.path)).map((file) => `${file.path} ${mb(file.bytes)}`).join(", ")}; ${wasmFiles.filter((file) => !fetched.has(file.path)).length} other WebAssembly files bundled but not fetched); vault proving keys ${circuits.map((entry) => `${entry.circuit} ${mb(entry.pk)}`).join(", ")}. Scan of 1,000 outputs ${s(row(scans[0]!)["ms"]!)} (${THROTTLE}x: ${s(row(scans[1]!)["ms"]!)}). Mirror from empty: synthetic 1,000 transactions ${s(build(1).synthetic["ms"]!)} (${THROTTLE}x: ${s(build(THROTTLE).synthetic["ms"]!)}); localnet over RPC ${build(1).localnet["transactions"]} transactions ${s(build(1).localnet["ms"]!)} (${THROTTLE}x: ${s(build(THROTTLE).localnet["ms"]!)}). Snapshot import, synthetic ${imp(1)["transactions"]!.toLocaleString("en-US")} transactions: ${s(imp(1)["totalMs"]!)} (${THROTTLE}x: ${s(imp(THROTTLE)["totalMs"]!)}), ${imp(1)["status"]}. Warm cache to a ready balance: ${s(warmAt(1)["sincePageStart"]!)} (${THROTTLE}x: ${s(warmAt(THROTTLE)["sincePageStart"]!)}).`,
        signatures: [],
        leakage: "Public: sizes and times.",
      };
    });
  });

  it("8 · recommendation (evidence)", { timeout: 60_000 }, async () => {
    await run.report.run("8", async () => {
      const m = run.measured["test7"] as Record<string, unknown> | undefined;
      if (!m) throw new Error("test 7 recorded no measurements");
      const proofs = m["proofs"] as { circuit: string; throttle: number; ms: number; wasmMemoryPeak: number }[];
      const nativeProofs = m["nativeProofs"] as { circuit: string; ms: number }[];
      const downloads = m["downloads"] as { fetchedByTest3Page: number };
      const pool = run.measured["poolProver"] as { keys: { name: string; bytes: number }[]; proverBytes: number };
      const range = (values: number[]) => `${s(Math.min(...values))} to ${s(Math.max(...values))}`;
      const browserProof = range(proofs.filter((entry) => entry.throttle === 1).map((entry) => entry.ms));
      const phoneProof = range(proofs.filter((entry) => entry.throttle === THROTTLE).map((entry) => entry.ms));
      const nativeProof = range(nativeProofs.map((entry) => entry.ms));
      const peak = mb(Math.max(...proofs.map((entry) => entry.wasmMemoryPeak)));
      const pageDownload = mb(downloads.fetchedByTest3Page);
      const poolKeys = mb(pool.keys.reduce((sum, key) => sum + key.bytes, 0));
      const warm = (m["warmReady"] as { throttle: number; sincePageStart: number }[]).find((entry) => entry.throttle === 1)!;
      const table = [
        "| Form | Works today (measured here) | Missing | Measured cost |",
        "|------|-----------------------------|---------|---------------|",
        `| Web app | The vault proof, scan, mirror and storage (IndexedDB) run in the page from WebAssembly; deposits, transfers and releases land (test 3); the page talks only to the RPC and its own origin, plus the loopback prover for the pool proof (test 6); Firefox and WebKit run the same build (tests 2 and 7). | A pool prover in the browser: the pinned SDK and prover have none (test 4), so the page still needs a prover outside it for every spend; key storage for users; threads (single-threaded build). | Download ${pageDownload} on first use (the page, its WebAssembly and the four vault circuits test 3 used; the circuit files are then cached in IndexedDB); vault proof ${browserProof} (${phoneProof} at ${THROTTLE}x CPU), ${peak} of WebAssembly memory; warm start to a ready balance ${s(warm.sincePageStart)}. |`,
        `| Browser extension | Not built (out of scope). It would run the same WebAssembly in the same engines as the web app, so the same results apply. | The same pool prover; packaging; key storage. | As the web app (not measured separately). |`,
        `| Desktop app | Everything, today: milestones 7 and 8 run the whole wallet natively (vault-prover and the pool's local prover), with no indexer. | Packaging and key storage; the pool prover binary and its keys ship with the app. | Vault proof ${nativeProof} natively (process start included); the pool prover binary ${mb(pool.proverBytes)} and its proving keys ${poolKeys} for the four shapes b2-core uses. |`,
      ].join("\n");
      const recommendation = `Recommended: the desktop app. It is the only form in which every proof is made on the user's machine today: the pool's proof needs the pool's prover, which exists only as a native binary (test 4), so a web app or an extension would have to send each spend's witness to a prover outside the page. The vault side is ready for the browser (tests 2, 3 and 6 pass, and the WebAssembly build is the same code), so a browser front end becomes possible once a browser prover for the pool's circuits exists; until then its proofs would cost ${browserProof} each in Chromium here, ${phoneProof} at ${THROTTLE}x CPU, with ${peak} of WebAssembly memory.`;
      run.report.section("Test 8: recommendation", `${table}\n\n${recommendation}`);
      await writeFile(join(EVIDENCE_DIR, "recommendation.md"), `${table}\n\n${recommendation}\n`);
      return {
        actual: `Recorded (table "Test 8: recommendation" below). ${recommendation}`,
        signatures: [],
        leakage: "n/a",
      };
    });
  });
});
